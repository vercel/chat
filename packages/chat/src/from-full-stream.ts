import { StreamUsageCollector } from "./stream-usage";
import type { StreamChunk, StreamMetadata } from "./types";

/** Collect metadata in the same pass as text, without teeing the source or buffering events. */
export function normalizeStream(
  source: AsyncIterable<unknown>,
  collect?: boolean
) {
  if (!collect) {
    return { stream: fromFullStream(source) };
  }
  const started = Date.now();
  const usage = new StreamUsageCollector();
  return {
    stream: normalizeEvents(source, usage),
    getStreamMetadata: (): StreamMetadata => ({
      ...usage.snapshot(),
      durationMs: Math.max(0, Date.now() - started),
    }),
  };
}

const STREAM_CHUNK_TYPES = new Set([
  "markdown_text",
  "task_update",
  "plan_update",
  "blocks",
  "reasoning",
]);

/**
 * Normalizes an async iterable stream for use with `thread.post()`.
 *
 * Handles these stream types automatically:
 * - **Text streams** (`AsyncIterable<string>`, e.g. AI SDK `textStream`) —
 *   passed through as-is.
 * - **AI SDK full streams** (`AsyncIterable<object>`, e.g. `result.fullStream`) —
 *   extracts non-empty `text-delta` values and inserts `"\n\n"` between
 *   steps that emit text (`finish-step` marks a step boundary).
 * - **TanStack AI / AG-UI streams** (`AsyncIterable<StreamChunk>` from
 *   `chat()`) — extracts non-empty `TEXT_MESSAGE_CONTENT` deltas and inserts
 *   `"\n\n"` between messages that emit text (`TEXT_MESSAGE_END` marks a
 *   message boundary).
 * - **StreamChunk objects** (`task_update`, `plan_update`, `markdown_text`,
 *   `blocks`, `reasoning`) —
 *   passed through as-is for adapters with native structured chunk support.
 *
 * This is used internally by `thread.post()`, so you can pass any of these
 * streams directly:
 * ```ts
 * await thread.post(result.fullStream); // AI SDK, auto-detected
 * await thread.post(result.textStream); // AI SDK text only
 * await thread.post(chat({ adapter, messages })); // TanStack AI
 * ```
 */
export function fromFullStream(
  stream: AsyncIterable<unknown>
): AsyncIterable<string | StreamChunk> {
  return normalizeEvents(stream);
}

async function* normalizeEvents(
  stream: AsyncIterable<unknown>,
  usage?: StreamUsageCollector
): AsyncIterable<string | StreamChunk> {
  let needsSeparator = false;
  let hasEmittedText = false;

  for await (const event of stream) {
    // Plain string chunk (e.g. from AI SDK textStream)
    if (typeof event === "string") {
      yield event;
      continue;
    }

    // Skip non-objects
    if (event === null || typeof event !== "object" || !("type" in event)) {
      continue;
    }
    usage?.observe(event);
    const typed = event as {
      blocks?: unknown;
      delta?: unknown;
      text?: unknown;
      textDelta?: unknown;
      type: string;
    };

    // AI SDK v4 full streams emit `{ type: "reasoning", textDelta }`, which
    // shares its type with a reasoning StreamChunk but has no `text`. Skip
    // it: reasoning is only streamed from explicit reasoning chunks.
    if (typed.type === "reasoning" && typeof typed.text !== "string") {
      continue;
    }

    if (typed.type === "blocks" && !Array.isArray(typed.blocks)) {
      continue;
    }

    // Pass through StreamChunk objects (task_update, plan_update,
    // markdown_text, blocks, reasoning)
    if (STREAM_CHUNK_TYPES.has(typed.type)) {
      yield event as StreamChunk;
      continue;
    }

    // AI SDK v5 uses `textDelta`, v6 uses `text`; AG-UI (TanStack AI) uses `delta`
    const textContent = typed.text ?? typed.delta ?? typed.textDelta;
    const isTextDelta =
      typed.type === "text-delta" || typed.type === "TEXT_MESSAGE_CONTENT";
    if (isTextDelta && typeof textContent === "string" && textContent !== "") {
      if (needsSeparator && hasEmittedText) {
        yield "\n\n";
      }
      needsSeparator = false;
      hasEmittedText = true;
      yield textContent;
    } else if (
      typed.type === "finish-step" ||
      typed.type === "TEXT_MESSAGE_END"
    ) {
      needsSeparator = true;
    }
  }
}
