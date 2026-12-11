import type { UIMessage } from "ai";
import type { WebActionInput, WebActionRequest } from "./types";

/** Optional fetch overrides for a single `sendAction` call. */
export interface WebSendActionOptions {
  /** Override the API endpoint for this request. Defaults to the `useChat` `api`. */
  api?: string;
  /** Credentials mode passed to `fetch`. */
  credentials?: RequestCredentials;
  /** Custom `fetch` implementation. */
  fetch?: typeof globalThis.fetch;
  /** Extra headers merged into the POST request. */
  headers?: HeadersInit;
  /** Abort signal to cancel the action request. */
  signal?: AbortSignal;
}

/** Parameters for {@link sendWebAction}. */
export interface SendWebActionParams<UI_MESSAGE extends UIMessage> {
  action: WebActionInput;
  api: string;
  conversationId: string;
  /** Optional guard checked before writing updates (for example after a thread switch). */
  isActive?: () => boolean;
  options?: WebSendActionOptions;
  updateMessages: (updater: (messages: UI_MESSAGE[]) => UI_MESSAGE[]) => void;
}

interface RawPart {
  data?: unknown;
  id?: string;
  state?: "done" | "streaming";
  text?: string;
  type: string;
}

interface ReplyEntry {
  part: RawPart;
  streamKey?: string;
}

const CRLF_PATTERN = /\r\n/g;
const CR_PATTERN = /\r/g;

/**
 * Normalize `regenerate()` options when consecutive assistant messages sit at
 * the target position (for example `[user, assistant(card), assistant(reply)]`
 * after a card action posted a follow-up). AI SDK's `regenerate()` slices off
 * only the single target assistant message, which would otherwise leave the
 * history ending in an assistant message that the Web adapter rejects with 400.
 * Walking back to the first assistant message in the contiguous run ensures
 * the sliced history ends with the preceding user message.
 */
export function resolveRegenerateOptions<
  UI_MESSAGE extends UIMessage,
  TOptions extends { messageId?: string } | undefined,
>(messages: readonly UI_MESSAGE[], options: TOptions): TOptions {
  if (messages.length === 0) {
    return options;
  }
  const targetIndex =
    options?.messageId == null
      ? messages.length - 1
      : messages.findIndex((msg) => msg.id === options.messageId);
  if (targetIndex <= 0 || messages[targetIndex]?.role !== "assistant") {
    return options;
  }
  let firstAssistant = targetIndex;
  while (
    firstAssistant > 0 &&
    messages[firstAssistant - 1]?.role === "assistant"
  ) {
    firstAssistant--;
  }
  if (firstAssistant === targetIndex) {
    return options;
  }
  return {
    ...options,
    messageId: messages[firstAssistant].id,
  } as TOptions;
}

/**
 * POST a card interaction to the Web adapter endpoint and apply the streamed
 * AI SDK UI message chunks onto `useChat` state.
 *
 * A `data-card` chunk whose `id` matches an existing assistant message part
 * replaces that card in place (handling `editMessage` on the clicked card).
 * Other parts (text, reasoning, new cards, tasks, plans) stream into a new
 * assistant message appended to the conversation.
 */
