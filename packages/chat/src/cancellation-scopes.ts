import { AsyncLocalStorage } from "node:async_hooks";
import { ChatError } from "./errors";
import type { Adapter, Lock, StateAdapter } from "./types";

interface Turn {
  adapter: Adapter;
  controller: AbortController;
  installation: string | undefined;
  scopes: Map<string, number>;
}

const STOP_TTL_MS = 60 * 60 * 1000;
const LOCK_TTL_MS = 5000;
const LOCK_MAX_ATTEMPTS = 25;
const LOCK_MICROTASK_ATTEMPTS = 4;
const LOCK_INITIAL_RETRY_DELAY_MS = 10;
const LOCK_MAX_RETRY_DELAY_MS = 200;
const currentTurn = new AsyncLocalStorage<Turn | undefined>();

function scopeKey(
  adapter: Adapter,
  installation: string | undefined,
  id: string,
  eventTime: number
) {
  if (!(id && Number.isFinite(eventTime))) {
    throw new ChatError(
      "Expected a scope ID and a finite event time",
      "INVALID_CANCELLATION_SCOPE"
    );
  }
  return `abort-scope:${JSON.stringify([adapter.name, installation, id])}`;
}

/** A scope can span threads and workers. Only stop events cross the process boundary. */
export class CancellationScopes {
  private readonly active = new Map<AbortController, Turn>();
  private readonly state: StateAdapter;

  constructor(state: StateAdapter) {
    this.state = state;
  }

  async run<T>(
    adapter: Adapter,
    installation: string | undefined,
    controller: AbortController,
    dispatch: () => Promise<T>
  ): Promise<T> {
    if (!adapter.supportsTurnCancellation) {
      return currentTurn.run(undefined, dispatch);
    }
    const turn: Turn = { adapter, controller, installation, scopes: new Map() };
    this.active.set(controller, turn);
    try {
      return await currentTurn.run(turn, dispatch);
    } finally {
      this.active.delete(controller);
    }
  }

  async add(adapter: Adapter, id: string, startedAt: number): Promise<void> {
    const turn = currentTurn.getStore();
    if (
      !turn ||
      turn.adapter !== adapter ||
      !this.active.has(turn.controller) ||
      turn.installation !== adapter.getConcurrencyScope?.()
    ) {
      throw new ChatError(
        "Cancellation scopes require an active cancellable turn for this adapter and installation",
        "INVALID_CANCELLATION_CONTEXT"
      );
    }
    const key = scopeKey(adapter, turn.installation, id, startedAt);
    const start = turn.scopes.get(key) ?? startedAt;
    turn.scopes.set(key, start);
    // Stop may have arrived on another worker while the adapter opened the session.
    await this.check(turn, key, start);
  }

  async abort(adapter: Adapter, id: string, stoppedAt: number): Promise<void> {
    const key = scopeKey(
      adapter,
      adapter.getConcurrencyScope?.(),
      id,
      stoppedAt
    );
    for (const turn of this.active.values()) {
      const start = turn.scopes.get(key);
      if (start !== undefined && start <= stoppedAt) {
        turn.controller.abort();
      }
    }
    await this.recordStop(key, stoppedAt);
  }

  async poll(controller: AbortController): Promise<void> {
    const turn = this.active.get(controller);
    if (turn?.scopes.size) {
      await Promise.all(
        Array.from(turn.scopes, ([key, start]) => this.check(turn, key, start))
      );
    }
  }

  private async recordStop(key: string, stoppedAt: number): Promise<void> {
    if (this.state.setMax) {
      await this.state.setMax(key, stoppedAt, STOP_TTL_MS);
      return;
    }
    // Fallback for custom StateAdapter implementations without atomic setMax.
    const lockKey = `${key}:lock`;
    let lock: Lock | null = null;
    for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
      const current = await this.state.get<number>(key);
      if (current !== null && current >= stoppedAt) {
        return;
      }
      lock = await this.state.acquireLock(lockKey, LOCK_TTL_MS);
      if (lock) {
        break;
      }
      if (attempt < LOCK_MICROTASK_ATTEMPTS) {
        await Promise.resolve();
      } else {
        const delayMs = Math.min(
          LOCK_INITIAL_RETRY_DELAY_MS *
            2 ** (attempt - LOCK_MICROTASK_ATTEMPTS),
          LOCK_MAX_RETRY_DELAY_MS
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (!lock) {
      throw new ChatError(
        `Could not acquire cancellation scope lock for ${key}`,
        "CANCELLATION_SCOPE_LOCK_TIMEOUT"
      );
    }
    try {
      const latest = await this.state.get<number>(key);
      if (latest === null || stoppedAt > latest) {
        await this.state.set(key, stoppedAt, STOP_TTL_MS);
      }
    } finally {
      await this.state.releaseLock(lock).catch(() => {});
    }
  }

  private async check(turn: Turn, key: string, start: number): Promise<void> {
    const latest = await this.state.get<number>(key);
    if (
      this.active.has(turn.controller) &&
      latest !== null &&
      latest >= start
    ) {
      turn.controller.abort();
    }
  }
}
