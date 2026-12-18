import { describe, expect, it, vi } from "vitest";
import { collectContractTests, getCase } from "./contract-harness";
import { createMockState } from "./factories";

// Use the mock only for the operations it implements, not as a TTL or lock oracle.
async function collect(state: ReturnType<typeof createMockState>) {
  return await collectContractTests(
    () => import("./state-contract"),
    ({ stateAdapterContract }) =>
      stateAdapterContract({
        name: "fixture",
        createAdapter: () => state,
      })
  );
}

describe("stateAdapterContract", () => {
  it("catches a reported winner whose value was overwritten and still disconnects", async () => {
    const state = createMockState();
    const tests = await collect(state);
    const run = getCase(
      tests,
      "stores only the winning concurrent setIfNotExists value"
    );
    await run();
    vi.mocked(state.disconnect).mockClear();
    state.setIfNotExists = async (key, value) => {
      const won = !state.cache.has(key);
      await state.set(key, value);
      return won;
    };
    await expect(run()).rejects.toMatchObject({
      actual: "third",
      expected: "first",
    });
    expect(state.disconnect).toHaveBeenCalledOnce();
  });

  it("detects a skipped queue entry even when enqueue reports the right depth", async () => {
    const state = createMockState();
    const tests = await collect(state);
    const run = getCase(
      tests,
      "returns the trimmed queue depth and keeps the newest messages"
    );
    await run();
    const dequeue = state.dequeue;
    state.dequeue = async (id) => {
      const first = await dequeue(id);
      return (await dequeue(id)) ?? first;
    };
    await expect(run()).rejects.toMatchObject({ actual: "c", expected: "b" });
  });

  it("propagates connection failures and cleans up the adapter", async () => {
    const state = createMockState();
    const error = new Error("connection refused");
    vi.mocked(state.connect).mockRejectedValue(error);
    const tests = await collect(state);
    await expect(
      getCase(tests, "subscribes and unsubscribes only the requested thread")()
    ).rejects.toBe(error);
    expect(state.disconnect).toHaveBeenCalledOnce();
  });
});