export async function sendWebAction<UI_MESSAGE extends UIMessage>({
  api,
  conversationId,
  action,
  isActive,
  options,
  updateMessages,
}: SendWebActionParams<UI_MESSAGE>): Promise<void> {
  const endpoint = options?.api ?? api;
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const headers = new Headers(options?.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const body: WebActionRequest = {
    type: "action",
    conversationId,
    messageId: action.messageId,
    actionId: action.actionId,
    ...(action.value !== undefined ? { value: action.value } : {}),
    ...(action.values !== undefined ? { values: action.values } : {}),
  };

  const response = await fetchFn(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(options?.credentials !== undefined
      ? { credentials: options.credentials }
      : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });

  if (!response.ok) {
    let message = `Action request failed with HTTP ${response.status}`;
    try {
      const json = (await response.json()) as { error?: unknown };
      if (typeof json?.error === "string" && json.error) {
        message = json.error;
      }
    } catch {
      // Ignore non-JSON error bodies.
    }
    throw new Error(message);
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/event-stream")) {
    throw new Error(
      `Expected text/event-stream response from action endpoint, received "${contentType || "unknown"}"`
    );
  }

  if (!response.body) {
    return;
  }

  let replyMessageId = generateClientId();
  let streamError: string | undefined;
  const replyEntries: ReplyEntry[] = [];

  const safeUpdate = (
    updater: (messages: UI_MESSAGE[]) => UI_MESSAGE[]
  ): void => {
    if (isActive && !isActive()) {
      return;
    }
    updateMessages(updater);
  };

  const syncReplyMessage = (): void => {
    if (replyEntries.length === 0) {
      return;
    }
    const targetId = replyMessageId;
    const partsSnapshot = replyEntries.map((entry) => entry.part);
    safeUpdate((messages) => {
      const idx = messages.findIndex((msg) => msg.id === targetId);
      if (idx === -1) {
        const reply = {
          id: targetId,
          role: "assistant",
          parts: partsSnapshot,
        } as unknown as UI_MESSAGE;
        return [...messages, reply];
      }
      const next = [...messages];
      next[idx] = { ...messages[idx], parts: partsSnapshot } as UI_MESSAGE;
      return next;
    });
  };

  const upsertReplyDataPart = (
    type: string,
    partId: string,
    nextPart: RawPart
  ): void => {
    const idx = replyEntries.findIndex(
      (entry) => entry.part.type === type && entry.part.id === partId
    );
    if (idx === -1) {
      replyEntries.push({ part: nextPart });
    } else {
      replyEntries[idx] = { part: nextPart };
    }
    syncReplyMessage();
  };

  const applyChunk = (chunk: Record<string, unknown>): void => {
    const type = chunk.type;
    if (typeof type !== "string") {
      return;
    }

    if (type === "start") {
      if (
        replyEntries.length === 0 &&
        typeof chunk.messageId === "string" &&
        chunk.messageId
      ) {
        replyMessageId = chunk.messageId;
      }
      return;
    }

    if (type === "error") {
      streamError =
        typeof chunk.errorText === "string" && chunk.errorText
          ? chunk.errorText
          : "Action failed";
      return;
    }

    if (type === "text-start" || type === "reasoning-start") {
      if (typeof chunk.id !== "string") {
        return;
      }
      const kind = type === "text-start" ? "text" : "reasoning";
      const streamKey = `${kind}:${chunk.id}`;
      replyEntries.push({
        streamKey,
        part: { type: kind, text: "", state: "streaming" },
      });
      syncReplyMessage();
      return;
    }

    if (type === "text-delta" || type === "reasoning-delta") {
      if (typeof chunk.id !== "string" || typeof chunk.delta !== "string") {
        return;
      }
      const kind = type === "text-delta" ? "text" : "reasoning";
      const streamKey = `${kind}:${chunk.id}`;
      const idx = replyEntries.findIndex(
        (entry) => entry.streamKey === streamKey
      );
      if (idx === -1) {
        replyEntries.push({
          streamKey,
          part: { type: kind, text: chunk.delta, state: "streaming" },
        });
      } else {
        const current = replyEntries[idx].part;
        replyEntries[idx] = {
          streamKey,
          part: { ...current, text: `${current.text ?? ""}${chunk.delta}` },
        };
      }
      syncReplyMessage();
      return;
    }

    if (type === "text-end" || type === "reasoning-end") {
      if (typeof chunk.id !== "string") {
        return;
      }
      const kind = type === "text-end" ? "text" : "reasoning";
      const streamKey = `${kind}:${chunk.id}`;
      const idx = replyEntries.findIndex(
        (entry) => entry.streamKey === streamKey
      );
      if (idx === -1) {
        return;
      }
      replyEntries[idx] = {
        part: { ...replyEntries[idx].part, state: "done" },
      };
      syncReplyMessage();
      return;
    }

    if (type.startsWith("data-") && typeof chunk.id === "string") {
      const partId = chunk.id;
      const nextPart: RawPart = { type, id: partId, data: chunk.data };

      // Only `data-card` edits reconcile against earlier assistant messages.
      // Other data parts (`data-task`, `data-plan`) are scoped to this reply.
      if (type === "data-card") {
        const targetId = replyMessageId;
        const replySnapshot =
          replyEntries.length > 0
            ? replyEntries.map((entry) => entry.part)
            : null;
        let matchedExisting = false;
        safeUpdate((messages) => {
          for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
            const msg = messages[msgIdx];
            if (msg.id === targetId || msg.role !== "assistant") {
              continue;
            }
            const parts = msg.parts as unknown as RawPart[];
            const partIdx = parts.findIndex(
              (part) => part.type === "data-card" && part.id === partId
            );
            if (partIdx !== -1) {
              matchedExisting = true;
              const updatedParts = [...parts];
              updatedParts[partIdx] = nextPart;
              const next = [...messages];
              next[msgIdx] = { ...msg, parts: updatedParts } as UI_MESSAGE;
              return next;
            }
          }
          // No earlier assistant message holds this card id: upsert on reply.
          const nextReplyParts = replySnapshot ? [...replySnapshot] : [];
          const existingIdx = nextReplyParts.findIndex(
            (part) => part.type === "data-card" && part.id === partId
          );
          if (existingIdx === -1) {
            nextReplyParts.push(nextPart);
          } else {
            nextReplyParts[existingIdx] = nextPart;
          }
          const replyIdx = messages.findIndex((msg) => msg.id === targetId);
          if (replyIdx === -1) {
            const reply = {
              id: targetId,
              role: "assistant",
              parts: nextReplyParts,
            } as unknown as UI_MESSAGE;
            return [...messages, reply];
          }
          const next = [...messages];
          next[replyIdx] = {
            ...messages[replyIdx],
            parts: nextReplyParts,
          } as UI_MESSAGE;
          return next;
        });
        if (!matchedExisting) {
          const existingIdx = replyEntries.findIndex(
            (entry) =>
              entry.part.type === "data-card" && entry.part.id === partId
          );
          if (existingIdx === -1) {
            replyEntries.push({ part: nextPart });
          } else {
            replyEntries[existingIdx] = { part: nextPart };
          }
        }
        return;
      }

      upsertReplyDataPart(type, partId, nextPart);
    }
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let pendingCr = false;
  let completedNormally = false;

  const normalizeText = (raw: string, isFinal: boolean): string => {
    const combined = pendingCr ? `\r${raw}` : raw;
    pendingCr = !isFinal && combined.endsWith("\r");
    const ready = pendingCr ? combined.slice(0, -1) : combined;
    return ready.replace(CRLF_PATTERN, "\n").replace(CR_PATTERN, "\n");
  };

  const processFrame = (frame: string): void => {
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data: ")) {
        continue;
      }
      const payload = line.slice(6);
      if (payload === "[DONE]") {
        continue;
      }
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        applyChunk(parsed as Record<string, unknown>);
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += normalizeText(decoder.decode(value, { stream: true }), false);
      let sep = buffer.indexOf("\n\n");
      while (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        processFrame(frame);
        sep = buffer.indexOf("\n\n");
      }
    }
    buffer += normalizeText(decoder.decode(), true);
    if (buffer.trim()) {
      processFrame(buffer);
    }
    completedNormally = true;
  } finally {
    let closedOpen = false;
    for (let i = 0; i < replyEntries.length; i++) {
      if (replyEntries[i].part.state === "streaming") {
        replyEntries[i] = {
          part: { ...replyEntries[i].part, state: "done" },
        };
        closedOpen = true;
      }
    }
    if (closedOpen) {
      syncReplyMessage();
    }
    if (!completedNormally) {
      await reader.cancel().catch(() => {
        // Ignore cancellation errors on an already closed stream.
      });
    }
    reader.releaseLock();
  }

  if (streamError !== undefined) {
    throw new Error(streamError);
  }
}

function generateClientId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
