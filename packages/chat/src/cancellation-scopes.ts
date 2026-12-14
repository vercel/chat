import { AsyncLocalStorage } from "node:async_hooks";
import { ChatError } from "./errors";
import type { Adapter, StateAdapter } from "./types";

interface Turn {
  adapter: Adapter;
  controller: AbortController;
  installation: string | undefined;
  scopes: Map<string, number>;
}

const MAX_RECENT_STOPS = 32;
const STOP_TTL_MS = 60 * 60 * 1000;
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
    // Atomic append keeps concurrent writers from replacing a later stop with
    // an earlier one. Deduplicate retries atomically so concurrent duplicate
    // stops cannot fill the bounded list and evict a newer stop.
    const stops = await this.state.getList<number>(key);
    if (stops.some((stop) => stop >= stoppedAt)) {
      return;
    }
    const claimed = await this.state.setIfNotExists(
      `${key}:ts:${stoppedAt}`,
      1,
      STOP_TTL_MS
    );
    if (!claimed) {
      return;
    }
    await this.state.appendToList(key, stoppedAt, {
      maxLength: MAX_RECENT_STOPS,
      ttlMs: STOP_TTL_MS,
    });
  }

  async poll(controller: AbortController): Promise<void> {
    const turn = this.active.get(controller);
    if (turn?.scopes.size) {
      await Promise.all(
        Array.from(turn.scopes, ([key, start]) => this.check(turn, key, start))
      );
    }
  }

  private async check(turn: Turn, key: string, start: number): Promise<void> {
    const stops = await this.state.getList<number>(key);
    if (
      this.active.has(turn.controller) &&
      stops.some((stop) => stop >= start)
    ) {
      turn.controller.abort();
    }
  }
}
