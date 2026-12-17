import { Message, type QueueEntry } from "chat";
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

function createQueueEntry(id: string, threadId = "thread1"): QueueEntry {
  const now = Date.now();
  return {
    enqueuedAt: now,
    expiresAt: now + 90_000,
    message: new Message({
      id,
      threadId,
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
      metadata: { dateSent: new Date(now), edited: false },
      raw: {},
    }),
  };
}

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

  describe("subscriptions", () => {
    it("should subscribe to a thread", async () => {
      await adapter.subscribe("slack:C123:1234.5678");
      expect(await adapter.isSubscribed("slack:C123:1234.5678")).toBe(true);
    });

    it("should unsubscribe from a thread", async () => {
      await adapter.subscribe("slack:C123:1234.5678");
      await adapter.unsubscribe("slack:C123:1234.5678");
      expect(await adapter.isSubscribed("slack:C123:1234.5678")).toBe(false);
    });
  });

  describe("locking", () => {
    it("should acquire a lock", async () => {
      const lock = await adapter.acquireLock("thread1", 5000);
      expect(lock).not.toBeNull();
      expect(lock?.threadId).toBe("thread1");
      expect(lock?.token).toBeTruthy();
    });

    it("should prevent double-locking", async () => {
      const lock1 = await adapter.acquireLock("thread1", 5000);
      const lock2 = await adapter.acquireLock("thread1", 5000);

      expect(lock1).not.toBeNull();
      expect(lock2).toBeNull();
    });

    it("should release a lock", async () => {
      const lock = await adapter.acquireLock("thread1", 5000);
      assert.isNotNull(lock);
      await adapter.releaseLock(lock);

      const lock2 = await adapter.acquireLock("thread1", 5000);
      expect(lock2).not.toBeNull();
    });

    it("should not release a lock with wrong token", async () => {
      const lock = await adapter.acquireLock("thread1", 5000);

      assert.isNotNull(lock);
      await adapter.releaseLock({ ...lock, token: "fake-token" });
      expect(await adapter.acquireLock("thread1", 5000)).toBeNull();
    });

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

    it("should force-release a lock regardless of token", async () => {
      const lock = await adapter.acquireLock("thread1", 5000);
      expect(lock).not.toBeNull();

      await adapter.forceReleaseLock("thread1");

      const lock2 = await adapter.acquireLock("thread1", 5000);
      expect(lock2).not.toBeNull();
      expect(lock2?.token).not.toBe(lock?.token);
    });

    it("should no-op when force-releasing a non-existent lock", async () => {
      await expect(
        adapter.forceReleaseLock("nonexistent")
      ).resolves.toBeUndefined();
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

  describe("setIfNotExists", () => {
    it("should set a value when key does not exist", async () => {
      const result = await adapter.setIfNotExists("key1", "value1");
      expect(result).toBe(true);
      expect(await adapter.get("key1")).toBe("value1");
    });

    it("should not overwrite an existing key", async () => {
      await adapter.setIfNotExists("key1", "first");
      const result = await adapter.setIfNotExists("key1", "second");
      expect(result).toBe(false);
      expect(await adapter.get("key1")).toBe("first");
    });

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
  });

  describe("setMax", () => {
    it("should store a higher number and ignore lower or equal numbers", async () => {
      await adapter.setMax("scope", 10);
      expect(await adapter.get("scope")).toBe(10);

      await adapter.setMax("scope", 5);
      expect(await adapter.get("scope")).toBe(10);

      await adapter.setMax("scope", 10);
      expect(await adapter.get("scope")).toBe(10);

      await adapter.setMax("scope", 25);
      expect(await adapter.get("scope")).toBe(25);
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

    it("should reject non-finite numbers", async () => {
      await expect(adapter.setMax("scope", Number.NaN)).rejects.toThrow(
        "finite number"
      );
      await expect(
        adapter.setMax("scope", Number.POSITIVE_INFINITY)
      ).rejects.toThrow("finite number");
    });
  });

  describe("appendToList / getList", () => {
    it("should append and retrieve list items", async () => {
      await adapter.appendToList("list1", { id: 1 });
      await adapter.appendToList("list1", { id: 2 });

      const result = await adapter.getList("list1");
      expect(result).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it("should isolate list reads from caller mutations and later appends", async () => {
      await adapter.appendToList("list1", "first");
      const snapshot = await adapter.getList<string>("list1");
      expect(snapshot).toEqual(["first"]);

      snapshot.push("local");
      expect(await adapter.getList("list1")).toEqual(["first"]);

      await adapter.appendToList("list1", "second");
      expect(snapshot).toEqual(["first", "local"]);
      expect(await adapter.getList("list1")).toEqual(["first", "second"]);
    });

    it("should return empty array for non-existent list", async () => {
      const result = await adapter.getList("nonexistent");
      expect(result).toEqual([]);
    });

    it("should trim to maxLength, keeping newest", async () => {
      for (let i = 1; i <= 5; i++) {
        await adapter.appendToList("list1", { id: i }, { maxLength: 3 });
      }

      const result = await adapter.getList("list1");
      expect(result).toEqual([{ id: 3 }, { id: 4 }, { id: 5 }]);
    });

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

    it("should keep lists isolated by key", async () => {
      await adapter.appendToList("list-a", "a");
      await adapter.appendToList("list-b", "b");

      expect(await adapter.getList("list-a")).toEqual(["a"]);
      expect(await adapter.getList("list-b")).toEqual(["b"]);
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

  describe("enqueue / dequeue / queueDepth", () => {
    it("should enqueue and dequeue a single entry", async () => {
      const entry = createQueueEntry("m1");
      const depth = await adapter.enqueue("thread1", entry, 10);
      expect(depth).toBe(1);

      const result = await adapter.dequeue("thread1");
      expect(result).toEqual(entry);
    });

    it("should return null when dequeuing from nonexistent thread", async () => {
      const result = await adapter.dequeue("nonexistent");
      expect(result).toBeNull();
    });

    it("should return 0 depth for empty queue", async () => {
      const depth = await adapter.queueDepth("thread1");
      expect(depth).toBe(0);
    });

    it("should dequeue in FIFO order", async () => {
      const ids = ["m2", "m1", "m3"];
      for (const id of ids) {
        await adapter.enqueue("thread1", createQueueEntry(id), 10);
      }
      expect(await adapter.queueDepth("thread1")).toBe(3);

      for (const id of ids) {
        expect((await adapter.dequeue("thread1"))?.message.id).toBe(id);
      }
      expect(await adapter.dequeue("thread1")).toBeNull();
      expect(await adapter.queueDepth("thread1")).toBe(0);
    });

    it("should trim to maxSize keeping newest entries", async () => {
      for (let i = 1; i <= 5; i++) {
        await adapter.enqueue("thread1", createQueueEntry(`m${i}`), 3);
      }

      expect(await adapter.queueDepth("thread1")).toBe(3);
      for (const id of ["m3", "m4", "m5"]) {
        expect((await adapter.dequeue("thread1"))?.message.id).toBe(id);
      }
      expect(await adapter.dequeue("thread1")).toBeNull();
    });

    it("should handle maxSize of 1 (debounce behavior)", async () => {
      for (const id of ["m1", "m2", "m3"]) {
        await adapter.enqueue("thread1", createQueueEntry(id), 1);
      }
      expect(await adapter.queueDepth("thread1")).toBe(1);
      expect((await adapter.dequeue("thread1"))?.message.id).toBe("m3");
      expect(await adapter.dequeue("thread1")).toBeNull();
    });

    it("should keep queues isolated by thread", async () => {
      await adapter.enqueue("thread-a", createQueueEntry("a1", "thread-a"), 10);
      await adapter.enqueue("thread-b", createQueueEntry("b1", "thread-b"), 10);

      expect(await adapter.queueDepth("thread-a")).toBe(1);
      expect(await adapter.queueDepth("thread-b")).toBe(1);
      expect((await adapter.dequeue("thread-b"))?.message.id).toBe("b1");
      expect((await adapter.dequeue("thread-a"))?.message.id).toBe("a1");
    });

    it("should clear queues on disconnect", async () => {
      await adapter.enqueue("thread1", createQueueEntry("m1"), 10);
      expect(await adapter.queueDepth("thread1")).toBe(1);
      await adapter.disconnect();
      await adapter.connect();

      expect(await adapter.queueDepth("thread1")).toBe(0);
      expect(await adapter.dequeue("thread1")).toBeNull();
    });
  });

  describe("connection", () => {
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
