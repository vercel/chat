import { NetworkError } from "@chat-adapter/shared";
import type { StateAdapter } from "chat";

const leaseMs = 60_000;
const receiptMs = 7 * 24 * 60 * 60 * 1000;

// New and edited reviews share one owner reply. Serialize both on the same
// lease, but only acknowledge the specific version that finished successfully.
export async function deliverReview(
  state: StateAdapter,
  threadId: string,
  version: string | undefined,
  dispatch: () => Promise<void>
) {
  const key = `${threadId}:delivery`;
  const receipt = version && `${key}:${version}`;
  const lock = await state.acquireLock(key, leaseMs);
  if (!lock) {
    throw new NetworkError(
      "google-reviews",
      "Review delivery already in progress"
    );
  }
  let renewal: Promise<void> | undefined;
  let heldUntil = lock.expiresAt;
  // Stop renewing a hung handler after the maximum Pub/Sub push deadline.
  const deadline = Date.now() + 600_000;
  const timer = setInterval(() => {
    const now = Date.now();
    if (now >= deadline || now >= heldUntil) {
      clearInterval(timer);
      return;
    }
    if (!renewal) {
      renewal = state
        .extendLock(lock, leaseMs)
        .then((extended) => {
          heldUntil = extended ? now + leaseMs : 0;
        })
        .catch(() => {
          heldUntil = 0;
        })
        .finally(() => {
          renewal = undefined;
        });
    }
  }, leaseMs / 3);
  timer.unref();
  try {
    if (receipt && (await state.get(receipt))) {
      return;
    }
    await dispatch();
    clearInterval(timer);
    await renewal;
    if (heldUntil <= Date.now()) {
      throw new NetworkError(
        "google-reviews",
        "Review delivery lost its lease"
      );
    }
    if (receipt) {
      await state.set(receipt, true, receiptMs);
    }
  } finally {
    clearInterval(timer);
    await renewal;
    await state.releaseLock(lock);
  }
}
