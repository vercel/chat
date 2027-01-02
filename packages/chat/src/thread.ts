import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from "@workflow/serde";
import type { Root } from "mdast";
import { type CallbackOptions, processCardCallbackUrls } from "./callback-url";
import { cardToFallbackText } from "./cards";
import { ChannelImpl, deriveChannelId } from "./channel";
import { ChatBinding, type ChatSingleton } from "./chat-singleton";
import { fromFullStream, normalizeStream } from "./from-full-stream";
import { hasNextPage } from "./history/pagination";
import { type ChatElement, isJSX, toCardElement } from "./jsx-runtime";
import type { Logger } from "./logger";
import {
  paragraph,
  parseMarkdown,
  root,
  text as textNode,
  toPlainText,
} from "./markdown";
import {
  Message,
  type SerializedMessage,
  sentMessageMetadata,
  setMessageAdapter,
} from "./message";
import { isPostableObject, postPostableObject } from "./postable-object";
import { StreamingMarkdownRenderer } from "./streaming-markdown";
import { type ChatTelemetry, traceOperation } from "./telemetry";
import type { ThreadHistoryCache } from "./thread-history";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  Author,
  Channel,
  ChannelVisibility,
  EphemeralMessage,
  MessageMetadata,
  PostableMarkdown,
  PostableMessage,
  PostableObject,
  PostEphemeralOptions,
  RawMessage,
  ScheduledMessage,
  SentMessage,
  StateAdapter,
  StreamChunk,
  StreamEvent,
  StreamOptions,
  Thread,
  TypingOptions,
} from "./types";
import { ChatError, NotImplementedError, THREAD_STATE_TTL_MS } from "./types";

/**
 * Serialized thread data for passing to external systems (e.g., workflow engines).
 */
export interface SerializedThread {
  _type: "chat:Thread";
  adapterName: string;
  channelId: string;
  channelVisibility?: ChannelVisibility;
  currentMessage?: SerializedMessage;
  id: string;
  isDM: boolean;
}

/**
 * Config for creating a ThreadImpl with explicit adapter/state instances.
 */
interface ThreadImplConfigWithAdapter {
  adapter: Adapter;
  channelId: string;
  channelVisibility?: ChannelVisibility;
  currentMessage?: Message;
  fallbackStreamingPlaceholderText?: string | null;
  id: string;
  initialMessage?: Message;
  isDM?: boolean;
  isSubscribedContext?: boolean;
  logger?: Logger;
  signal?: AbortSignal;
  stateAdapter: StateAdapter;
  streamingUpdateIntervalMs?: number;
  telemetry?: ChatTelemetry | undefined;
  threadHistory?: ThreadHistoryCache;
}

/**
 * Config for creating a ThreadImpl with lazy adapter resolution.
 * The adapter will be looked up from the Chat singleton on first access.
 */
interface ThreadImplConfigLazy {
  adapterName: string;
  channelId: string;
  channelVisibility?: ChannelVisibility;
  chat?: ChatSingleton;
  currentMessage?: Message;
  fallbackStreamingPlaceholderText?: string | null;
  id: string;
  initialMessage?: Message;
  isDM?: boolean;
  isSubscribedContext?: boolean;
  logger?: Logger;
  signal?: AbortSignal;
  streamingUpdateIntervalMs?: number;
}

type ThreadImplConfig = ThreadImplConfigWithAdapter | ThreadImplConfigLazy;

function isLazyConfig(
  config: ThreadImplConfig
): config is ThreadImplConfigLazy {
  return "adapterName" in config && !("adapter" in config);
}

/** State key prefix for thread state */
const THREAD_STATE_KEY_PREFIX = "thread-state:";

/**
 * Check if a value is an AsyncIterable (like AI SDK's textStream or fullStream).
 */
function isAsyncIterable(
  value: unknown
): value is AsyncIterable<string | StreamChunk | StreamEvent> {
  return (
    value !== null && typeof value === "object" && Symbol.asyncIterator in value
  );
}

function withAiGenerated(
  postable: PostableMarkdown,
  options: StreamOptions | undefined
): PostableMarkdown {
  return options?.aiGenerated ? { ...postable, aiGenerated: true } : postable;
}

function withMessageFlags(
  postable: PostableMarkdown,
  options: StreamOptions | undefined
): PostableMarkdown {
  return {
    ...withAiGenerated(postable, options),
    ...(options?.feedbackButtons ? { feedbackButtons: true } : {}),
  };
}

let neverAbortedSignal: AbortSignal | undefined;

/**
 * Returns a shared signal that never aborts.
 *
 * Created lazily because Workflow DevKit evaluates this module inside a VM
 * that has no `AbortController`. Threads revived there get an inert stand-in.
 */
function getNeverAbortedSignal(): AbortSignal {
  if (!neverAbortedSignal) {
    neverAbortedSignal =
      typeof AbortController === "function"
        ? new AbortController().signal
        : ({
            aborted: false,
            reason: undefined,
            onabort: null,
            throwIfAborted() {
              // Never aborts.
            },
            addEventListener() {
              // Never aborts, so listeners never fire.
            },
            removeEventListener() {
              // Nothing to remove.
            },
            dispatchEvent: () => false,
          } as unknown as AbortSignal);
  }
  return neverAbortedSignal;
}

async function* withoutReasoning(
  source: AsyncIterable<string | StreamChunk>
): AsyncIterable<string | StreamChunk> {
  for await (const chunk of source) {
    if (typeof chunk === "string" || chunk.type !== "reasoning") {
      yield chunk;
    }
  }
}

function chunkText(chunk: string | StreamChunk): string | undefined {
  if (typeof chunk === "string") {
    return chunk;
  }
  if (chunk.type === "markdown_text") {
    return chunk.text;
  }
  return undefined;
}

