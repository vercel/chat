/**
 * Web adapter for chat-sdk.
 *
 * Lets a chat-sdk bot serve a browser UI alongside Slack/Teams/Discord. The
 * browser POSTs the conversation, the user handler runs on the server, and
 * its output streams back in the same response body using the configured
 * protocol (AI SDK UI message stream or AG-UI).
 */

import { ValidationError } from "@chat-adapter/shared";
import {
  type ActionsElement,
  type Adapter,
  type AdapterPostableMessage,
  type CardChild,
  type CardElement,
  type ChatInstance,
  ConsoleLogger,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  isCardElement,
  type Logger,
  type MarkdownTextChunk,
  Message,
  NotImplementedError,
  type RawMessage,
  type ReasoningChunk,
  type StreamChunk,
  type StreamOptions,
  type ThreadInfo,
  type UserInfo,
} from "chat";
import {
  requireWebRequestContext,
  type WebRequestContext,
  webRequestContext,
} from "./als";
import { WebFormatConverter } from "./format-converter";
import {
  createSseResponse,
  generateId,
  parseActionRequest,
  type WebProtocol,
  type WebStreamEvent,
  webProtocols,
} from "./protocol";
import type {
  WebActionRequest,
  WebAdapterConfig,
  WebMessage,
  WebMessagePart,
  WebUser,
} from "./types";

/** Decoded thread id components for the Web adapter. */
export interface WebThreadIdData {
  conversationId: string;
  userId: string;
}

const ADAPTER_NAME = "web";
const CARD_ACTIONS_KEY_PREFIX = "web:card-actions:";
const CARD_ACTIONS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface StoredButtonControl {
  actionId: string;
  kind: "button";
  value?: string;
}

interface StoredSelectControl {
  actionId: string;
  allowedValues: string[];
  kind: "select";
}

type StoredCardControl = StoredButtonControl | StoredSelectControl;

interface StoredCardControls {
  controls: StoredCardControl[];
  inputIds: string[];
}

/** Default thread id derivation: `web:{userId}:{conversationId}`. */
const defaultThreadIdFor = (args: {
  user: WebUser;
  conversationId: string;
}): string => `${ADAPTER_NAME}:${args.user.id}:${args.conversationId}`;

export class WebAdapter implements Adapter<WebThreadIdData, WebMessage> {
  readonly name = ADAPTER_NAME;
  readonly userName: string;
  readonly persistMessageHistory: boolean;
  readonly lockScope = "thread" as const;
  readonly supportsQueuedMessages = false;
  readonly supportsReasoningChunks = true;

  protected chat: ChatInstance | null = null;
  protected readonly logger: Logger;
  protected readonly formatConverter = new WebFormatConverter();
  protected readonly protocol: WebProtocol;
  protected readonly resolveUser: WebAdapterConfig["getUser"];
  protected readonly threadIdFor: NonNullable<WebAdapterConfig["threadIdFor"]>;

  constructor(opts: WebAdapterConfig) {
    if (!opts.userName) {
      throw new ValidationError(ADAPTER_NAME, "userName is required");
    }
    if (typeof opts.getUser !== "function") {
      throw new ValidationError(
        ADAPTER_NAME,
        "getUser is required — supply a function that resolves the user from the inbound Request"
      );
    }
    this.userName = opts.userName;
    const protocolName = opts.protocol ?? "ai-sdk";
    if (!Object.hasOwn(webProtocols, protocolName)) {
      throw new ValidationError(
        ADAPTER_NAME,
        `Unknown protocol "${protocolName}". Use "ai-sdk" or "ag-ui".`
      );
    }
    this.protocol = webProtocols[protocolName];
    this.resolveUser = opts.getUser;
    this.threadIdFor = opts.threadIdFor ?? defaultThreadIdFor;
    // Default true: with no platform-side message API, the only way for
    // chat-sdk handlers to see prior turns (via thread/channel.messages) is
    // through the configured state adapter. The request body's `messages[]`
    // is not an alternative source — it is client-controlled and ignored
    // beyond the latest user message — so opting out leaves handlers with
    // only the current message.
    this.persistMessageHistory = opts.persistMessageHistory ?? true;
    this.logger = opts.logger ?? new ConsoleLogger("info", "chat-adapter-web");
  }

  initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    return Promise.resolve();
  }

  async handleWebhook(request: Request): Promise<Response> {
    if (!this.chat) {
      return jsonError(500, "Web adapter not initialized");
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, "Invalid JSON body");
    }

    let user: WebUser | null;
    try {
      user = await this.resolveUser(request);
    } catch (err) {
      this.logger.error("getUser threw", { error: err });
      return jsonError(401, "Unauthorized");
    }
    if (!user) {
      return jsonError(401, "Unauthorized");
    }
    if (user.id.includes(":")) {
      // Thread ids embed the user id between `:` delimiters
      // (`web:{userId}:{conversationId}`); a colon in the userId would
      // corrupt the round-trip through decodeThreadId.
      this.logger.error("getUser returned id with reserved ':' character", {
        userId: user.id,
      });
      return jsonError(400, "Invalid user id");
    }

    const chat = this.chat;
    const action = parseActionRequest(body);
    if (action !== null) {
      const mediaType = request.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (mediaType !== "application/json") {
        return jsonError(
          415,
          "Action requests must use Content-Type: application/json"
        );
      }
      if ("error" in action) {
        return jsonError(400, action.error);
      }
      if (action.conversationId.includes(":")) {
        return jsonError(400, "Invalid conversation id");
      }
      const threadId = this.threadIdFor({
        user,
        conversationId: action.conversationId,
      });
      const verifyError = await this.verifyCardAction(
        threadId,
        user.id,
        action
      );
      if (verifyError) {
        return jsonError(403, verifyError);
      }
      const run = {
        conversationId: action.conversationId,
        messageId: generateId(),
        runId: action.runId ?? generateId(),
      };
      return this.runSseTurn(run, threadId, user, request.signal, () =>
        chat.processAction(
          {
            actionId: action.actionId,
            adapter: this,
            messageId: action.messageId,
            raw: action,
            threadId,
            user: {
              userId: user.id,
              userName: user.name ?? user.id,
              fullName: user.name ?? user.id,
              isBot: false,
              isMe: false,
            },
            ...(action.value !== undefined ? { value: action.value } : {}),
            ...(action.values !== undefined ? { values: action.values } : {}),
          },
          undefined
        )
      );
    }

    const parsed = this.protocol.parseRequest(body);
    if ("error" in parsed) {
      return jsonError(400, parsed.error);
    }

    const conversationId = parsed.conversationId ?? generateId();
    if (!conversationId || conversationId.includes(":")) {
      return jsonError(400, "Invalid conversation id");
    }
    const threadId = this.threadIdFor({ user, conversationId });

    // The client-supplied messages array is untrusted, so the protocol only
    // returns the latest user message, with tool parts stripped. Prior turns
    // come from the state adapter (persistMessageHistory), never from the
    // request body.
    const userMessage = parsed.message;
    if (userMessage.parts.length === 0) {
      return jsonError(400, "No usable content in last user message");
    }

    const message = this.buildMessageFromUI(userMessage, threadId, user);

    const run = {
      conversationId,
      messageId: generateId(),
      runId: parsed.runId ?? generateId(),
    };
    return this.runSseTurn(
      run,
      threadId,
      user,
      request.signal,
      // Web requests are never redelivered, so a repeated message id
      // is a deliberate regenerate or reload and must reach the handler.
      // The tradeoff is that history keeps the earlier reply and stores
      // the user message twice.
      () =>
        chat.processMessage(this, threadId, message, {
          deduplicate: false,
        }),
      message
    );
  }

  getMessageSignal(message: Message): AbortSignal | undefined {
    const ctx = webRequestContext.getStore();
    return ctx && !ctx.closed && ctx.incomingMessage === message
      ? ctx.signal
      : undefined;
  }

  private runSseTurn(
    run: { conversationId: string; messageId: string; runId: string },
    threadId: string,
    user: WebUser,
    signal: AbortSignal,
    execute: () => Promise<void>,
    incomingMessage?: Message
  ): Response {
    return createSseResponse(this.protocol, async (send) => {
      for (const payload of this.protocol.begin(run)) {
        send(payload);
      }
      const ctx: WebRequestContext = {
        write: (event) => {
          for (const payload of this.protocol.encode(event)) {
            send(payload);
          }
        },
        signal,
        incomingMessage,
        threadId,
        userId: user.id,
        conversationId: run.conversationId,
        messageId: run.messageId,
        dataParts: new Set(),
        closed: false,
      };
      let errorText: string | undefined;
      try {
        await webRequestContext.run(ctx, execute);
      } catch (error) {
        // chat.processMessage / processAction already log handler errors at
        // ERROR level. Just turn the error into a string for the client.
        errorText = error instanceof Error ? error.message : "Internal error";
      } finally {
        ctx.closed = true;
      }
      for (const payload of this.protocol.end(run, errorText)) {
        send(payload);
      }
    });
  }

  private async verifyCardAction(
    threadId: string,
    userId: string,
    action: WebActionRequest
  ): Promise<string | null> {
    if (!this.chat) {
      return "Web adapter not initialized";
    }
    const stored = await this.chat
      .getState()
      .get<unknown>(cardActionsKey(threadId, userId, action.messageId));
    if (!isStoredCardControls(stored)) {
      return "Unknown or expired card action";
    }
    const matched = stored.controls.some((control) => {
      if (control.actionId !== action.actionId) {
        return false;
      }
      if (control.kind === "button") {
        return control.value === action.value;
      }
      return (
        action.value !== undefined &&
        control.allowedValues.includes(action.value)
      );
    });
    if (!matched) {
      return "Action is not allowed for this card";
    }
    if (action.values !== undefined) {
      const allowedInputs = new Set(stored.inputIds);
      const selectOptionsById = new Map<string, Set<string>>();
      for (const control of stored.controls) {
        if (control.kind !== "select") {
          continue;
        }
        let allowed = selectOptionsById.get(control.actionId);
        if (!allowed) {
          allowed = new Set();
          selectOptionsById.set(control.actionId, allowed);
        }
        for (const optionValue of control.allowedValues) {
          allowed.add(optionValue);
        }
      }
      for (const [key, val] of Object.entries(action.values)) {
        if (!allowedInputs.has(key)) {
          return `Unexpected input "${key}" for this card`;
        }
        const allowedOptions = selectOptionsById.get(key);
        if (allowedOptions && !allowedOptions.has(val)) {
          return `Invalid option for input "${key}" on this card`;
        }
      }
    }
    return null;
  }

  private async persistCardControls(
    threadId: string,
    userId: string,
    messageId: string,
    card: CardElement
  ): Promise<void> {
    if (!this.chat) {
      return;
    }
    const state = this.chat.getState();
    const key = cardActionsKey(threadId, userId, messageId);
    const stored = collectCardControls(card);
    if (stored.controls.length === 0) {
      await state.delete(key);
      return;
    }
    await state.set(key, stored, CARD_ACTIONS_TTL_MS);
  }

  parseMessage(raw: WebMessage): Message<WebMessage> {
    const text = extractText(raw);
    // The hot path uses buildMessageFromUI (which has WebUser context) and
    // does not call this method. Round-trip rehydration paths land here
    // without a WebUser, so for assistant messages we identify the bot by
    // userName, and for user messages we leave userId as "unknown".
    const isAssistant = raw.role !== "user";
    const author = isAssistant
      ? {
          userId: this.userName,
          userName: this.userName,
          fullName: this.userName,
          isBot: true,
          isMe: true,
        }
      : {
          userId: "unknown",
          userName: "unknown",
          fullName: "unknown",
          isBot: false,
          isMe: false,
        };
    return new Message<WebMessage>({
      id: raw.id,
      threadId: "",
      text,
      formatted: this.formatConverter.parseIncoming(text).formatted,
      raw,
      author,
      metadata: { dateSent: new Date(), edited: false },
      attachments: [],
    });
  }

  encodeThreadId(data: WebThreadIdData): string {
    return `${ADAPTER_NAME}:${data.userId}:${data.conversationId}`;
  }

  decodeThreadId(threadId: string): WebThreadIdData {
    const parts = threadId.split(":");
    if (parts.length < 3 || parts[0] !== ADAPTER_NAME) {
      throw new ValidationError(
        ADAPTER_NAME,
        `Invalid web thread id: ${threadId}`
      );
    }
    const [, userId, ...rest] = parts;
    return { userId, conversationId: rest.join(":") };
  }

  channelIdFromThreadId(threadId: string): string {
    // Web has no separate "channel" concept — each useChat conversation is
    // its own thread. Returning threadId keeps channel.messages and
    // thread.messages in sync and prevents cross-conversation bleed when
    // persistMessageHistory is enabled.
    return threadId;
  }

  isDM(_threadId: string): boolean {
    return true;
  }

  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<WebMessage>> {
    const ctx = requireWebRequestContext(threadId);
    const id = generateId();
    const card = extractCard(message);
    if (card) {
      return this.writeCard(ctx, threadId, id, card);
    }
    const text = adapterPostableToText(message, this.formatConverter);
    // Skip empty messages so the client doesn't render a blank assistant bubble.
    if (!text) {
      return {
        id,
        threadId,
        raw: assistantMessageFromText(id, ""),
      };
    }
    ctx.closeOpenPart?.();
    ctx.write({ type: "text-start", id });
    ctx.write({ type: "text-delta", id, delta: text });
    ctx.write({ type: "text-end", id });
    return {
      id,
      threadId,
      raw: assistantMessageFromText(id, text),
    };
  }

  /**
   * Replace an existing card during an active web request. Emits a `data-card`
   * event with `messageId` as its part `id` so the client replaces that card
   * in place. Non-card edits throw `NotImplementedError`.
   */
  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<WebMessage>> {
    const card = extractCard(message);
    if (!card) {
      throw new NotImplementedError(
        "WebAdapter.editMessage only supports replacing cards in v1."
      );
    }
    const ctx = requireWebRequestContext(threadId);
    return this.writeCard(ctx, threadId, messageId, card);
  }

  private async writeCard(
    ctx: WebRequestContext,
    threadId: string,
    id: string,
    card: CardElement
  ): Promise<RawMessage<WebMessage>> {
    const data = sanitizeCardForUser(card, ctx.userId);
    await this.persistCardControls(threadId, ctx.userId, id, data);
    // Re-check after awaiting state in case the request closed concurrently.
    if (ctx.closed) {
      throw new Error(
        "Web adapter operation invoked outside of an active request — " +
          "ensure your handler is called via Chat.processMessage during handleWebhook."
      );
    }
    ctx.closeOpenPart?.();
    const event = { type: "data-card" as const, id, data };
    ctx.write(event);
    return {
      id,
      threadId,
      raw: { id, role: "assistant", parts: [event] },
    };
  }

  /**
   * Native streaming path. Pumps text chunks straight onto the per-request SSE
   * response body — no edit loop, no rate limiting concerns. Honors the
   * inbound request's abort signal when the host reports a disconnect.
   */
  async stream(
    threadId: string,
    iterable: AsyncIterable<string | StreamChunk>,
    _options?: StreamOptions
  ): Promise<RawMessage<WebMessage>> {
    const ctx = requireWebRequestContext(threadId);
    const id = generateId();
    // The parts this stream wrote, as a client assembles them from its events.
    const parts: WebMessagePart[] = [];
    // Only one part can be open across all posts in this response. A resumed
    // stream needs a new part so its next delta appears after intervening posts.
    let open: {
      id: string;
      kind: "text" | "reasoning";
      part: WebMessagePart & { text: string };
    } | null = null;
    const started = { text: 0, reasoning: 0 };

    const closePart = () => {
      if (open) {
        ctx.write({ type: `${open.kind}-end`, id: open.id });
        open = null;
        ctx.closeOpenPart = undefined;
      }
    };
    const openPart = (kind: "text" | "reasoning") => {
      if (open?.kind === kind) {
        return open;
      }
      ctx.closeOpenPart?.();
      const index = started[kind]++;
      let partId = `${id}-reasoning-${index}`;
      if (kind === "text") {
        // The first text part reuses the message id.
        partId = index === 0 ? id : `${id}-${index}`;
      }
      const opened = { id: partId, kind, part: { type: kind, text: "" } };
      parts.push(opened.part);
      ctx.write({ type: `${kind}-start`, id: partId });
      open = opened;
      ctx.closeOpenPart = closePart;
      return opened;
    };
    const writeDelta = (kind: "text" | "reasoning", delta: string) => {
      if (!delta) {
        return;
      }
      const target = openPart(kind);
      target.part.text += delta;
      ctx.write({ type: `${kind}-delta`, id: target.id, delta });
    };

    try {
      for await (const chunk of iterable) {
        if (ctx.signal.aborted) {
          break;
        }
        if (typeof chunk === "string") {
          writeDelta("text", chunk);
          continue;
        }
        if (chunk.type === "markdown_text") {
          writeDelta("text", chunk.text);
          continue;
        }
        if (chunk.type === "reasoning") {
          writeDelta("reasoning", chunk.text);
          continue;
        }
        const event = streamChunkToDataEvent(chunk, ctx.messageId);
        if (!event) {
          continue;
        }
        // Clients replace a data part they already hold in place, so only a
        // part that is new to the response ends the open text or reasoning.
        const key = `${event.type}:${event.id}`;
        if (!ctx.dataParts.has(key)) {
          ctx.dataParts.add(key);
          ctx.closeOpenPart?.();
        }
        ctx.write(event);
        const existing = parts.findIndex(
          (part) => part.type === event.type && part.id === event.id
        );
        if (existing === -1) {
          parts.push({ ...event });
        } else {
          parts[existing] = { ...event };
        }
      }
    } finally {
      // A stream that produced nothing still sends one (empty) text part.
      if (parts.length === 0) {
        openPart("text");
      }
      closePart();
    }
    return {
      id,
      threadId,
      raw: { id, role: "assistant", parts },
    };
  }

  // ---------------------------------------------------------------------------
  // Required-by-interface methods that have no native concept on web (v1 stubs)
  // ---------------------------------------------------------------------------

  deleteMessage(_threadId: string, _messageId: string): Promise<void> {
    throw new NotImplementedError(
      "WebAdapter.deleteMessage is not supported in v1."
    );
  }

  addReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    throw new NotImplementedError(
      "WebAdapter.addReaction is not supported in v1."
    );
  }

  removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    throw new NotImplementedError(
      "WebAdapter.removeReaction is not supported in v1."
    );
  }

  startTyping(_threadId: string, _status?: string): Promise<void> {
    // Clients derive a "streaming" status from the SSE response itself, so an
    // explicit typing indicator is unnecessary on web.
    return Promise.resolve();
  }

  /**
   * Always resolves to an empty list. Web has no platform-side history API;
   * when `persistMessageHistory: true` (the default) chat-sdk's own
   * `MessageHistoryCache` backfills `thread.messages` / `channel.messages`
   * from state after this method returns.
   */
  fetchMessages(
    _threadId: string,
    _options?: FetchOptions
  ): Promise<FetchResult<WebMessage>> {
    return Promise.resolve({ messages: [] });
  }

  fetchThread(threadId: string): Promise<ThreadInfo> {
    return Promise.resolve({
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      isDM: true,
      metadata: {},
    });
  }

  getUser(_userId: string): Promise<UserInfo | null> {
    // The Web adapter doesn't have a user directory — host apps can supply
    // their own via WebAdapterConfig.getUser.
    return Promise.resolve(null);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  protected buildMessageFromUI(
    uiMessage: WebMessage,
    threadId: string,
    user: WebUser
  ): Message<WebMessage> {
    const text = extractText(uiMessage);
    return new Message<WebMessage>({
      id: uiMessage.id,
      threadId,
      text,
      formatted: this.formatConverter.parseIncoming(text).formatted,
      raw: uiMessage,
      author: {
        userId: user.id,
        userName: user.name ?? user.id,
        fullName: user.name ?? user.id,
        isBot: false,
        isMe: false,
      },
      metadata: { dateSent: new Date(), edited: false },
      attachments: [],
    });
  }
}

