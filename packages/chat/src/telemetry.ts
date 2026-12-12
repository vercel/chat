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

/** Optional, per-bot instrumentation. Return undefined to skip an operation. */
export interface ChatTelemetry {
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
      try {
        active.end(
          outcome
            ? { error: false, attributes: describe?.(outcome.value) }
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
