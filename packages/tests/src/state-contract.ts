import { setTimeout as delay } from "node:timers/promises";
import type { StateAdapter } from "chat";
import { assert, describe, expect, it } from "vitest";
import { createTestQueueEntry } from "./factories";

export interface StateAdapterContractDescriptor {
  /** Return a fresh adapter with isolated storage for each case. */
  createAdapter(): StateAdapter | Promise<StateAdapter>;
  name: string;
  /** Require the optional atomic maximum operation. */
  supportsSetMax?: boolean;
}

const thread = "slack:C123:1234.5678";
const other = "slack:C123:2345.6789";
const liveTtlMs = 30_000;
// Redis and Postgres use server clocks. Fake JS timers cannot expire their data.
const shortTtlMs = 300;

/** Register Vitest cases against a real state adapter, using only its public API. */
export function stateAdapterContract(
  descriptor: StateAdapterContractDescriptor
): void {
  function withState(run: (state: StateAdapter) => Promise<void>) {
    return async () => {
      const state = await descriptor.createAdapter();
      try {
        await state.connect();
        await run(state);
      } finally {
        await state.disconnect();
      }
    };
  }

  describe(`StateAdapter (${descriptor.name})`, () => {
    it(
      "subscribes and unsubscribes only the requested thread",
      withState(async (state) => {
        expect(await state.isSubscribed(thread)).toBe(false);
        await state.subscribe(thread);
        await state.subscribe(thread);
        expect(await state.isSubscribed(thread)).toBe(true);
        expect(await state.isSubscribed(other)).toBe(false);
        await state.subscribe(other);
        await state.unsubscribe(thread);
        expect(await state.isSubscribed(thread)).toBe(false);
        await state.unsubscribe(thread);
        expect(await state.isSubscribed(thread)).toBe(false);
        expect(await state.isSubscribed(other)).toBe(true);
        await state.unsubscribe(other);
      })
    );

    it(
      "grants exactly one concurrent lock per thread",
      withState(async (state) => {
        const locks = await Promise.all([
          state.acquireLock(thread, liveTtlMs),
          state.acquireLock(thread, liveTtlMs),
        ]);
        expect(locks.filter((lock) => lock === null)).toHaveLength(1);
        const lock = locks[0] ?? locks[1];
        assert.isNotNull(lock);
        expect(lock.threadId).toBe(thread);
        expect(lock.token).toBeTruthy();
        expect(lock.expiresAt).toBeGreaterThan(Date.now());
        const second = await state.acquireLock(other, liveTtlMs);
        assert.isNotNull(second);
        await state.releaseLock(lock);
        expect(await state.extendLock(lock, liveTtlMs)).toBe(false);
        const next = await state.acquireLock(thread, liveTtlMs);
        assert.isNotNull(next);
        expect(next.token).not.toBe(lock.token);
        expect(await state.acquireLock(other, liveTtlMs)).toBeNull();
        await state.releaseLock(next);
        await state.releaseLock(second);
      })
    );

    it(
      "prevents a stale owner from releasing or extending a replacement lock",
      withState(async (state) => {
        const original = await state.acquireLock(thread, liveTtlMs);
        assert.isNotNull(original);
        await state.forceReleaseLock(thread);
        const replacement = await state.acquireLock(thread, shortTtlMs);
        assert.isNotNull(replacement);
        expect(replacement.token).not.toBe(original.token);
        expect(await state.extendLock(original, liveTtlMs)).toBe(false);
        await state.releaseLock(original);
        expect(await state.acquireLock(thread, liveTtlMs)).toBeNull();
        // A stale extension must not change the deadline even if it returns false.
        await delay(shortTtlMs + 50);
        const next = await state.acquireLock(thread, liveTtlMs);
        assert.isNotNull(next);
        await state.releaseLock(next);
        await state.forceReleaseLock(thread);
      })
    );

    it(
      "extends a held lock past its original deadline but never revives an expired lock",
      withState(async (state) => {
        const held = await state.acquireLock(thread, shortTtlMs);
        assert.isNotNull(held);
        expect(await state.extendLock(held, liveTtlMs)).toBe(true);
        const expired = await state.acquireLock(other, shortTtlMs);
        assert.isNotNull(expired);
        await delay(shortTtlMs + 50);
        expect(await state.extendLock(expired, liveTtlMs)).toBe(false);
        const next = await state.acquireLock(other, liveTtlMs);
        assert.isNotNull(next);
        expect(next.token).not.toBe(expired.token);
        expect(await state.acquireLock(thread, liveTtlMs)).toBeNull();
        await state.releaseLock(held);
        await state.releaseLock(next);
      })
    );

    it(
      "round-trips, replaces, and deletes cached values by key",
      withState(async (state) => {
        expect(await state.get("a")).toBeNull();
        await state.set("a", { nested: [1, false, "hello"] });
        expect(await state.get("a")).toEqual({ nested: [1, false, "hello"] });
        await state.set("a", false);
        await state.set("b", 0);
        expect(await state.get("a")).toBe(false);
        await state.delete("a");
        expect(await state.get("a")).toBeNull();
        expect(await state.get("b")).toBe(0);
        await state.delete("b");
      })
    );

    it(
      "does not replace a present falsy value with setIfNotExists",
      withState(async (state) => {
        for (const value of [false, 0, "", null]) {
          await state.set("existing", value, liveTtlMs);
          expect(await state.setIfNotExists("existing", "replacement")).toBe(
            false
          );
          expect(await state.get("existing")).toBe(value);
        }
      })
    );

    it(
      "stores only the winning concurrent setIfNotExists value",
      withState(async (state) => {
        const values = ["first", "second", "third"];
        const results = await Promise.all(
          values.map((value) => state.setIfNotExists("claim", value))
        );
        expect(results.filter((result) => result === true)).toHaveLength(1);
        expect(results.filter((result) => result === false)).toHaveLength(2);
        const winner = values[results.indexOf(true)];
        expect(await state.get("claim")).toBe(winner);
        expect(await state.setIfNotExists("claim", "late")).toBe(false);
        expect(await state.get("claim")).toBe(winner);
        await state.delete("claim");
      })
    );

    it(
      "expires cached values and reclaims an expired key without a prior read",
      withState(async (state) => {
        await state.set("cache", 1, shortTtlMs);
        expect(await state.get("cache")).toBe(1);
        for (const key of ["read", "replace"]) {
          expect(await state.setIfNotExists(key, "old", shortTtlMs)).toBe(true);
          expect(await state.get(key)).toBe("old");
        }
        await delay(shortTtlMs + 50);
        expect(await state.get("cache")).toBeNull();
        expect(await state.get("read")).toBeNull();
        expect(await state.setIfNotExists("replace", "new", liveTtlMs)).toBe(
          true
        );
        expect(await state.get("replace")).toBe("new");
      })
    );

    if (descriptor.supportsSetMax) {
      it(
        "preserves the maximum across competing writers",
        withState(async (state) => {
          assert.isDefined(state.setMax);
          await Promise.all([
            state.setMax("scope", -4, liveTtlMs),
            state.setMax("scope", -1.5, liveTtlMs),
            state.setMax("scope", -3, liveTtlMs),
          ]);
          expect(await state.get("scope")).toBe(-1.5);
        })
      );

      it(
        "keeps the largest live number and accepts a smaller one after expiry",
        withState(async (state) => {
          assert.isDefined(state.setMax);
          await state.setMax("scope", 10);
          expect(await state.get("scope")).toBe(10);
          await state.setMax("scope", 5, liveTtlMs);
          expect(await state.get("scope")).toBe(10);
          await state.setMax("scope", 25, shortTtlMs);
          expect(await state.get("scope")).toBe(25);
          await state.setMax("scope", 25, liveTtlMs);
          await delay(shortTtlMs + 50);
          await state.setMax("scope", 2, liveTtlMs);
          expect(await state.get("scope")).toBe(2);
        })
      );

      it(
        "rejects non-finite maxima without overwriting the stored number",
        withState(async (state) => {
          assert.isDefined(state.setMax);
          await state.setMax("scope", 3, liveTtlMs);
          for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
            await expect(state.setMax("scope", value)).rejects.toThrow();
            expect(await state.get("scope")).toBe(3);
          }
        })
      );
    }

    it(
      "retains the newest list items in insertion order, isolated by key",
      withState(async (state) => {
        expect(await state.getList("history")).toEqual([]);
        await state.appendToList("other", "separate", { ttlMs: liveTtlMs });
        await state.appendToList("history", { id: 3 });
        const snapshot = await state.getList<{ id: number }>("history");
        expect(snapshot).toEqual([{ id: 3 }]);
        snapshot.push({ id: 99 });
        expect(await state.getList("history")).toEqual([{ id: 3 }]);
        for (const id of [4, 1, 1]) {
          await state.appendToList(
            "history",
            { id },
            { ttlMs: liveTtlMs, maxLength: 3 }
          );
        }
        expect(await state.getList("history")).toEqual([
          { id: 4 },
          { id: 1 },
          { id: 1 },
        ]);
        expect(snapshot).toEqual([{ id: 3 }, { id: 99 }]);
        expect(await state.getList("other")).toEqual(["separate"]);
      })
    );

    it(
      "refreshes live lists on append without reviving expired items",
      withState(async (state) => {
        await state.appendToList("renew", 1, { ttlMs: shortTtlMs });
        await state.appendToList("renew", 2, { ttlMs: liveTtlMs });
        for (const key of ["read", "restart"]) {
          await state.appendToList(key, 1, { ttlMs: shortTtlMs });
          expect(await state.getList(key)).toEqual([1]);
        }
        await delay(shortTtlMs + 50);
        expect(await state.getList("renew")).toEqual([1, 2]);
        expect(await state.getList("read")).toEqual([]);
        await state.appendToList("restart", 2, { ttlMs: liveTtlMs });
        expect(await state.getList("restart")).toEqual([2]);
      })
    );

    it(
      "round-trips queue entries in FIFO order and isolates threads",
      withState(async (state) => {
        expect(await state.queueDepth(thread)).toBe(0);
        expect(await state.dequeue(thread)).toBeNull();
        const first = createTestQueueEntry("z", thread);
        const expected = { ...first, message: first.message.toJSON() };
        expect(await state.enqueue(thread, first, 3)).toBe(1);
        expect(
          await state.enqueue(other, createTestQueueEntry("b", other), 3)
        ).toBe(1);
        expect(
          await state.enqueue(thread, createTestQueueEntry("a", thread), 3)
        ).toBe(2);
        expect(await state.queueDepth(thread)).toBe(2);
        // Memory returns a Message instance; persistent adapters return its JSON form.
        const entry = await state.dequeue(thread);
        expect(JSON.parse(JSON.stringify(entry))).toEqual(expected);
        expect(await state.queueDepth(thread)).toBe(1);
        expect((await state.dequeue(thread))?.message.id).toBe("a");
        expect(await state.dequeue(thread)).toBeNull();
        expect(await state.queueDepth(thread)).toBe(0);
        expect(await state.queueDepth(other)).toBe(1);
        expect((await state.dequeue(other))?.message.id).toBe("b");
      })
    );

    it(
      "retains every concurrent enqueue exactly once when there is room",
      withState(async (state) => {
        const ids = ["a", "b", "c"];
        await Promise.all(
          ids.map((id) =>
            state.enqueue(thread, createTestQueueEntry(id, thread), ids.length)
          )
        );
        expect(await state.queueDepth(thread)).toBe(ids.length);
        const received: string[] = [];
        while (received.length < ids.length) {
          const entry = await state.dequeue(thread);
          assert.isNotNull(entry);
          received.push(entry.message.id);
        }
        expect(received.sort()).toEqual(ids);
        expect(await state.dequeue(thread)).toBeNull();
      })
    );

    it(
      "returns the trimmed queue depth and keeps the newest messages",
      withState(async (state) => {
        for (const [id, depth] of [
          ["a", 1],
          ["b", 2],
          ["c", 2],
        ] as const) {
          expect(
            await state.enqueue(thread, createTestQueueEntry(id, thread), 2)
          ).toBe(depth);
          expect(await state.queueDepth(thread)).toBe(depth);
        }
        expect((await state.dequeue(thread))?.message.id).toBe("b");
        expect((await state.dequeue(thread))?.message.id).toBe("c");
        expect(await state.dequeue(thread)).toBeNull();
      })
    );

    it(
      "keeps only the latest message for a size-one queue",
      withState(async (state) => {
        for (const id of ["a", "b", "c"]) {
          expect(
            await state.enqueue(thread, createTestQueueEntry(id, thread), 1)
          ).toBe(1);
        }
        expect(await state.queueDepth(thread)).toBe(1);
        expect((await state.dequeue(thread))?.message.id).toBe("c");
        expect(await state.dequeue(thread)).toBeNull();
      })
    );
  });
}