// =============================================================================
// Helpers (module-private)
// =============================================================================

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function extractText(message: WebMessage): string {
  const texts: string[] = [];
  for (const part of message.parts) {
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    }
  }
  return texts.join("\n");
}

type WebDataEvent = Extract<
  WebStreamEvent,
  { type: "data-task" | "data-plan" }
>;

/**
 * Map a structured chunk to a data event, or `null` for a chunk the wire
 * protocols can't carry. The `ai-sdk` protocol sends the event as the
 * `data-*` part useChat stores on the message.
 */
function streamChunkToDataEvent(
  chunk: Exclude<StreamChunk, MarkdownTextChunk | ReasoningChunk>,
  messageId: string
): WebDataEvent | null {
  // Each case destructures on its own: TypeScript doesn't narrow a rest
  // element through a destructured discriminant.
  switch (chunk.type) {
    case "task_update": {
      const { type: _, ...data } = chunk;
      // Keyed by task id, so each update replaces that task's previous state.
      // Clients reject a data part whose id isn't a string.
      return typeof data.id === "string"
        ? { type: "data-task", id: data.id, data }
        : null;
    }
    case "plan_update": {
      const { type: _, ...data } = chunk;
      // A response has one plan, keyed by the assistant message id.
      return { type: "data-plan", id: messageId, data };
    }
    case "blocks":
      // Slack Block Kit has no counterpart in the wire protocols.
      return null;
    default:
      // Chunk types added to core later reach here before this adapter
      // maps them.
      chunk satisfies never;
      return null;
  }
}

