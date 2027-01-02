import { randomUUID } from "node:crypto";
import { AuthenticationError } from "@chat-adapter/shared";
import type { Lock, Logger, StateAdapter } from "chat";
import { delay, SESSION_TTL_MS } from "./session-state";

const LEASE_MS = 5000;
const LOCK_RETRY_MS = 25;

/**
 * Tracks one workspace's app installation. Kept apart from the credentials,
 * which older versions of the adapter also read and write. Holds no secrets.
 */
interface Lifecycle {
  /** When the workspace last authorized or revoked the app. */
  at: number;
  /** Identifies an installation from its install to its removal. */
  id?: string;
  /** `removing` until the credentials are deleted. `user` if no app is installed. */
  status: "installed" | "removed" | "removing" | "user";
}

export interface LifecycleStore {
  key: string;
  logger: Logger;
  readCredentials: () => Promise<{ botUserId: string } | null>;
  state: StateAdapter;
}

/**
 * Make one change at a time per workspace. Credentials have to be saved even
 * without the lock, so stop waiting once a crashed holder's lease has expired.
 */
async function locked<T>(
  { key, logger, state }: LifecycleStore,
  change: () => Promise<T>
): Promise<T> {
  let lock: Lock | null = null;
  try {
    lock = await state.acquireLock(key, LEASE_MS);
    for (let waited = 0; !lock && waited <= LEASE_MS; waited += LOCK_RETRY_MS) {
      await delay(LOCK_RETRY_MS);
      lock = await state.acquireLock(key, LEASE_MS);
    }
  } catch (error) {
    logger.warn("Could not lock the Linear installation", { error });
  }
  try {
    return await change();
  } finally {
    if (lock) {
      // The lease expires on its own.
      await state.releaseLock(lock).catch(() => undefined);
    }
  }
}

interface Grant {
  app: boolean;
  at: number;
  botUserId: string;
}

/** The record this grant leads to, if it changes, and whether it's an install. */
async function planGrant(
  { key, readCredentials, state }: LifecycleStore,
  grant: Grant
): Promise<{ installs: boolean; next?: Lifecycle }> {
  const last = await state.get<Lifecycle>(key);
  const existing = await readCredentials();
  // Always later than a revocation that's already been handled.
  const at = Math.max(grant.at, (last?.at ?? 0) + 1);
  if (!grant.app) {
    return {
      installs: false,
      next: existing === null ? { at, status: "user" } : undefined,
    };
  }
  // Credentials without a record come from an older version.
  const installed =
    last?.status === "installed"
      ? existing !== null
      : !last && existing?.botUserId === grant.botUserId;
  const id = (installed && last?.id) || randomUUID();
  return { installs: !installed, next: { at, id, status: "installed" } };
}

/** Save a new grant. Returns an ID if it installed the app, not if it renewed it. */
export async function saveGrant(
  store: LifecycleStore,
  grant: Grant,
  save: () => Promise<void>
): Promise<string | undefined> {
  const onError = (error: unknown) => {
    store.logger.error("Could not track the Linear installation", { error });
    return undefined;
  };
  return await locked(store, async () => {
    const plan = await planGrant(store, grant).catch(onError);
    await save();
    if (!plan?.next) {
      return;
    }
    await store.state.set(store.key, plan.next).catch(onError);
    return plan.installs ? plan.next.id : undefined;
  });
}

/** Undefined if it can't be read. */
export async function readLifecycle({ key, state }: LifecycleStore) {
  return await state.get<Lifecycle>(key).catch(() => undefined);
}

/** Whether to save a finished refresh. False if a new grant replaced the credentials. */
export async function canSaveRefresh(
  store: LifecycleStore,
  before: Lifecycle | null | undefined
): Promise<boolean> {
  const last = before === undefined ? undefined : await readLifecycle(store);
  if (
    !last ||
    (last.status === "user" && before?.status !== "installed") ||
    (last.at === before?.at && last.status === before.status)
  ) {
    return true;
  }
  if (last.status === "installed") {
    return false;
  }
  throw new AuthenticationError(
    "linear",
    "The Linear app was removed during the token refresh."
  );
}

/**
 * Delete revoked credentials. Returns the ID of the installation that ended, if
 * any. A revocation with an unknown time (`NaN`) is never too old to apply.
 */
export async function endInstallation(
  store: LifecycleStore,
  revokedAt: number,
  remove: () => Promise<void>
): Promise<string | undefined> {
  const { key, readCredentials, state } = store;
  return await locked(store, async () => {
    const last = await state.get<Lifecycle>(key);
    // Older than the current authorization, or already handled.
    if (
      last &&
      (revokedAt < last.at ||
        (revokedAt === last.at && last.status === "removed"))
    ) {
      return;
    }
    const existing = await readCredentials();
    const ended =
      last?.status === "removing" || (existing && last?.status !== "user");
    const id = ended ? (last?.id ?? randomUUID()) : undefined;
    const at = revokedAt || Date.now();
    if (id) {
      // If the deletion fails, a retry finishes this removal.
      await state.set<Lifecycle>(key, { at, id, status: "removing" });
    }
    await remove();
    await state.set<Lifecycle>(key, { at, status: "removed" }, SESSION_TTL_MS);
    return id;
  });
}
