import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { type Logger, Message, type QueueEntry } from "chat";
import type { RedisClientType } from "redis";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createRedisState, RedisStateAdapter } from "./index";

const mockLogger: Logger = {
  child: () => mockLogger,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function createQueueEntry(id = "m1"): QueueEntry {
  const now = Date.now();
  return {
    enqueuedAt: now - 1000,
    expiresAt: now + 90_000,
    message: new Message({
      id,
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
    isOpen: true,
    isReady: true,
    on: vi.fn(),
    eval: vi.fn(),
    lRange: vi.fn(),
    lPop: vi.fn(),
    lLen: vi.fn(),
  } satisfies Partial<RedisClientType>;
  const adapter = createRedisState({
    client: client as unknown as RedisClientType,
    keyPrefix: "bot",
    logger: mockLogger,
  });
  await adapter.connect();
  return { adapter, client };
}

describe("RedisStateAdapter", () => {
  it("should create an adapter instance", () => {
    const adapter = createRedisState({
      url: "redis://localhost:6379",
      logger: mockLogger,
    });
    expect(adapter).toBeInstanceOf(RedisStateAdapter);
  });

  it("should create an adapter with url and default logger", () => {
    const adapter = createRedisState({
      url: "redis://localhost:6379",
    });

    expect(adapter).toBeInstanceOf(RedisStateAdapter);
  });

  it("should accept an existing redis client", () => {
    const client = {
      close: vi.fn(),
      connect: vi.fn(),
      isOpen: true,
      isReady: true,
      on: vi.fn(),
    } as unknown as RedisClientType;

    const adapter = createRedisState({
      client,
      logger: mockLogger,
    });

    expect(adapter).toBeInstanceOf(RedisStateAdapter);
    expect(adapter.getClient()).toBe(client);
  });

  it("should wait for an injected open client to become ready", async () => {
    const emitter = new EventEmitter();
    const client = Object.assign(emitter, {
      close: vi.fn(),
      connect: vi.fn(),
      isOpen: true,
      isReady: false,
    }) as unknown as RedisClientType & {
      isReady: boolean;
    };

    const adapter = createRedisState({
      client,
      logger: mockLogger,
    });

    let resolved = false;
    const connectPromise = adapter.connect().then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(client.connect).not.toHaveBeenCalled();

    client.isReady = true;
    emitter.emit("ready");

    await connectPromise;
    expect(resolved).toBe(true);
  });

  it("should ignore transient errors while waiting for an injected client to recover", async () => {
    const emitter = new EventEmitter();
    const client = Object.assign(emitter, {
      close: vi.fn(),
      connect: vi.fn(),
      isOpen: true,
      isReady: false,
    }) as unknown as RedisClientType & {
      isOpen: boolean;
      isReady: boolean;
    };

    const adapter = createRedisState({
      client,
      logger: mockLogger,
    });

    let resolved = false;
    const connectPromise = adapter.connect().then(() => {
      resolved = true;
    });

    await Promise.resolve();
    emitter.emit("error", new Error("Socket closed unexpectedly"));
    client.isOpen = false;
    emitter.emit("reconnecting");

    await Promise.resolve();
    expect(resolved).toBe(false);

    client.isOpen = true;
    client.isReady = true;
    emitter.emit("ready");

    await connectPromise;
    expect(resolved).toBe(true);
    expect(client.connect).not.toHaveBeenCalled();
  });

  it("should wait for an injected client to become ready again after reconnecting", async () => {
    const emitter = new EventEmitter();
    const client = Object.assign(emitter, {
      close: vi.fn(),
      connect: vi.fn(),
      isOpen: true,
      isReady: true,
    }) as unknown as RedisClientType & {
      isOpen: boolean;
      isReady: boolean;
    };

    const adapter = createRedisState({
      client,
      logger: mockLogger,
    });

    await adapter.connect();
    expect(client.connect).not.toHaveBeenCalled();

    client.isReady = false;
    client.isOpen = false;
    emitter.emit("reconnecting");

    let resolved = false;
    const reconnectPromise = adapter.connect().then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(client.connect).not.toHaveBeenCalled();

    client.isOpen = true;
    client.isReady = true;
    emitter.emit("ready");

    await reconnectPromise;
    expect(resolved).toBe(true);
  });

  it("should reject when an injected client ends before becoming ready", async () => {
    const emitter = new EventEmitter();
    const client = Object.assign(emitter, {
      close: vi.fn(),
      connect: vi.fn(),
      isOpen: true,
      isReady: false,
    }) as unknown as RedisClientType;

    const adapter = createRedisState({
      client,
      logger: mockLogger,
    });

    const connectPromise = adapter.connect();
    const error = new Error("Socket closed unexpectedly");

    emitter.emit("error", error);
    emitter.emit("end");

    await expect(connectPromise).rejects.toBe(error);
  });

  it("appends a serialized item with the list limit and TTL", async () => {
    const { adapter, client } = await createConnectedAdapter();
    const item = { id: "m1", text: "hello" };
    client.eval.mockResolvedValue(1);

    await adapter.appendToList("history", item, { maxLength: 5, ttlMs: 30000 });

    expect(client.eval).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("rpush"),
      {
        keys: ["bot:list:history"],
        arguments: [JSON.stringify(item), "5", "30000"],
      }
    );
  });

  it("decodes list entries in stored order", async () => {
    const { adapter, client } = await createConnectedAdapter();
    client.lRange.mockResolvedValue(['{"id":"b"}', '{"id":"a"}']);

    await expect(adapter.getList("history")).resolves.toEqual([
      { id: "b" },
      { id: "a" },
    ]);
    expect(client.lRange).toHaveBeenCalledExactlyOnceWith(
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
    expect(client.eval).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      keys: ["bot:queue:thread-1"],
      arguments: [JSON.stringify(entry), "8", "90000"],
    });
  });

  it("decodes the oldest queued message and returns null when empty", async () => {
    const { adapter, client } = await createConnectedAdapter();
    const entry = createQueueEntry();
    client.lPop
      .mockResolvedValueOnce(JSON.stringify(entry))
      .mockResolvedValueOnce(null);

    await expect(adapter.dequeue("thread-1")).resolves.toEqual({
      ...entry,
      message: entry.message.toJSON(),
    });
    await expect(adapter.dequeue("thread-1")).resolves.toBeNull();
    expect(client.lPop).toHaveBeenCalledTimes(2);
    expect(client.lPop).toHaveBeenCalledWith("bot:queue:thread-1");
  });

  it("returns the length of the thread queue", async () => {
    const { adapter, client } = await createConnectedAdapter();
    client.lLen.mockResolvedValue(7);

    await expect(adapter.queueDepth("thread-1")).resolves.toBe(7);
    expect(client.lLen).toHaveBeenCalledExactlyOnceWith("bot:queue:thread-1");
  });

  it.skipIf(!process.env.REDIS_TEST_URL)(
    "refreshes the queue TTL and returns the stored depth after trimming in Redis",
    async () => {
      const keyPrefix = `test:${randomUUID()}`;
      const adapter = createRedisState({
        url: process.env.REDIS_TEST_URL,
        keyPrefix,
        logger: mockLogger,
      });
      await adapter.connect();
      onTestFinished(() => adapter.disconnect());

      const threadId = "thread-1";
      const queueKey = `${keyPrefix}:queue:${threadId}`;
      const client = adapter.getClient();
      for (const [id, limit, depth] of [
        ["one", 3, 1],
        ["two", 0, 2],
        ["three", 3, 3],
        ["four", 2, 2],
      ] as const) {
        const entry = createQueueEntry(id);
        expect(await adapter.enqueue(threadId, entry, limit)).toBe(depth);
        expect(await adapter.queueDepth(threadId)).toBe(depth);
        expect(await client.pTTL(queueKey)).toBeGreaterThan(60_000);
        // Shorten the TTL so the next push must refresh it.
        await client.pExpire(queueKey, 30_000);
      }

      expect((await adapter.dequeue(threadId))?.message.id).toBe("three");
      expect((await adapter.dequeue(threadId))?.message.id).toBe("four");
      expect(await adapter.dequeue(threadId)).toBeNull();
    }
  );

  describe.skip("integration tests (require Redis)", () => {
    it("should connect to Redis", async () => {
      const adapter = createRedisState({
        url: process.env.REDIS_URL || "redis://localhost:6379",
        logger: mockLogger,
      });
      await adapter.connect();
      await adapter.disconnect();
    });

    it("should force-release a lock regardless of token", async () => {
      const adapter = createRedisState({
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
      const adapter = createRedisState({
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
