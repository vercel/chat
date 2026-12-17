import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  createTestQueueEntry,
  mockLogger,
  stateAdapterContract,
} from "@chat-adapter/tests";
import type { RedisClientType } from "redis";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createRedisState, RedisStateAdapter } from "./index";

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
    const entry = createTestQueueEntry("m1", "thread-1");
    now.mockReturnValue(15_000);
    client.eval.mockResolvedValue(3);

    await expect(adapter.enqueue("thread-1", entry, 8)).resolves.toBe(3);
    expect(client.eval).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      keys: ["bot:queue:thread-1"],
      arguments: [JSON.stringify(entry), "8", "85000"],
    });
  });

  it("decodes the oldest queued message and returns null when empty", async () => {
    const { adapter, client } = await createConnectedAdapter();
    const entry = createTestQueueEntry("m1", "thread-1");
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
});

const url = process.env.REDIS_TEST_URL;
describe.skipIf(!url)("Redis integration", () => {
  function createTestAdapter(keyPrefix = `test:${randomUUID()}`) {
    if (!url) {
      throw new Error("REDIS_TEST_URL is required");
    }
    return createRedisState({ url, keyPrefix, logger: mockLogger });
  }

  stateAdapterContract({
    name: "redis",
    createAdapter: () => createTestAdapter(),
    supportsSetMax: true,
  });

  it("refreshes the queue TTL and returns the stored depth after trimming in Redis", async () => {
    const keyPrefix = `test:${randomUUID()}`;
    const adapter = createTestAdapter(keyPrefix);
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
      const entry = createTestQueueEntry(id, threadId);
      expect(await adapter.enqueue(threadId, entry, limit)).toBe(depth);
      expect(await adapter.queueDepth(threadId)).toBe(depth);
      expect(await client.pTTL(queueKey)).toBeGreaterThan(60_000);
      // Shorten the TTL so the next push must refresh it.
      await client.pExpire(queueKey, 30_000);
    }

    expect((await adapter.dequeue(threadId))?.message.id).toBe("three");
    expect((await adapter.dequeue(threadId))?.message.id).toBe("four");
    expect(await adapter.dequeue(threadId)).toBeNull();
  });
});
