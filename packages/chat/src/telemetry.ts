import type { ConcurrencyStrategy } from "./types";

/** Low-cardinality metadata only. Never pass messages, identifiers or errors to providers. */
export type ChatSpanAttributes = Readonly<
  Record<string, string | number | boolean>
>;

/** A single operation owned by Chat SDK. All hooks must be synchronous. */
export interface ChatSpan {
  /** End the span after the operation settles, including any streamed post. */
  end(result: { error: boolean; attributes?: ChatSpanAttributes }): void;
  /** Invoke the callback synchronously in this span's context. */
  run?(callback: () => void): void;
}

/** Point observations that cannot be inferred from operation durations. */
export type ChatTelemetryEvent = {
  platform: string;
  strategy: ConcurrencyStrategy;
} & (
  | { type: "message.processed"; outcome: "success" | "error" }
  | { type: "message.dropped"; reason: "lock_conflict" | "queue_full" }
  | { type: "queue.depth"; depth: number }
);

/** Optional, per-bot instrumentation. Return undefined to skip an operation. */
export interface ChatTelemetry {
  /** Observe message and queue decisions synchronously, independently of tracing. */
  record?(event: ChatTelemetryEvent): void;
  startSpan(name: string, attributes: ChatSpanAttributes): ChatSpan | undefined;
}

/** Instrument the actual task, not the promise handed to waitUntil after error handling. */
export function traceOperation<T>(
  telemetry: ChatTelemetry | undefined,
  name: string,
  attributes: ChatSpanAttributes,
  operation: () => Promise<T>,
  describe?: (result: T) => ChatSpanAttributes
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
    let outcome: { value: T } | undefined;
    try {
      outcome = { value: await operation() };
      return outcome.value;
    } finally {
      let endAttributes: ChatSpanAttributes | undefined;
      if (outcome && describe) {
        try {
          endAttributes = describe(outcome.value);
        } catch {
          // Still end the span if describing the result fails.
        }
      }
      try {
        active.end(
          outcome
            ? { error: false, attributes: endAttributes }
            : { error: true }
        );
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