function cardActionsKey(
  threadId: string,
  userId: string,
  messageId: string
): string {
  return `${CARD_ACTIONS_KEY_PREFIX}${threadId}:${userId}:${messageId}`;
}

function collectCardControls(card: CardElement): StoredCardControls {
  const controls: StoredCardControl[] = [];
  const inputIds = new Set<string>();
  collectChildrenControls(card.children, controls, inputIds);
  return { controls, inputIds: [...inputIds] };
}

function collectChildrenControls(
  children: CardChild[],
  controls: StoredCardControl[],
  inputIds: Set<string>
): void {
  for (const child of children) {
    if (child.type === "actions") {
      for (const item of child.children) {
        if (item.type === "button") {
          if (item.disabled) {
            continue;
          }
          controls.push({
            kind: "button",
            actionId: item.id,
            ...(item.value !== undefined ? { value: item.value } : {}),
          });
        } else if (item.type === "select" || item.type === "radio_select") {
          controls.push({
            kind: "select",
            actionId: item.id,
            allowedValues: item.options.map((opt) => opt.value),
          });
          inputIds.add(item.id);
        }
      }
    } else if (child.type === "text_input") {
      inputIds.add(child.id);
    } else if (child.type === "section") {
      collectChildrenControls(child.children, controls, inputIds);
    }
  }
}

