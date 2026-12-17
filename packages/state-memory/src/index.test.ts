import {
  createTestQueueEntry,
  stateAdapterContract,
} from "@chat-adapter/tests";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createMemoryState, type MemoryStateAdapter } from "./index";

stateAdapterContract({
  name: "memory",
  createAdapter: () => createMemoryState(),
  supportsSetMax: true,
});

describe("MemoryStateAdapter", () => {
  let adapter: MemoryStateAdapter;

  beforeEach(async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    adapter = createMemoryState();
    await adapter.connect();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("lock expiry boundaries", () => {
    it("should allow re-locking after expiry", async () => {
      const lock = await adapter.acquireLock("thread1", 10);
      assert.isNotNull(lock);
      vi.setSystemTime(9);
      expect(await adapter.acquireLock("thread1", 5000)).toBeNull();

      vi.setSystemTime(10);
      const next = await adapter.acquireLock("thread1", 5000);
      assert.isNotNull(next);
      expect(next.token).not.toBe(lock.token);
    });

    it("should extend a lock from the time of renewal", async () => {
      const lock = await adapter.acquireLock("thread1", 100);
      assert.isNotNull(lock);

      vi.setSystemTime(50);
      expect(await adapter.extendLock(lock, 5000)).toBe(true);

      vi.setSystemTime(101);
      expect(await adapter.acquireLock("thread1", 5000)).toBeNull();
      vi.setSystemTime(5049);
      expect(await adapter.acquireLock("thread1", 5000)).toBeNull();
      vi.setSystemTime(5050);
      const next = await adapter.acquireLock("thread1", 5000);
      assert.isNotNull(next);
      expect(next.token).not.toBe(lock.token);
    });

    it.each([10, 11])("rejects a 10 ms lock renewal at %i ms", async (now) => {
      const lock = await adapter.acquireLock("thread1", 10);
      assert.isNotNull(lock);

      vi.setSystemTime(9);
      expect(await adapter.acquireLock("thread1", 5000)).toBeNull();
      vi.setSystemTime(now);
      expect(await adapter.extendLock(lock, 5000)).toBe(false);
      expect(await adapter.acquireLock("thread1", 5000)).not.toBeNull();
    });
  });

  describe("cache expiry boundaries", () => {
    it("should allow setting after TTL expiry", async () => {
      expect(await adapter.setIfNotExists("key1", "first", 10)).toBe(true);
      vi.setSystemTime(9);
      expect(await adapter.setIfNotExists("key1", "second")).toBe(false);
      vi.setSystemTime(10);
      const result = await adapter.setIfNotExists("key1", "second");
      expect(result).toBe(true);
      expect(await adapter.get("key1")).toBe("second");
    });

    it("should respect TTL on the new value", async () => {
      await adapter.setIfNotExists("key1", "value", 10);
      vi.setSystemTime(9);
      expect(await adapter.get("key1")).toBe("value");
      vi.setSystemTime(10);
      expect(await adapter.get("key1")).toBeNull();
    });
    it("should overwrite an expired value even with a smaller number", async () => {
      await adapter.setMax("scope", 100, 10);
      vi.setSystemTime(9);
      await adapter.setMax("scope", 5, 1000);
      expect(await adapter.get("scope")).toBe(100);
      vi.setSystemTime(10);
      await adapter.setMax("scope", 5, 1000);
      expect(await adapter.get("scope")).toBe(5);
    });
  });

  describe("list expiry boundaries", () => {
    it("should respect TTL on lists", async () => {
      await adapter.appendToList("list1", { id: 1 }, { ttlMs: 10 });
      vi.setSystemTime(9);
      expect(await adapter.getList("list1")).toEqual([{ id: 1 }]);
      vi.setSystemTime(10);

      const result = await adapter.getList("list1");
      expect(result).toEqual([]);
    });

    it("should refresh TTL on subsequent appends", async () => {
      await adapter.appendToList("list1", { id: 1 }, { ttlMs: 50 });
      vi.setSystemTime(30);
      await adapter.appendToList("list1", { id: 2 }, { ttlMs: 50 });

      vi.setSystemTime(79);
      expect(await adapter.getList("list1")).toEqual([{ id: 1 }, { id: 2 }]);
      vi.setSystemTime(80);
      expect(await adapter.getList("list1")).toEqual([]);
    });

    it("should start fresh after expired list", async () => {
      await adapter.appendToList("list1", { id: 1 }, { ttlMs: 10 });
      vi.setSystemTime(9);
      expect(await adapter.getList("list1")).toEqual([{ id: 1 }]);
      vi.setSystemTime(10);

      await adapter.appendToList("list1", { id: 2 });
      const result = await adapter.getList("list1");
      expect(result).toEqual([{ id: 2 }]);
    });
  });

  describe("connection", () => {
    it("should clear queues on disconnect", async () => {
      await adapter.enqueue(
        "thread1",
        createTestQueueEntry("m1", "thread1"),
        10
      );
      expect(await adapter.queueDepth("thread1")).toBe(1);
      await adapter.disconnect();
      await adapter.connect();

      expect(await adapter.queueDepth("thread1")).toBe(0);
      expect(await adapter.dequeue("thread1")).toBeNull();
    });

    it("should throw when not connected", async () => {
      const newAdapter = createMemoryState();
      await expect(newAdapter.subscribe("test")).rejects.toThrow(
        "not connected"
      );
    });

    it("should preserve state across repeated connects", async () => {
      await adapter.set("key", "value");
      await Promise.all([adapter.connect(), adapter.connect()]);
      expect(await adapter.get("key")).toBe("value");
    });

    it("should stay disconnected when disconnect immediately follows connect", async () => {
      const state = createMemoryState();
      const connecting = state.connect();
      await state.disconnect();
      await connecting;

      await expect(state.get("key")).rejects.toThrow("not connected");
      await state.connect();
      expect(await state.get("key")).toBeNull();
    });

    it("should clear cached values and lists on disconnect", async () => {
      await adapter.set("key", "value");
      await adapter.appendToList("list", "item");
      expect(await adapter.get("key")).toBe("value");
      expect(await adapter.getList("list")).toEqual(["item"]);

      await adapter.disconnect();
      await adapter.connect();

      expect(await adapter.get("key")).toBeNull();
      expect(await adapter.getList("list")).toEqual([]);
    });

    it("should clear subscriptions and locks on disconnect", async () => {
      await adapter.subscribe("thread1");
      expect(await adapter.isSubscribed("thread1")).toBe(true);
      expect(await adapter.acquireLock("thread1", 5000)).not.toBeNull();

      await adapter.disconnect();
      await adapter.connect();

      expect(await adapter.isSubscribed("thread1")).toBe(false);
      const lock = await adapter.acquireLock("thread1", 5000);
      expect(lock).not.toBeNull();
    });
  });
});