async function* tapText(
  source: AsyncIterable<string | StreamChunk>,
  onText: (text: string) => void
): AsyncIterable<string | StreamChunk> {
  for await (const chunk of source) {
    onText(chunkText(chunk) ?? "");
    yield chunk;
  }
}

async function* textOnly(
  source: AsyncIterable<string | StreamChunk>
): AsyncIterable<string> {
  for await (const chunk of source) {
    const text = chunkText(chunk);
    if (text !== undefined) {
      yield text;
    }
  }
}

async function* takeUntilAborted<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal,
  onComplete: () => void
): AsyncIterable<T> {
  const iterator = source[Symbol.asyncIterator]();
  let onAbort: (() => void) | undefined;
  try {
    while (!signal.aborted) {
      const aborted = new Promise<IteratorResult<T>>((resolve) => {
        onAbort = () =>
          resolve({ done: true, value: undefined as unknown as T });
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const next = iterator.next();
      const result = await Promise.race([next, aborted]);
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      if (signal.aborted) {
        return;
      }
      if (result.done) {
        onComplete();
        return;
      }
      yield result.value;
    }
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    if (iterator.return) {
      iterator.return().catch(() => {
        // Cancellation is best-effort. Model APIs should also receive signal.
      });
    }
  }
}

function closeSource(open: () => AsyncIterator<unknown>): void {
  Promise.resolve()
    .then(() => open().return?.())
    .catch(() => undefined);
}

export class ThreadImpl<TState = Record<string, unknown>>
  implements Thread<TState>
{
  readonly id: string;
  readonly channelId: string;
  readonly isDM: boolean;
  readonly channelVisibility: ChannelVisibility;
  readonly signal: AbortSignal;

  /** Direct adapter instance (if provided) */
  private _adapter?: Adapter;
  /** Chat ownership for restored threads */
  private readonly _binding?: ChatBinding;
  /** Adapter name for lazy resolution */
  private readonly _adapterName?: string;
  /** Direct state adapter instance (if provided) */
  private _stateAdapterInstance?: StateAdapter;
  private _recentMessages: Message[] = [];
  private _isSubscribedContext: boolean;
  /** Current message context for streaming - provides userId/teamId */
  private readonly _currentMessage?: Message;
  /** Update interval for fallback streaming */
  private readonly _streamingUpdateIntervalMs: number | undefined;
  /** Placeholder text for fallback streaming (post + edit) */
  private readonly _fallbackStreamingPlaceholderText: string | null | undefined;
  /** Cached channel instance */
  private _channel?: Channel<TState>;
  /** Thread history cache (set only for adapters with persistThreadHistory) */
  private readonly _threadHistory?: ThreadHistoryCache;
  private readonly _telemetry?: ChatTelemetry;
  private readonly _logger?: Logger;
  private _typingStarted = false;

  constructor(config: ThreadImplConfig) {
    this.id = config.id;
    this.channelId = config.channelId;
    this.isDM = config.isDM ?? false;
    this.channelVisibility = config.channelVisibility ?? "unknown";
    this.signal = config.signal ?? getNeverAbortedSignal();
    this._isSubscribedContext = config.isSubscribedContext ?? false;
    this._currentMessage = config.currentMessage;
    this._logger = config.logger;
    this._streamingUpdateIntervalMs = config.streamingUpdateIntervalMs;
    this._fallbackStreamingPlaceholderText =
      config.fallbackStreamingPlaceholderText;

    if (isLazyConfig(config)) {
      // Lazy resolution mode - store adapter name for later lookup
      this._adapterName = config.adapterName;
      this._binding = new ChatBinding(config.chat);
    } else {
      // Direct mode - store adapter and state instances
      this._adapter = config.adapter;
      this._stateAdapterInstance = config.stateAdapter;
      this._threadHistory = config.threadHistory;
      this._telemetry = config.telemetry;
    }

    if (config.initialMessage) {
      this._recentMessages = [config.initialMessage];
    }
  }

  /**
   * Get the adapter for this thread.
   * If created with lazy config, resolves from Chat singleton on first access.
   */
  get adapter(): Adapter {
    if (this._adapter) {
      this._binding?.resolveOwner(this._adapter);
      return this._adapter;
    }

    if (!(this._adapterName && this._binding)) {
      throw new Error("Thread has no adapter configured");
    }

    // Lazy resolution from singleton (cached for subsequent accesses)
    this._adapter = this._binding.resolveAdapter(this._adapterName);
    return this._adapter;
  }

  /**
   * Get the state adapter for this thread.
   * If created with lazy config, resolves from Chat singleton on first access.
   */
  private get _stateAdapter(): StateAdapter {
    if (this._stateAdapterInstance) {
      return this._stateAdapterInstance;
    }

    if (!this._binding) {
      throw new Error("Thread has no state adapter configured");
    }

    // Lazy resolution; only cache state from the Chat that owns the adapter
    const { owned, state } = this._binding.resolveState(this.adapter);
    if (owned) {
      this._stateAdapterInstance = state;
    }
    return state;
  }

  /**
   * The state adapter this thread stores its callback buttons in.
   * @internal Used by chat/workflow to read and delete callback receipts.
   */
  getStateAdapter(): StateAdapter {
    return this._stateAdapter;
  }

  get recentMessages(): Message[] {
    return this._recentMessages;
  }

  set recentMessages(messages: Message[]) {
    this._recentMessages = messages;
  }

  /**
   * Get the current thread state.
   * Returns null if no state has been set.
   */
  get state(): Promise<TState | null> {
    return this._stateAdapter.get<TState>(
      `${THREAD_STATE_KEY_PREFIX}${this.id}`
    );
  }

  /**
   * Set the thread state. Merges with existing state by default.
   * State is persisted for 30 days.
   */
  async setState(
    newState: Partial<TState>,
    options?: { replace?: boolean }
  ): Promise<void> {
    const key = `${THREAD_STATE_KEY_PREFIX}${this.id}`;

    if (options?.replace) {
      // Replace entire state
      await this._stateAdapter.set(key, newState, THREAD_STATE_TTL_MS);
    } else {
      // Merge with existing state
      const existing = await this._stateAdapter.get<TState>(key);
      const merged = { ...existing, ...newState };
      await this._stateAdapter.set(key, merged, THREAD_STATE_TTL_MS);
    }
  }

  private resolveTelemetry(): ChatTelemetry | undefined {
    return (
      this._telemetry ?? this._binding?.resolveOwner(this.adapter)?.telemetry
    );
  }

  /**
   * Get the Channel containing this thread.
   * Lazy-created and cached.
   */
  get channel(): Channel<TState> {
    if (!this._channel) {
      const channelId = deriveChannelId(this.adapter, this.id);
      this._channel = new ChannelImpl<TState>({
        telemetry: this.resolveTelemetry(),
        id: channelId,
        adapter: this.adapter,
        stateAdapter: this._stateAdapter,
        isDM: this.isDM,
        channelVisibility: this.channelVisibility,
        threadHistory: this._threadHistory,
      });
    }
    return this._channel;
  }

  /**
   * Iterate messages newest first (backward from most recent).
   * Auto-paginates lazily.
   */
  get messages(): AsyncIterable<Message> {
    return this.iterateMessages();
  }

  /** @internal Bound SDK history reads without bypassing the state cache. */
  iterateMessages(budget?: {
    maxPages: number;
    pageSize: number;
  }): AsyncIterable<Message> {
    const adapter = this.adapter;
    const threadId = this.id;
    const threadHistory = this._threadHistory;

    return {
      async *[Symbol.asyncIterator]() {
        let cursor: string | undefined;
        let yieldedAny = false;
        let pages = 0;

        while (!budget || pages < budget.maxPages) {
          const result = await adapter.fetchMessages(threadId, {
            cursor,
            direction: "backward",
            ...(budget && { limit: budget.pageSize, singleNativePage: true }),
          });
          pages++;

          // Messages within a page are chronological (oldest first),
          // but we want newest first, so reverse the page
          const reversed = [...result.messages].reverse();
          for (const message of reversed) {
            yieldedAny = true;
            yield message;
          }

          if (!hasNextPage(cursor, result.nextCursor, result.messages)) {
            break;
          }

          cursor = result.nextCursor;
        }

        // Fall back to cached history if adapter returned nothing
        if (!yieldedAny && threadHistory) {
          const cached = await threadHistory.getMessages(
            threadId,
            budget && budget.pageSize * budget.maxPages
          );
          // Yield newest first
          for (let i = cached.length - 1; i >= 0; i--) {
            yield cached[i];
          }
        }
      },
    };
  }

  get allMessages(): AsyncIterable<Message> {
    const adapter = this.adapter;
    const threadId = this.id;
    const threadHistory = this._threadHistory;

    return {
      async *[Symbol.asyncIterator]() {
        let cursor: string | undefined;
        let yieldedAny = false;

        while (true) {
          // Use forward direction to iterate from oldest to newest
          const result = await adapter.fetchMessages(threadId, {
            limit: 100,
            cursor,
            direction: "forward",
          });

          for (const message of result.messages) {
            yieldedAny = true;
            yield message;
          }

          if (!hasNextPage(cursor, result.nextCursor, result.messages)) {
            break;
          }

          cursor = result.nextCursor;
        }

        // Fall back to cached history if adapter returned nothing
        if (!yieldedAny && threadHistory) {
          const cached = await threadHistory.getMessages(threadId);
          for (const message of cached) {
            yield message;
          }
        }
      },
    };
  }

  async getParticipants(): Promise<Author[]> {
    const seen = new Map<string, Author>();

    // Include the current message author if available
    if (
      this._currentMessage &&
      !this._currentMessage.author.isMe &&
      !this._currentMessage.author.isBot
    ) {
      seen.set(this._currentMessage.author.userId, this._currentMessage.author);
    }

    // Scan all messages for unique human authors
    for await (const message of this.allMessages) {
      if (
        message.author.isMe ||
        message.author.isBot ||
        seen.has(message.author.userId)
      ) {
        continue;
      }
      seen.set(message.author.userId, message.author);
    }

    return [...seen.values()];
  }

  async isSubscribed(): Promise<boolean> {
    // Short-circuit if we know we're in a subscribed context
    if (this._isSubscribedContext) {
      return true;
    }
    return this._stateAdapter.isSubscribed(this.id);
  }

  async subscribe(): Promise<void> {
    await this._stateAdapter.subscribe(this.id);
    // Allow adapters to set up platform-specific subscriptions
    if (this.adapter.onThreadSubscribe) {
      await this.adapter.onThreadSubscribe(this.id);
    }
  }

  async unsubscribe(): Promise<void> {
    await this._stateAdapter.unsubscribe(this.id);
    this._isSubscribedContext = false;
  }

  async post<T extends PostableObject>(message: T): Promise<T>;
  async post(
    message:
      | string
      | AdapterPostableMessage
      | AsyncIterable<string>
      | ChatElement
  ): Promise<SentMessage>;
  async post(
    message: string | PostableMessage | ChatElement
  ): Promise<SentMessage | PostableObject> {
    const telemetry = this.resolveTelemetry();
    if (!telemetry) {
      return await this.postMessage(message);
    }
    return await traceOperation(
      telemetry,
      "chat.thread.post",
      { "chat.platform": this.adapter.name },
      () => this.postMessage(message)
    );
  }

  private async postMessage(
    message: string | PostableMessage | ChatElement
  ): Promise<SentMessage | PostableObject> {
    if (isPostableObject(message)) {
      // StreamingPlan PostableObject - route to streaming with options
      if (message.kind === "stream") {
        const data = message.getPostData() as {
          stream: AsyncIterable<string | StreamChunk | StreamEvent>;
          options: {
            aiGenerated?: boolean;
            feedbackButtons?: boolean;
            groupTasks?: "plan" | "timeline";
            endWith?: unknown[];
            sessionStatus?: StreamOptions["sessionStatus"];
            updateIntervalMs?: number;
          };
        };
        const streamOptions: StreamOptions = {
          ...(data.options.aiGenerated ? { aiGenerated: true } : {}),
          ...(data.options.feedbackButtons ? { feedbackButtons: true } : {}),
          ...(data.options.updateIntervalMs !== undefined
            ? { updateIntervalMs: data.options.updateIntervalMs }
            : {}),
          ...(data.options.groupTasks
            ? { taskDisplayMode: data.options.groupTasks }
            : {}),
          ...(data.options.endWith ? { stopBlocks: data.options.endWith } : {}),
          ...(data.options.sessionStatus
            ? { sessionStatus: data.options.sessionStatus }
            : {}),
        };
        await this.handleStream(data.stream, streamOptions);
        return message;
      }
      await this.handlePostableObject(message);
      return message;
    }

    // Handle AsyncIterable (streaming)
    if (isAsyncIterable(message)) {
      return this.handleStream(message);
    }

    // After filtering out streams, we have an AdapterPostableMessage
    // Auto-convert JSX elements to CardElement
    let postable: string | AdapterPostableMessage = message as
      | string
      | AdapterPostableMessage;
    if (isJSX(message)) {
      const card = toCardElement(message);
      if (!card) {
        throw new Error("Invalid JSX element: must be a Card element");
      }
      postable = card;
    }

    postable = await this.processCallbackUrls(postable);

    let rawMessage: RawMessage<unknown>;
    try {
      rawMessage = await this.adapter.postMessage(this.id, postable);
    } finally {
      await this.finishTyping();
    }

    // Create a SentMessage with edit/delete capabilities
    const result = this.createSentMessage(
      rawMessage.id,
      postable,
      rawMessage.threadId,
      undefined,
      undefined,
      rawMessage.attachments
    );

    // Cache sent message for adapters with persistent history
    if (this._threadHistory) {
      await this._threadHistory.append(this.id, new Message(result));
    }

    return result;
  }

  private async handlePostableObject(obj: PostableObject): Promise<void> {
    try {
      await postPostableObject(
        obj,
        this.adapter,
        this.id,
        (threadId, message) => this.adapter.postMessage(threadId, message),
        this._logger
      );
    } finally {
      await this.finishTyping();
    }
  }

  async postEphemeral(
    user: string | Author,
    message: AdapterPostableMessage | ChatElement,
    options: PostEphemeralOptions
  ): Promise<EphemeralMessage | null> {
    const telemetry = this.resolveTelemetry();
    if (!telemetry) {
      return await this.postEphemeralMessage(user, message, options);
    }
    return await traceOperation(
      telemetry,
      "chat.thread.postEphemeral",
      { "chat.platform": this.adapter.name },
      () => this.postEphemeralMessage(user, message, options)
    );
  }

  private async postEphemeralMessage(
    user: string | Author,
    message: AdapterPostableMessage | ChatElement,
    options: PostEphemeralOptions
  ): Promise<EphemeralMessage | null> {
    const { fallbackToDM } = options;
    const userId = typeof user === "string" ? user : user.userId;

    // Convert JSX to card if needed
    let postable: AdapterPostableMessage;
    if (isJSX(message)) {
      const card = toCardElement(message);
      if (!card) {
        throw new Error("Invalid JSX element: must be a Card element");
      }
      postable = card;
    } else {
      // Safe cast: if not JSX, it must be AdapterPostableMessage
      postable = message as AdapterPostableMessage;
    }

    // Let the adapter handle native ephemeral or a context-aware fallback
    if (
      this.adapter.postEphemeral &&
      this.adapter.canPostEphemeralInPlace?.(this.id, userId, options) !== false
    ) {
      postable = await this.processCallbackUrls(postable);
      return this.adapter.postEphemeral(this.id, userId, postable, options);
    }

    // No native support - either fallback to DM or return null
    if (!fallbackToDM) {
      return null;
    }

    // Fallback: send via DM
    if (this.adapter.openDM) {
      const dmThreadId = await this.adapter.openDM(userId);
      postable = await this.processCallbackUrls(postable, {
        id: this.adapter.channelIdFromThreadId(dmThreadId),
        type: "channel",
      });
      const result = await this.adapter.postMessage(dmThreadId, postable);
      return {
        id: result.id,
        threadId: dmThreadId,
        usedFallback: true,
        raw: result.raw,
      };
    }

    // No DM support either - return null
    return null;
  }

  async reply(
    target: string | Message,
    message:
      | AdapterPostableMessage
      | AsyncIterable<string | StreamChunk | StreamEvent>
      | ChatElement
  ): Promise<SentMessage> {
    const telemetry = this.resolveTelemetry();
    if (!telemetry) {
      return await this.replyToMessage(target, message);
    }
    return await traceOperation(
      telemetry,
      "chat.thread.reply",
      { "chat.platform": this.adapter.name },
      () => this.replyToMessage(target, message)
    );
  }

  private async replyToMessage(
    target: string | Message,
    message:
      | AdapterPostableMessage
      | AsyncIterable<string | StreamChunk | StreamEvent>
      | ChatElement
  ): Promise<SentMessage> {
    if (!this.adapter.reply) {
      throw new NotImplementedError(
        "Message replies are not supported by this adapter",
        "replies"
      );
    }

    const targetMessage =
      target instanceof Message ? target : this.findKnownMessage(target);

    if (targetMessage && targetMessage.threadId !== this.id) {
      throw new Error("Cannot reply to a message from another thread");
    }

    let postable: AdapterPostableMessage;
    if (isAsyncIterable(message)) {
      let markdown = "";
      for await (const chunk of fromFullStream(message)) {
        if (typeof chunk === "string") {
          markdown += chunk;
        } else if (chunk.type === "markdown_text") {
          markdown += chunk.text;
        }
      }
      // A stream can finish without producing text (tool calls only, or just
      // task_update/plan_update chunks). Platforms reject empty message bodies,
      // so fall back to a single space like fallbackStream does.
      postable = { markdown: markdown.trim() ? markdown : " " };
    } else if (isJSX(message)) {
      const card = toCardElement(message);
      if (!card) {
        throw new Error("Invalid JSX element: must be a Card element");
      }
      postable = card;
    } else {
      postable = message as AdapterPostableMessage;
    }

    postable = await this.processCallbackUrls(postable);
    const targetId = typeof target === "string" ? target : target.id;
    const rawMessage = await this.adapter.reply(this.id, targetId, postable);
    const result = this.createSentMessage(
      rawMessage.id,
      postable,
      rawMessage.threadId,
      targetMessage,
      undefined,
      rawMessage.attachments
    );

    if (this._threadHistory) {
      await this._threadHistory.append(this.id, new Message(result));
    }

    return result;
  }

  /**
   * Resolve a message id against the messages this thread already holds in
   * memory. Deliberately does not fetch: callers that need `replyTo` populated
   * for certain should pass the `Message` itself.
   */
  private findKnownMessage(messageId: string): Message | undefined {
    if (this._currentMessage?.id === messageId) {
      return this._currentMessage;
    }
    return this._recentMessages.find((m) => m.id === messageId);
  }

  private async processCallbackUrls(
    postable: string | AdapterPostableMessage,
    options: CallbackOptions = {
      id: this.id,
      type: "thread",
    }
  ): Promise<string | AdapterPostableMessage> {
    if (typeof postable === "string") {
      return postable;
    }

    if ("type" in postable && postable.type === "card") {
      return processCardCallbackUrls(postable, this._stateAdapter, options);
    }

    if ("card" in postable && postable.card?.type === "card") {
      const processed = await processCardCallbackUrls(
        postable.card,
        this._stateAdapter,
        options
      );
      if (processed !== postable.card) {
        return { ...postable, card: processed };
      }
    }

    return postable;
  }

  async schedule(
    message: AdapterPostableMessage | ChatElement,
    options: { postAt: Date }
  ): Promise<ScheduledMessage> {
    // Convert JSX to card if needed
    let postable: AdapterPostableMessage;
    if (isJSX(message)) {
      const card = toCardElement(message);
      if (!card) {
        throw new Error("Invalid JSX element: must be a Card element");
      }
      postable = card;
    } else {
      postable = message as AdapterPostableMessage;
    }

    if (!this.adapter.scheduleMessage) {
      throw new NotImplementedError(
        "Scheduled messages are not supported by this adapter",
        "scheduling"
      );
    }

    postable = await this.processCallbackUrls(postable, {
      id: this.id,
      type: "thread",
      postAt: options.postAt,
    });
    return this.adapter.scheduleMessage(this.id, postable, options);
  }

  private async handleStream(
    rawStream: AsyncIterable<string | StreamChunk | StreamEvent>,
    callerOptions?: StreamOptions
  ): Promise<SentMessage> {
    let iterator: AsyncIterator<string | StreamChunk | StreamEvent> | undefined;
    const source = {
      [Symbol.asyncIterator]: () =>
        (iterator ??= rawStream[Symbol.asyncIterator]()),
    };
    try {
      return await this.streamToThread(source, callerOptions);
    } finally {
      closeSource(() => iterator ?? rawStream[Symbol.asyncIterator]());
    }
  }

  /**
   * Handle streaming from an AsyncIterable.
   * Normalizes the stream (supports both textStream and fullStream from AI SDK),
   * then uses the adapter's stream implementation if available, otherwise falls back to post+edit.
   */
  private async streamToThread(
    rawStream: AsyncIterable<string | StreamChunk | StreamEvent>,
    callerOptions?: StreamOptions
  ): Promise<SentMessage> {
    // Normalize: handles plain strings, AI SDK fullStream events, and StreamChunk objects
    const adapter = this.adapter;
    const { stream: normalized, getStreamMetadata } = normalizeStream(
      rawStream,
      adapter.supportsStreamMetadata
    );
    // Delivery can finish after a late stop. Only an interrupted source loses its reply.
    let sourceComplete = false;
    const textStream = takeUntilAborted(
      adapter.supportsReasoningChunks
        ? normalized
        : withoutReasoning(normalized),
      this.signal,
      () => {
        sourceComplete = true;
      }
    );
    const defaults = this._binding
      ?.resolveOwner(adapter)
      ?.getStreamingOptions();
    const placeholder =
      this._fallbackStreamingPlaceholderText !== undefined
        ? this._fallbackStreamingPlaceholderText
        : defaults?.fallbackStreamingPlaceholderText;
    // Build streaming options from current message context + caller options
    const options: StreamOptions = {
      signal: this.signal,
      ...callerOptions,
      ...(getStreamMetadata ? { getStreamMetadata } : {}),
      updateIntervalMs:
        callerOptions?.updateIntervalMs ??
        this._streamingUpdateIntervalMs ??
        defaults?.updateIntervalMs ??
        500,
      ...(placeholder !== undefined
        ? { fallbackStreamingPlaceholderText: placeholder }
        : {}),
    };
    if (this._currentMessage) {
      options.recipientUserId = this._currentMessage.author.userId;
      // recipientTeamId is only consumed by the Slack adapter; other adapters
      // ignore it. Derivation is Slack-specific because `currentMessage.raw`
      // shape varies across Slack webhook types (message events vs block_actions).
      options.recipientTeamId = this.extractSlackRecipientTeamId(
        this._currentMessage.raw
      );
    }

    let sent: SentMessage | undefined;
    if (adapter.stream) {
      let accumulated = "";
      const wrappedStream = tapText(textStream, (text) => {
        accumulated += text;
      });

      let raw: RawMessage<unknown> | null;
      try {
        raw = await adapter.stream(this.id, wrappedStream, options);
      } catch (error) {
        await this.finishTyping();
        throw error;
      }
      if (raw) {
        this._typingStarted = false;
        sent = this.createSentMessage(
          raw.id,
          withMessageFlags({ markdown: accumulated }, options),
          raw.threadId,
          undefined,
          undefined,
          raw.attachments
        );
      }
    }

    sent ??= await this.fallbackStream(textOnly(textStream), options);
    if (this._threadHistory && (sourceComplete || !this.signal.aborted)) {
      await this._threadHistory.append(this.id, new Message(sent));
    }
    return sent;
  }

  /**
   * Slack payloads carry the workspace ID in a few different shapes depending on
   * the webhook type:
   * - Message events: `team_id` or `team` as a string
   * - `block_actions` payloads: `team.id` (object), with `user.team_id` as a fallback
   */
  private extractSlackRecipientTeamId(raw: unknown): string | undefined {
    if (!raw || typeof raw !== "object") {
      return undefined;
    }

    const payload = raw as {
      team?: { id?: unknown } | string;
      team_id?: unknown;
      user?: { team_id?: unknown };
    };

    if (typeof payload.team_id === "string" && payload.team_id) {
      return payload.team_id;
    }

    if (typeof payload.team === "string" && payload.team) {
      return payload.team;
    }

    if (
      payload.team &&
      typeof payload.team === "object" &&
      typeof payload.team.id === "string" &&
      payload.team.id
    ) {
      return payload.team.id;
    }

    if (typeof payload.user?.team_id === "string" && payload.user.team_id) {
      return payload.user.team_id;
    }

    return undefined;
  }

  async startTyping(status?: string): Promise<void> {
    const options: TypingOptions = {};
    if (this._currentMessage?.author.userId) {
      options.initiatorUserId = this._currentMessage.author.userId;
    }
    if (this._currentMessage?.id) {
      options.messageId = this._currentMessage.id;
    }
    if (options.initiatorUserId || options.messageId) {
      await this.adapter.startTyping(this.id, status, options);
    } else {
      await this.adapter.startTyping(this.id, status);
    }
    this._typingStarted = true;
  }

  private async finishTyping(
    status: StreamOptions["sessionStatus"] = "active"
  ): Promise<void> {
    if (!this._typingStarted) {
      return;
    }
    this._typingStarted = false;
    await this.adapter.endTyping?.(this.id, status);
  }

  async markAsRead(message?: string | Message): Promise<void> {
    if (!this.adapter.markAsRead) {
      throw new NotImplementedError(
        "Read receipts are not supported by this adapter",
        "read-receipts"
      );
    }

    const target = message ?? this._currentMessage;
    if (!target) {
      throw new ChatError(
        "A message is required outside a message handler",
        "MESSAGE_REQUIRED"
      );
    }

    if (typeof target !== "string" && target.threadId !== this.id) {
      throw new ChatError(
        "Cannot mark a message from another thread as read",
        "THREAD_MISMATCH"
      );
    }

    await this.adapter.markAsRead(
      this.id,
      typeof target === "string" ? target : target.id,
      typeof target === "string" ? undefined : target
    );
  }

  /**
   * Fallback streaming implementation using post + edit.
   * Used when adapter doesn't support native streaming.
   * Uses recursive setTimeout to send updates every intervalMs (default 500ms).
   * Schedules next update only after current edit completes to avoid overwhelming slow services.
   */
  private async fallbackStream(
    textStream: AsyncIterable<string>,
    options?: StreamOptions
  ): Promise<SentMessage> {
    try {
      return await this.runFallbackStream(textStream, options);
    } finally {
      await this.finishTyping(options?.sessionStatus);
    }
  }

  private async runFallbackStream(
    textStream: AsyncIterable<string>,
    options?: StreamOptions
  ): Promise<SentMessage> {
    const intervalMs = options?.updateIntervalMs ?? 500;
    const placeholderText =
      options?.fallbackStreamingPlaceholderText === undefined
        ? "..."
        : options.fallbackStreamingPlaceholderText;
    const pending = options?.getStreamMetadata
      ? { streamMetadata: "pending" as const }
      : {};
    let msg: RawMessage<unknown> | null =
      placeholderText === null
        ? null
        : await this.adapter.postMessage(
            this.id,
            options?.getStreamMetadata
              ? { raw: placeholderText, ...pending }
              : placeholderText
          );
    let threadIdForEdits = this.id;
    const renderer = new StreamingMarkdownRenderer();
    let lastEditContent = "";
    let stopped = false;
    let pendingEdit: Promise<void> | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    if (msg) {
      threadIdForEdits = msg.threadId || this.id;
      lastEditContent = placeholderText ?? "";
    }

    const edit = async (
      current: RawMessage<unknown>,
      message: AdapterPostableMessage
    ): Promise<void> => {
      const edited = await this.adapter.editMessage(
        threadIdForEdits,
        current.id,
        message
      );
      msg = { ...current, attachments: edited?.attachments };
    };

    const scheduleNextEdit = (): void => {
      timerId = setTimeout(() => {
        pendingEdit = doEditAndReschedule();
      }, intervalMs);
    };

    const doEditAndReschedule = async (): Promise<void> => {
      if (stopped || !msg) {
        return;
      }

      const content = renderer.render();
      if (content.trim() && content !== lastEditContent) {
        try {
          await edit(
            msg,
            withAiGenerated({ markdown: content, ...pending }, options)
          );
          lastEditContent = content;
        } catch (error) {
          this._logger?.warn("fallbackStream edit failed", error);
        }
      }

      // Schedule next check after intervalMs (only after edit completes)
      if (!stopped) {
        scheduleNextEdit();
      }
    };

    if (msg) {
      scheduleNextEdit();
    }

    try {
      for await (const chunk of textStream) {
        renderer.push(chunk);
        if (!msg) {
          const content = renderer.render();
          if (content.trim()) {
            msg = await this.adapter.postMessage(
              this.id,
              withAiGenerated({ markdown: content, ...pending }, options)
            );
            threadIdForEdits = msg.threadId || this.id;
            lastEditContent = content;
            scheduleNextEdit();
          }
        }
      }
    } finally {
      stopped = true;
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
    }

    // Wait for any pending edit to complete
    if (pendingEdit) {
      await pendingEdit;
    }

    const accumulated = renderer.getText();
    const finalContent = renderer.finish();

    // Intermediate writes carry neither feedback buttons nor final stream metadata.
    const metadata = options?.signal?.aborted
      ? undefined
      : options?.getStreamMetadata?.();
    const needsFinalEdit =
      msg !== null && Boolean(options?.feedbackButtons || metadata);
    const finalMessage = withMessageFlags(
      {
        markdown: accumulated.trim() ? accumulated : " ",
        ...(metadata
          ? {
              streamMetadata: {
                usage: metadata,
                unchanged: msg !== null && finalContent === lastEditContent,
              },
            }
          : pending),
      },
      options
    );

    if (!msg) {
      msg = await this.adapter.postMessage(this.id, finalMessage);
      threadIdForEdits = msg.threadId || this.id;
      lastEditContent = accumulated;
    }

    if (finalContent.trim() && finalContent !== lastEditContent) {
      await edit(msg, finalMessage);
    } else if (finalContent.trim() && needsFinalEdit) {
      // The full text is already delivered, so a failed flag-only edit must not fail the post
      try {
        await edit(msg, finalMessage);
      } catch (error) {
        this._logger?.warn("fallbackStream final metadata edit failed", error);
      }
    }

    return this.createSentMessage(
      msg.id,
      withMessageFlags({ markdown: accumulated }, options),
      threadIdForEdits,
      undefined,
      undefined,
      msg.attachments
    );
  }

  async refresh(): Promise<void> {
    const result = await this.adapter.fetchMessages(this.id, { limit: 50 });
    if (result.messages.length > 0) {
      this._recentMessages = result.messages;
    } else if (this._threadHistory) {
      // Fall back to cached history for adapters without native message APIs
      this._recentMessages = await this._threadHistory.getMessages(this.id, 50);
    } else {
      this._recentMessages = [];
    }
  }

  mentionUser(userId: string): string {
    return `<@${userId}>`;
  }

  /**
   * Serialize the thread to a plain JSON object.
   * Use this to pass thread data to external systems like workflow engines.
   *
   * @example
   * ```typescript
   * // Pass to a workflow
   * await workflow.start("my-workflow", {
   *   thread: thread.toJSON(),
   *   message: serializeMessage(message),
   * });
   * ```
   */
  toJSON(): SerializedThread {
    return {
      _type: "chat:Thread",
      id: this.id,
      channelId: this.channelId,
      channelVisibility: this.channelVisibility,
      currentMessage: this._currentMessage?.toJSON(),
      isDM: this.isDM,
      adapterName: this._adapterName ?? this.adapter.name,
    };
  }

  /**
   * Reconstruct a Thread from serialized JSON data.
   *
   * Reconstructs a ThreadImpl from serialized data.
   * Uses lazy resolution from Chat.getSingleton() for adapter and state.
   *
   * @param json - Serialized thread data
   * @requires Call `chat.registerSingleton()` before deserializing threads
   *
   * @example
   * ```typescript
   * const thread = ThreadImpl.fromJSON(serializedThread);
   * ```
   */
  static fromJSON<TState = Record<string, unknown>>(
    json: SerializedThread,
    adapter?: Adapter,
    chat?: ChatSingleton
  ): ThreadImpl<TState> {
    const thread = new ThreadImpl<TState>({
      id: json.id,
      adapterName: json.adapterName,
      chat,
      channelId: json.channelId,
      channelVisibility: json.channelVisibility,
      currentMessage: json.currentMessage
        ? Message.fromJSON(json.currentMessage)
        : undefined,
      isDM: json.isDM,
    });
    if (adapter) {
      thread._adapter = adapter;
    }
    const owned = adapter ?? chat?.getAdapter(json.adapterName);
    if (chat && owned && thread._currentMessage) {
      setMessageAdapter(thread._currentMessage, owned);
    }
    return thread;
  }

  /**
   * Serialize a ThreadImpl instance for @workflow/serde.
   * This static method is automatically called by workflow serialization.
   */
  static [WORKFLOW_SERIALIZE](instance: ThreadImpl): SerializedThread {
    return instance.toJSON();
  }

  /**
   * Deserialize a ThreadImpl from @workflow/serde.
   * Uses lazy adapter resolution from Chat.getSingleton().
   * Requires chat.registerSingleton() to have been called.
   */
  static [WORKFLOW_DESERIALIZE](data: SerializedThread): ThreadImpl {
    return ThreadImpl.fromJSON(data);
  }

  private createSentMessage(
    messageId: string,
    postable: AdapterPostableMessage,
    threadIdOverride?: string,
    replyTo?: Message,
    previousMetadata?: MessageMetadata,
    stored?: Attachment[]
  ): SentMessage {
    const adapter = this.adapter;
    // Use the threadId returned by postMessage if available (may differ after thread creation)
    const threadId = threadIdOverride || this.id;
    const self = this;

    // Extract text and AST from the PostableMessage
    const { plainText, formatted, ...content } =
      extractMessageContent(postable);
    const attachments = stored?.length ? stored : content.attachments;

    const sentMessage: SentMessage = {
      id: messageId,
      threadId,
      text: plainText,
      formatted,
      raw: null, // Will be populated if needed
      links: [],
      author: {
        userId: "self",
        userName: adapter.userName,
        fullName: adapter.userName,
        isBot: true,
        isMe: true,
      },
      metadata: sentMessageMetadata(previousMetadata),
      attachments,
      replyTo,

      toMarkdown: Message.prototype.toMarkdown,

      toJSON() {
        return new Message(this).toJSON();
      },

      async edit(
        newContent: string | PostableMessage | ChatElement
      ): Promise<SentMessage> {
        let postable: string | AdapterPostableMessage = newContent as
          | string
          | AdapterPostableMessage;
        if (isJSX(newContent)) {
          const card = toCardElement(newContent);
          if (!card) {
            throw new Error("Invalid JSX element: must be a Card element");
          }
          postable = card;
        }
        postable = await self.processCallbackUrls(postable);
        const edited = await adapter.editMessage(threadId, messageId, postable);
        return self.createSentMessage(
          messageId,
          postable,
          threadId,
          replyTo,
          sentMessage.metadata,
          edited?.attachments
        );
      },

      async delete(): Promise<void> {
        await adapter.deleteMessage(threadId, messageId);
      },

      async addReaction(emoji: string): Promise<void> {
        await adapter.addReaction(threadId, messageId, emoji);
      },

      async removeReaction(emoji: string): Promise<void> {
        await adapter.removeReaction(threadId, messageId, emoji);
      },
    };

    return sentMessage;
  }

  createSentMessageFromMessage(message: Message): SentMessage {
    const adapter = this.adapter;
    const threadId = this.id;
    const messageId = message.id;
    const self = this;

    return {
      id: message.id,
      threadId: message.threadId,
      text: message.text,
      formatted: message.formatted,
      raw: message.raw,
      author: message.author,
      metadata: message.metadata,
      attachments: message.attachments,
      replyTo: message.replyTo,
      links: message.links,
      isMention: message.isMention,

      toMarkdown: Message.prototype.toMarkdown,

      toJSON() {
        return message.toJSON();
      },

      async edit(
        newContent: string | PostableMessage | ChatElement
      ): Promise<SentMessage> {
        let postable: string | AdapterPostableMessage = newContent as
          | string
          | AdapterPostableMessage;
        if (isJSX(newContent)) {
          const card = toCardElement(newContent);
          if (!card) {
            throw new Error("Invalid JSX element: must be a Card element");
          }
          postable = card;
        }
        postable = await self.processCallbackUrls(postable);
        const edited = await adapter.editMessage(threadId, messageId, postable);
        return self.createSentMessage(
          messageId,
          postable,
          threadId,
          message.replyTo,
          message.metadata,
          edited?.attachments
        );
      },

      async delete(): Promise<void> {
        await adapter.deleteMessage(threadId, messageId);
      },

      async addReaction(emoji: string): Promise<void> {
        await adapter.addReaction(threadId, messageId, emoji);
      },

      async removeReaction(emoji: string): Promise<void> {
        await adapter.removeReaction(threadId, messageId, emoji);
      },
    };
  }
}

/**
 * Extract plain text, AST, and attachments from a message.
 */
function extractMessageContent(message: AdapterPostableMessage): {
  plainText: string;
  formatted: Root;
  attachments: Attachment[];
} {
  if (typeof message === "string") {
    // Raw string - create simple AST
    return {
      plainText: message,
      formatted: root([paragraph([textNode(message)])]),
      attachments: [],
    };
  }

  if ("raw" in message) {
    // Raw text - create simple AST
    return {
      plainText: message.raw,
      formatted: root([paragraph([textNode(message.raw)])]),
      attachments: message.attachments || [],
    };
  }

  if ("markdown" in message) {
    // Markdown - parse to AST
    const ast = parseMarkdown(message.markdown);
    return {
      plainText: toPlainText(ast),
      formatted: ast,
      attachments: message.attachments || [],
    };
  }

  if ("ast" in message) {
    // AST provided directly
    return {
      plainText: toPlainText(message.ast),
      formatted: message.ast,
      attachments: message.attachments || [],
    };
  }

  if ("card" in message) {
    // PostableCard - generate fallback text from card
    const fallbackText =
      message.fallbackText || cardToFallbackText(message.card);
    return {
      plainText: fallbackText,
      formatted: root([paragraph([textNode(fallbackText)])]),
      attachments: [],
    };
  }

  if ("type" in message && message.type === "card") {
    // Direct CardElement
    const fallbackText = cardToFallbackText(message);
    return {
      plainText: fallbackText,
      formatted: root([paragraph([textNode(fallbackText)])]),
      attachments: [],
    };
  }

  // Should never reach here with proper typing
  throw new Error("Invalid PostableMessage format");
}
