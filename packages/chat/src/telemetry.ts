import type { ConcurrencyStrategy } from "./types";

/** Low-cardinality metadata only. Never pass messages, identifiers or errors to providers. */
export type ChatSpanAttributes = Readonly<
  Record<string, string | number | boolean>
>;

/** A single operation owned by Chat SDK. All hooks must be synchronous. */
export interface ChatSpan {
  /**
   * End the span after the operation settles, including any streamed post.
   * `error` is true when the operation failed. A message the concurrency
   * strategy rejects on arrival ends with `error: false` and
   * `chat.outcome: "dropped"` in `attributes`, including a lock-conflict drop
   * that rejects with `LockError`.
   */
  end(result: { error: boolean; attributes?: ChatSpanAttributes }): void;
  /** Invoke the callback synchronously in this span's context. */
  run?(callback: () => void): void;
}

/**
 * Point observations that cannot be inferred from operation durations.
 * `message.enqueued` carries the queue depth right after the message joined it.
 */
export type ChatTelemetryEvent = {
  platform: string;
  strategy: ConcurrencyStrategy;
} & (
  | { type: "message.processed"; outcome: "success" | "error" }
  | { type: "message.dropped"; reason: "lock_conflict" | "queue_full" }
  | { type: "message.enqueued"; depth: number }
);

/** Optional, per-bot instrumentation. Return undefined to skip an operation. */
export interface ChatTelemetry {
  /** Observe message and queue decisions synchronously, independently of tracing. */
  record?(event: ChatTelemetryEvent): void;
  /**
   * Invoke the callback synchronously outside any active span. Chat SDK starts
   * initialization here, so listeners that adapters keep running afterwards
   * don't join the trace of the request that triggered it.
   */
  runDetached?(callback: () => void): void;
  startSpan(name: string, attributes: ChatSpanAttributes): ChatSpan | undefined;
}

/**
 * Instrument the actual task, not the promise handed to waitUntil after error handling.
 * `describeError` can return attributes for a rejection that is an expected
 * outcome, which ends the span without the error flag. The task still rejects.
 */
export function traceOperation<T>(
  telemetry: ChatTelemetry | undefined,
  name: string,
  attributes: ChatSpanAttributes,
  operation: () => Promise<T>,
  describe?: (result: T) => ChatSpanAttributes | undefined,
  describeError?: (error: unknown) => ChatSpanAttributes | undefined
): Promise<T> {
  if (!telemetry) {
    return operation();
  }
  let span: ChatSpan | undefined;
  try {
    span = telemetry.startSpan(name, attributes);
  } catch {
    return operation();
  }
  if (!span) {
    return operation();
  }

  async function execute(active: ChatSpan) {
    let result: Parameters<ChatSpan["end"]>[0] = { error: true };
    try {
      const value = await operation();
      result = { error: false, attributes: attempt(() => describe?.(value)) };
      return value;
    } catch (error) {
      const expected = attempt(() => describeError?.(error));
      if (expected) {
        result = { error: false, attributes: expected };
      }
      throw error;
    } finally {
      try {
        active.end(result);
      } catch {
        // Instrumentation must never mask an error or change a response.
      }
    }
  }

  // A broken context manager can throw before or after entering the callback.
  // Never drop or replay the operation, especially a message send.
  const active = span;
  let task: Promise<T> | undefined;
  function start() {
    task ??= execute(active);
  }
  try {
    active.run?.(start);
  } catch {
    // Fall back to the caller's context if the callback didn't run.
  }
  task ??= execute(active);
  return task;
}

/** Describing a result must never keep a span from ending. */
function attempt<T>(describe: () => T): T | undefined {
  try {
    return describe();
  } catch {
    return undefined;
  }
}

/**
 * Run `callback` exactly once, outside any active span when the provider
 * supports it. A failing hook falls back to the caller's context.
 */
export function runDetached<T>(
  telemetry: ChatTelemetry | undefined,
  callback: () => T
): T {
  if (!telemetry?.runDetached) {
    return callback();
  }
  function settle(): { value: T } | { error: unknown } {
    try {
      return { value: callback() };
    } catch (error) {
      return { error };
    }
  }
  let outcome: { value: T } | { error: unknown } | undefined;
  try {
    telemetry.runDetached(() => {
      outcome ??= settle();
    });
  } catch {
    // Fall back to the caller's context if the callback didn't run.
  }
  outcome ??= settle();
  if ("error" in outcome) {
    throw outcome.error;
  }
  return outcome.value;
}
