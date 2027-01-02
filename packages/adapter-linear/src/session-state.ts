import { AdapterError } from "@chat-adapter/shared";
import type { Logger, StateAdapter } from "chat";

// Outlast Linear's webhook retries and the app's pending-request window.
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 15_000;
const LOCK_WAIT_MS = 10_000;

export interface SessionStore {
  botUserId: string;
  key: string;
  state: StateAdapter;
}

export class StaleTurnError extends DOMException {
  constructor() {
    super("This Linear agent turn is no longer active", "AbortError");
  }
}

export async function recordStop(
  { state, key }: SessionStore,
  at: number,
  logger: Logger
): Promise<void> {
  try {
    await state.setMax?.(`${key}:stop`, at, SESSION_TTL_MS);
  } catch {
    // Don't suppress Chat's abort or the application's confirmation if the
    // extra cutoff write fails. A delayed retry must not lower the cutoff.
    logger.error(
      "Could not update Linear's Stop cutoff; recording a separate Stop event"
    );
    try {
      await state.appendToList(`${key}:stops`, at, { ttlMs: SESSION_TTL_MS });
    } catch (error) {
      // With neither atomic operation available, never mistake a missing or
      // older cutoff for permission to continue an outstanding request.
      const missing = `${key}:missing-stop`;
      // Serialize only the failure marker, never wait on outbound activities.
      const covered = await withWriteLock(
        { key: missing, state },
        undefined,
        logger,
        async (checkLease) => {
          const [previous, latest] = await Promise.all([
            state.get<number>(missing),
            confirmedStop(state, key, true),
          ]);
          // A duplicate must not leave a newer failure marker that survives
          // the confirmed cutoff or extend the lifetime of an existing marker.
          if (latest !== null && latest >= at) {
            return true;
          }
          if (previous === null || previous < at) {
            await checkLease();
            await state.set(missing, at, SESSION_TTL_MS);
          }
          return false;
        }
      );
      if (!covered) {
        throw error;
      }
    }
  }
}

async function confirmedStop(
  state: StateAdapter,
  key: string,
  bestEffort = false
) {
  const primary = state.get<number>(`${key}:stop`);
  const backup = state.getList<number>(`${key}:stops`);
  // Either source can prove a duplicate. Authorizing work requires both reads.
  const [cutoff, events] = await Promise.all([
    bestEffort ? primary.catch(() => null) : primary,
    bestEffort ? backup.catch(() => []) : backup,
  ]);
  let latest = cutoff;
  for (const at of events) {
    latest = latest === null ? at : Math.max(latest, at);
  }
  return latest;
}

export async function readStop({
  state,
  key,
}: SessionStore): Promise<number | null> {
  const [latest, missing] = await Promise.all([
    confirmedStop(state, key),
    state.get<number>(`${key}:missing-stop`),
  ]);
  // A successful redelivery (or a later Stop) covers a failed write.
  if (
    (latest !== null && !Number.isFinite(latest)) ||
    (missing !== null &&
      !(typeof missing === "number" && latest !== null && latest >= missing))
  ) {
    throw new AdapterError("Linear Stop cutoff is unavailable", "linear");
  }
  return latest;
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Only serialize a mutation and its checkpoint, never a whole message turn. */
export async function withWriteLock<T>(
  { state, key }: Pick<SessionStore, "state" | "key">,
  signal: AbortSignal | undefined,
  logger: Logger,
  write: (
    checkLease: (checkStop?: () => Promise<void>) => Promise<void>
  ) => Promise<T>
): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  let validUntil = Date.now() + LEASE_MS;
  let lock = await state.acquireLock(key, LEASE_MS);
  while (!lock) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) {
      throw new AdapterError(
        "Timed out waiting to write to the Linear session",
        "linear"
      );
    }
    await delay(25);
    validUntil = Date.now() + LEASE_MS;
    lock = await state.acquireLock(key, LEASE_MS);
  }
  const held = lock;
  let extending: Promise<void> | undefined;
  const renew = () => {
    if (extending || Date.now() >= validUntil) {
      return extending;
    }
    // Measure from the start, not the end of the round trip. A successful
    // renewal can arrive after a different worker has acquired the lock.
    const until = Date.now() + LEASE_MS;
    extending = state
      .extendLock(held, LEASE_MS)
      .catch(() => false)
      .then((renewed) => {
        validUntil = renewed ? until : 0;
        extending = undefined;
      });
    return extending;
  };
  const heartbeat = setInterval(renew, LEASE_MS / 3);
  try {
    return await write(async (checkStop) => {
      await renew();
      // A cross-worker Stop can arrive while the lease renewal is pending.
      await checkStop?.();
      if (Date.now() >= validUntil) {
        throw new AdapterError("Lost the Linear session write lock", "linear");
      }
    });
  } finally {
    clearInterval(heartbeat);
    // A release failure doesn't undo a confirmed activity. The lease expires.
    await state.releaseLock(held).catch(() => {
      logger.warn("Failed to release the Linear session write lock");
    });
  }
}
