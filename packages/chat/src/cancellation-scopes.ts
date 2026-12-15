import { AsyncLocalStorage } from "node:async_hooks";
import { ChatError } from "./errors";
import type { Adapter, StateAdapter, TurnAbortSource } from "./types";

interface Turn {
  adapter: Adapter;
  controller: AbortController;
  installation: string | undefined;
  scopes: Map<string, { id: string; start: number }>;
}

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

/** An `AbortError` that records what stopped the turn, readable from `signal.reason`. */
export function turnAbortReason(source: TurnAbortSource): DOMException {
  return Object.assign(new DOMException("The turn was stopped", "AbortError"), {
    turnAbort: source,
  });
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
    if (!this.state.setMax) {
      throw new ChatError(
        "StateAdapter must implement setMax to use cancellation scopes",
        "UNSUPPORTED_STATE_ADAPTER"
      );
    }
    const scope = turn.scopes.get(key) ?? { id, start: startedAt };
    turn.scopes.set(key, scope);
    // Stop may have arrived on another worker while the adapter opened the session.
    await this.check(turn, key, scope);
  }

  async abort(
    adapter: Adapter,
    id: string,
    stoppedAt: number,
    ttlMs = STOP_TTL_MS
  ): Promise<void> {
    const key = scopeKey(
      adapter,
      adapter.getConcurrencyScope?.(),
      id,
      stoppedAt
    );
    for (const turn of this.active.values()) {
      const scope = turn.scopes.get(key);
      if (scope && scope.start <= stoppedAt) {
        turn.controller.abort(turnAbortReason({ type: "scope", id }));
      }
    }
    if (!this.state.setMax) {
      throw new ChatError(
        "StateAdapter must implement setMax to use cancellation scopes",
        "UNSUPPORTED_STATE_ADAPTER"
      );
    }
    await this.state.setMax(key, stoppedAt, ttlMs);
  }

  /** Whether the scope was stopped at or after `startedAt`. */
  async isStopped(
    adapter: Adapter,
    installation: string | undefined,
    id: string,
    startedAt: number
  ): Promise<boolean> {
    return await this.stoppedSince(
      scopeKey(adapter, installation, id, startedAt),
      startedAt
    );
  }

  private async stoppedSince(key: string, start: number): Promise<boolean> {
    const latest = await this.state.get<number>(key);
    return latest !== null && latest >= start;
  }

  async poll(controller: AbortController): Promise<void> {
    const turn = this.active.get(controller);
    if (turn?.scopes.size) {
      await Promise.all(
        Array.from(turn.scopes, ([key, scope]) => this.check(turn, key, scope))
      );
    }
  }

  private async check(
    turn: Turn,
    key: string,
    scope: { id: string; start: number }
  ): Promise<void> {
    if (
      (await this.stoppedSince(key, scope.start)) &&
      this.active.has(turn.controller)
    ) {
      turn.controller.abort(turnAbortReason({ type: "scope", id: scope.id }));
    }
  }
}