function isStoredCardControls(value: unknown): value is StoredCardControls {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (!(Array.isArray(record.controls) && Array.isArray(record.inputIds))) {
    return false;
  }
  for (const id of record.inputIds) {
    if (typeof id !== "string") {
      return false;
    }
  }
  for (const item of record.controls) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return false;
    }
    const control = item as Record<string, unknown>;
    if (typeof control.actionId !== "string") {
      return false;
    }
    if (control.kind === "button") {
      if (control.value !== undefined && typeof control.value !== "string") {
        return false;
      }
    } else if (control.kind === "select") {
      if (
        !Array.isArray(control.allowedValues) ||
        control.allowedValues.some((v) => typeof v !== "string")
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function extractCard(message: AdapterPostableMessage): CardElement | null {
  if (typeof message === "string") {
    return null;
  }
  if (isCardElement(message)) {
    return message;
  }
  if ("card" in message && isCardElement(message.card)) {
    return message.card;
  }
  return null;
}

/**
 * Filter `visibleTo` buttons for the resolved web user and strip server-only
 * fields (`visibleTo`, raw `callbackUrl`) before sending a card to the browser.
 */
function sanitizeCardForUser(card: CardElement, userId: string): CardElement {
  return {
    ...card,
    children: sanitizeCardChildren(card.children, userId),
  };
}

function sanitizeCardChildren(
  children: CardChild[],
  userId: string
): CardChild[] {
  const result: CardChild[] = [];
  for (const child of children) {
    if (child.type === "actions") {
      const sanitized = sanitizeActionsElement(child, userId);
      if (sanitized) {
        result.push(sanitized);
      }
    } else if (child.type === "section") {
      result.push({
        ...child,
        children: sanitizeCardChildren(child.children, userId),
      });
    } else {
      result.push(child);
    }
  }
  return result;
}

function sanitizeActionsElement(
  actions: ActionsElement,
  userId: string
): ActionsElement | null {
  const kept: ActionsElement["children"] = [];
  let droppedAny = false;
  for (const item of actions.children) {
    if (item.type === "button") {
      if (item.visibleTo?.length && !item.visibleTo.includes(userId)) {
        droppedAny = true;
        continue;
      }
      const {
        callbackUrl: _callbackUrl,
        visibleTo: _visibleTo,
        ...rest
      } = item;
      kept.push(rest);
    } else if (item.type === "link-button") {
      if (item.visibleTo?.length && !item.visibleTo.includes(userId)) {
        droppedAny = true;
        continue;
      }
      const { visibleTo: _visibleTo, ...rest } = item;
      kept.push(rest);
    } else {
      kept.push(item);
    }
  }
  if (droppedAny && kept.length === 0) {
    return null;
  }
  return { type: "actions", children: kept };
}

function adapterPostableToText(
  message: AdapterPostableMessage,
  formatConverter: WebFormatConverter
): string {
  if (typeof message === "string") {
    return message;
  }
  if ("raw" in message && typeof message.raw === "string") {
    return message.raw;
  }
  if ("markdown" in message && typeof message.markdown === "string") {
    return message.markdown;
  }
  if ("ast" in message) {
    return formatConverter.fromAst(message.ast);
  }
  return "";
}

function assistantMessageFromText(id: string, text: string): WebMessage {
  return {
    id,
    role: "assistant",
    parts: [{ type: "text", text }],
  };
}
