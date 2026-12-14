import { type Logger, Message, type QueueEntry } from "chat";
import Redis from "ioredis";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createIoRedisState, IoRedisStateAdapter } from "./index";

const mockLogger: Logger = {
  child: () => mockLogger,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function createQueueEntry(): QueueEntry {
  const now = Date.now();
  return {
    enqueuedAt: now - 1000,
    expiresAt: now + 90_000,
    message: new Message({
      id: "m1",
      threadId: "thread-1",
      text: "hello",
      formatted: { type: "root", children: [] },
      attachments: [],
      author: {
        userId: "u1",
        userName: "sam",
        fullName: "Sam",
        isBot: false,
        isMe: false,
      },
      metadata: { dateSent: new Date(now - 1000), edited: false },
      raw: {},
    }),
  };
}

async function createConnectedAdapter() {
  const client = {
    status: "ready",
    on: vi.fn(),
    eval: vi.fn(),
    lrange: vi.fn(),
    lpop: vi.fn(),
    llen: vi.fn(),
  } satisfies Partial<Redis>;
  const adapter = createIoRedisState({
    client: client as unknown as Redis,
    keyPrefix: "bot",
    logger: mockLogger,
  });
  await adapter.connect();
  return { adapter, client };
}

function mockAutoConnect() {
  const connect = vi
    .spyOn(Redis.prototype, "connect")
    .mockResolvedValue(undefined);
  onTestFinished(() => connect.mockRestore());
}

describe("IoRedisStateAdapter", () => {
  it("should create an adapter instance with URL", () => {
    mockAutoConnect();
    const adapter = createIoRedisState({
      url: "redis://localhost:6379",
      logger: mockLogger,
    });
    expect(adapter).toBeInstanceOf(IoRedisStateAdapter);
  });

  it("should default to a console logger when none is provided", () => {
    mockAutoConnect();
    const adapter = createIoRedisState({ url: "redis://localhost:6379" });
    expect(adapter).toBeInstanceOf(IoRedisStateAdapter);
  });

  it("appends a serialized item with the list limit and TTL", async () => {
    const { adapter, client } = await createConnectedAdapter();
    const item = { id: "m1", text: "hello" };
    client.eval.mockResolvedValue(1);

    await adapter.appendToList("history", item, { maxLength: 5, ttlMs: 30000 });

    expect(client.eval).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("rpush"),
      1,
      "bot:list:history",
      JSON.stringify(item),
      "5",
      "30000"
    );
  });

  it("atomically updates a numeric key with setMax via Lua", async () => {
    const { adapter, client } = await createConnectedAdapter();
    client.eval.mockResolvedValue(1);

    await adapter.setMax("abort-scope:1", 100, 60000);

    expect(client.eval).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("tonumber(ARGV[1])"),
      1,
      "bot:cache:abort-scope:1",
      "100",
      "60000"
    );

    await expect(adapter.setMax("abort-scope:1", Number.NaN)).rejects.toThrow(
      "finite number"
    );
  });

  it("decodes list entries in stored order", async () => {
    const { adapter, client } = await createConnectedAdapter();
    client.lrange.mockResolvedValue(['{"id":"b"}', '{"id":"a"}']);

    await expect(adapter.getList("history")).resolves.toEqual([
      { id: "b" },
      { id: "a" },
    ]);
    expect(client.lrange).toHaveBeenCalledExactlyOnceWith(
      "bot:list:history",
      0,
      -1
    );
  });

  it("enqueues a message with the size limit and remaining TTL and returns the depth", async () => {
    const { adapter, client } = await createConnectedAdapter();
    const now = vi.spyOn(Date, "now").mockReturnValue(10000);
    onTestFinished(() => now.mockRestore());
    const entry = createQueueEntry();
    client.eval.mockResolvedValue(3);

    await expect(adapter.enqueue("thread-1", entry, 8)).resolves.toBe(3);
    expect(client.eval).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("llen"),
      1,
      "bot:queue:thread-1",
      JSON.stringify(entry),
      "8",
      "90000"
    );
  });

  it("decodes the oldest queued message and returns null when empty", async () => {
    const { adapter, client } = await createConnectedAdapter();
    const entry = createQueueEntry();
    client.lpop
      .mockResolvedValueOnce(JSON.stringify(entry))
      .mockResolvedValueOnce(null);

    await expect(adapter.dequeue("thread-1")).resolves.toEqual({
      ...entry,
      message: entry.message.toJSON(),
    });
    await expect(adapter.dequeue("thread-1")).resolves.toBeNull();
    expect(client.lpop).toHaveBeenCalledTimes(2);
    expect(client.lpop).toHaveBeenCalledWith("bot:queue:thread-1");
  });

  it("returns the length of the thread queue", async () => {
    const { adapter, client } = await createConnectedAdapter();
    client.llen.mockResolvedValue(7);

    await expect(adapter.queueDepth("thread-1")).resolves.toBe(7);
    expect(client.llen).toHaveBeenCalledExactlyOnceWith("bot:queue:thread-1");
  });

  // Note: Integration tests with a real Redis instance would go here
  // but require a running Redis server, so they're skipped by default

  describe.skip("integration tests (require Redis)", () => {
    it("should connect to Redis", async () => {
      const adapter = createIoRedisState({
        url: process.env.REDIS_URL || "redis://localhost:6379",
        logger: mockLogger,
      });
      await adapter.connect();
      await adapter.disconnect();
    });

    it("should force-release a lock regardless of token", async () => {
      const adapter = createIoRedisState({
        url: process.env.REDIS_URL || "redis://localhost:6379",
        logger: mockLogger,
      });
      await adapter.connect();

      const lock = await adapter.acquireLock("thread-force-test", 5000);
      expect(lock).not.toBeNull();

      await adapter.forceReleaseLock("thread-force-test");

      const lock2 = await adapter.acquireLock("thread-force-test", 5000);
      expect(lock2).not.toBeNull();
      expect(lock2?.token).not.toBe(lock?.token);

      await adapter.disconnect();
    });

    it("should no-op when force-releasing a non-existent lock", async () => {
      const adapter = createIoRedisState({
        url: process.env.REDIS_URL || "redis://localhost:6379",
        logger: mockLogger,
      });
      await adapter.connect();

      await expect(
        adapter.forceReleaseLock("nonexistent")
      ).resolves.toBeUndefined();

      await adapter.disconnect();
    });
  });
});
