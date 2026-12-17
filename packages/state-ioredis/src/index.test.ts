import { randomUUID } from "node:crypto";
import {
  createTestQueueEntry,
  mockLogger,
  stateAdapterContract,
} from "@chat-adapter/tests";
import Redis from "ioredis";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createIoRedisState, IoRedisStateAdapter } from "./index";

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
    const entry = createTestQueueEntry("m1", "thread-1");
    now.mockReturnValue(15_000);
    client.eval.mockResolvedValue(3);

    await expect(adapter.enqueue("thread-1", entry, 8)).resolves.toBe(3);
    expect(client.eval).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("llen"),
      1,
      "bot:queue:thread-1",
      JSON.stringify(entry),
      "8",
      "85000"
    );
  });

  it("decodes the oldest queued message and returns null when empty", async () => {
    const { adapter, client } = await createConnectedAdapter();
    const entry = createTestQueueEntry("m1", "thread-1");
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
});

const url = process.env.REDIS_TEST_URL;
describe.skipIf(!url)("ioredis integration", () => {
  stateAdapterContract({
    name: "ioredis",
    createAdapter: () => {
      if (!url) {
        throw new Error("REDIS_TEST_URL is required");
      }
      return createIoRedisState({
        url,
        keyPrefix: `test:${randomUUID()}`,
        logger: mockLogger,
      });
    },
    supportsSetMax: true,
  });
});
