import { createMemoryState } from "@chat-adapter/state-memory";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deliverReview } from "./delivery";

const thread = "google-reviews:123:456:abc";
const state = createMemoryState();
beforeEach(async () => {
  vi.useFakeTimers();
  await state.connect();
});
afterEach(async () => {
  vi.useRealTimers();
  await state.disconnect();
});

it("renews a slow delivery, serializes edits behind it and expires the receipt", async () => {
  const edit = vi.fn(async () => {});
  const original = vi.fn(async () => {
    await vi.advanceTimersByTimeAsync(80_000);
    await expect(deliverReview(state, thread, "edit", edit)).rejects.toThrow(
      "already in progress"
    );
    expect(edit).not.toHaveBeenCalled();
  });
  await deliverReview(state, thread, "new", original);
  await deliverReview(state, thread, "edit", edit);
  await deliverReview(state, thread, "edit", edit);
  expect(edit).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000 + 1);
  await deliverReview(state, thread, "edit", edit);
  expect(edit).toHaveBeenCalledTimes(2);
});

it("does not suppress a retry after the handler loses its lease", async () => {
  const disconnect = async () => {
    await state.forceReleaseLock(`${thread}:delivery`);
    await vi.advanceTimersByTimeAsync(25_000);
  };
  await expect(
    deliverReview(state, thread, "interrupted", disconnect)
  ).rejects.toThrow("lost its lease");
  const retried = vi.fn(async () => {});
  await deliverReview(state, thread, "interrupted", retried);
  expect(retried).toHaveBeenCalledOnce();
});
