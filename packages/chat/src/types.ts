/**
 * Core types for chat-sdk
 */

import type { Root } from "mdast";
import type { CardElement } from "./cards";
import type { SerializedChannel } from "./channel";
import type { ChatElement } from "./jsx-runtime";
import type { Logger, LogLevel } from "./logger";
import type { Message } from "./message";
import type { ModalElement, SelectOptionElement } from "./modals";
import type { PostableObject } from "./postable-object";
import type { ChatTelemetry } from "./telemetry";
import type { SerializedThread } from "./thread";

// =============================================================================
// Channel Visibility
// =============================================================================

/**
 * Represents the visibility scope of a channel.
 *
 * - `private`: Channel is only visible to invited members (e.g., private Slack channels)
 * - `workspace`: Channel is visible to all workspace members (e.g., public Slack channels)
 * - `external`: Channel is shared with external organizations (e.g., Slack Connect)
 * - `unknown`: Visibility cannot be determined
 */
export type ChannelVisibility =
  | "private"
  | "workspace"
  | "external"
  | "unknown";

// =============================================================================
// Re-exports from extracted modules
// =============================================================================

export {
  ChatError,
  LockError,
  NotImplementedError,
  RateLimitError,
} from "./errors";
export type { Logger, LogLevel } from "./logger";
export { ConsoleLogger } from "./logger";

// =============================================================================
// Configuration
// =============================================================================

/**
 * Chat configuration with type-safe adapter inference.
 * @template TAdapters - Record of adapter name to adapter instance
 */
export interface ChatConfig<
  TAdapters extends Record<string, Adapter> = Record<string, Adapter>,
> {
  /** Map of adapter name to adapter instance */
  adapters: TAdapters;
  /**
   * How to handle messages that arrive while a handler is already
   * processing on the same thread.
   *
   * - `'drop'` (default): discard the message (throw `LockError`)
   * - `'queue'`: process the first message immediately, then drain the queue
   * - `'debounce'`: wait `debounceMs` before each queue drain
   * - `'burst'`: wait `debounceMs` only before the first drain per lock
   * - `'concurrent'`: no locking; all messages processed in parallel
   * - `ConcurrencyConfig`: fine-grained control over strategy and parameters
   *
   * Each drain routes the latest message with earlier messages from the
   * same thread in `context.skipped`. Queue limits and expiration apply.
   *
   * Adapters that set `supportsQueuedMessages` to `false` (such as Web)
   * use `concurrent` instead of `queue`, `debounce`, or `burst`.
   */
  concurrency?: ConcurrencyStrategy | ConcurrencyConfig;
  /**
   * TTL for message deduplication entries in milliseconds.
   * Defaults to 600000 (10 minutes). Increase this if your platform retries
   * deliveries after the default TTL expires.
   */
  dedupeTtlMs?: number;
  /**
   * Placeholder text for fallback streaming (post + edit) adapters.
   * Defaults to `"..."`.
   *
   * Set to `null` to avoid posting an initial placeholder message and instead
   * wait until some real text has been streamed before creating the message.
   */
  fallbackStreamingPlaceholderText?: string | null;
  /**
   * Unified history configuration. Supersedes the individual
   * `transcripts`, `identity`, `threadHistory`, and `messageHistory` fields.
   *
   * - `history.user` — cross-platform per-user message persistence (replaces `transcripts` + `identity`)
   * - `history.thread` — per-thread message backfill (replaces `threadHistory` / `messageHistory`)
   */
  history?: HistoryConfig;
  /**
   * @deprecated Prefer {@link UserHistoryConfig.identity} on `history.user`.
   * Still read when user history is enabled — the resolver may be provided
   * here or via `history.user.identity` (preferred); one of the two is required.
   *
   * Resolves a stable cross-platform user key from inbound messages.
   * Called once per inbound message during dispatch; the result is attached
   * to the Message instance as `message.userKey` for handlers to use.
   */
  identity?: IdentityResolver;
  /**
   * Lock scope determines which messages contend for the same lock.
   *
   * - `'thread'`: lock per threadId (default for most adapters)
   * - `'channel'`: lock per channelId (default for WhatsApp, Telegram)
   * - function: resolve scope dynamically per message (async supported)
   *
   * When not set, falls back to the adapter's `lockScope` property,
   * then to `'thread'`.
   */
  lockScope?:
    | LockScope
    | ((context: LockScopeContext) => LockScope | Promise<LockScope>);
  /**
   * Logger instance or log level.
   * Pass "silent" to disable all logging.
   */
  logger?: Logger | LogLevel;
  /**
   * @deprecated Renamed to {@link ChatConfig.threadHistory}. Both fields are
   * read for backwards compatibility; `threadHistory` takes precedence when
   * both are set.
   *
   * Prefer {@link ChatConfig.history}.thread for new code.
   */
  messageHistory?: {
    maxMessages?: number;
    ttlMs?: number;
  };
  /**
   * @deprecated Use `concurrency` instead.
   *
   * Behavior when a thread lock cannot be acquired (another handler is processing).
   * - `'drop'` (default) — throw `LockError`, preserving current behavior
   * - `'force'` — force-release the existing lock and re-acquire
   * - callback — custom logic receiving `(threadId, message)`, return `'force'` or `'drop'`
   *
   * When `'force'` is used, the previous handler continues executing — only the lock
   * is released, not the handler itself. This means two handlers may run concurrently
   * on the same thread. The old handler's `releaseLock()` call becomes a no-op since
   * the token no longer matches.
   */
  onLockConflict?:
    | "force"
    | "drop"
    | ((
        threadId: string,
        message: Message
      ) => "force" | "drop" | Promise<"force" | "drop">);
  /** State adapter for subscriptions and locking */
  state: StateAdapter;
  /**
   * Update interval for fallback streaming (post + edit) in milliseconds.
   * Defaults to 500ms. Lower values provide smoother updates but may hit rate limits.
   */
  streamingUpdateIntervalMs?: number;
  /** Optional per-bot traces and metrics. Pass `new OpenTelemetry()` from `chat/otel` to use the app's providers. */
  telemetry?: ChatTelemetry | undefined;
  /**
   * @deprecated Use {@link ChatConfig.history}.thread instead.
   *
   * Configuration for persistent per-thread message history backfill.
   *
   * Only used by adapters that set `persistThreadHistory: true` (e.g.
   * Telegram, WhatsApp). Distinct from `transcripts` (the cross-platform
   * per-user Transcripts API).
   */
  threadHistory?: {
    /** Maximum messages to store per thread (default: 100) */
    maxMessages?: number;
    /** TTL for cached history in milliseconds (default: 7 days) */
    ttlMs?: number;
  };
  /**
   * @deprecated Use {@link ChatConfig.history}.user instead.
   *
   * Cross-platform per-user message persistence.
   *
   * When set (or when `history.user` is configured), `chat.history.user` and the
   * deprecated `chat.transcripts` alias are available for append/list/count/delete
   * keyed by a resolved cross-platform user key.
   *
   * Requires an identity resolver (`history.user.identity` or deprecated top-level
   * `identity`); the constructor throws otherwise.
   */
  transcripts?: TranscriptsConfig;
  /** Default bot username across all adapters */
  userName: string;
}

/**
 * Options for webhook handling.
 */
export interface WebhookOptions {
  deduplicate?: boolean;
  /**
   * Override the default modal-opening behavior to handle it inline
   * within the current webhook response cycle.
   * When provided, called instead of adapter.openModal().
   * Used by Teams to return modal content in the HTTP invoke response.
   *
   * The returned `viewId` is platform-specific (e.g. Slack's view ID).
   * Adapters that don't produce a view ID may return void.
   */
  onOpenModal?: (
    modal: ModalElement,
    contextId: string
  ) => Promise<{ viewId: string } | undefined>;
  /**
   * Opt in to exposing message, action, and slash command handler errors
   * through `waitUntil`.
   * This only changes handler-error observability through `waitUntil`; errors
   * are still logged and direct method behavior is unchanged.
   * Defaults to `false`, preserving the current fulfilled-task behavior.
   */
  propagateHandlerErrors?: boolean;
  /**
   * Function to run message handling in the background.
   * Use this to ensure fast webhook responses while processing continues.
   *
   * @example
   * // Next.js App Router
   * import { after } from "next/server";
   * chat.webhooks.slack(request, { waitUntil: (p) => after(() => p) });
   *
   * @example
   * // Vercel Functions
   * import { waitUntil } from "@vercel/functions";
   * chat.webhooks.slack(request, { waitUntil });
   */
  waitUntil?: (task: Promise<unknown>) => void;
}

/** Options for adapters that process a reaction event. */
export interface ReactionOptions extends WebhookOptions {
  /**
   * Called right before handlers run. Return `false` to skip them, such as for
   * a duplicate delivery. If it throws, no handler runs and the task rejects.
   */
  claim?: () => Promise<boolean>;
}

// =============================================================================
// Adapter Interface
// =============================================================================

/**
 * Adapter interface with generics for platform-specific types.
 * @template TThreadId - Platform-specific thread ID data type
 * @template TRawMessage - Platform-specific raw message type
 */
export interface Adapter<TThreadId = unknown, TRawMessage = unknown> {
  /** Add a reaction to a message */
  addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void>;
  /**
   * Bot user ID for platforms that use IDs in mentions (e.g., Slack's <@U123>).
   * `| undefined` keeps a getter that returns `string | undefined` assignable
   * under `exactOptionalPropertyTypes`.
   */
  readonly botUserId?: string | undefined;

  /**
   * Derive channel ID from a thread ID.
   * Default fallback: first two colon-separated parts (e.g., "slack:C123").
   * Adapters with different structures should override this.
   */
  channelIdFromThreadId(threadId: string): string;

  /** Decode thread ID string back to platform-specific data */
  decodeThreadId(threadId: string): TThreadId;

  /** Delete a message */
  deleteMessage(threadId: string, messageId: string): Promise<void>;

  /** Cleanup hook called when Chat instance is shutdown */
  disconnect?(): Promise<void>;

  /** Edit an existing message */
  editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TRawMessage>>;

  /**
   * Edit a previously posted object (Plan, Poll, etc.).
   * If not implemented, object updates will throw PlanNotSupportedError.
   *
   * @param threadId - The thread containing the message
   * @param messageId - The message ID to edit
   * @param kind - The object kind (e.g., "plan")
   * @param data - The object data (type depends on kind)
   */
  editObject?(
    threadId: string,
    messageId: string,
    kind: string,
    data: unknown
  ): Promise<RawMessage<TRawMessage>>;

  /** Encode platform-specific data into a thread ID string */
  encodeThreadId(platformData: TThreadId): string;

  /**
   * Clear a typing/processing indicator after a reply finishes.
   *
   * Optional because most platforms clear typing indicators automatically.
   * Agent-session platforms can implement this to transition the session back
   * to an active state.
   */
  endTyping?(threadId: string, status?: AgentSessionStatus): Promise<void>;

  /**
   * Fetch channel info/metadata.
   */
  fetchChannelInfo?(channelId: string): Promise<ChannelInfo>;

  /**
   * Fetch channel-level messages (top-level, not thread replies).
   * For example, Slack's conversations.history vs conversations.replies.
   */
  fetchChannelMessages?(
    channelId: string,
    options?: FetchOptions
  ): Promise<FetchResult<TRawMessage>>;

  /**
   * Fetch a single message by ID.
   * Optional - adapters that don't implement this will return null.
   *
   * @param threadId - The thread ID containing the message
   * @param messageId - The platform-specific message ID
   * @returns The message, or null if not found/not supported
   */
  fetchMessage?(
    threadId: string,
    messageId: string
  ): Promise<Message<TRawMessage> | null>;

  /**
   * Fetch messages from a thread.
   *
   * **Direction behavior:**
   * - `backward` (default): Fetches the most recent messages. Use this for loading
   *   a chat view. The `nextCursor` points to older messages.
   * - `forward`: Fetches the oldest messages first. Use this for iterating through
   *   message history. The `nextCursor` points to newer messages.
   *
   * **Message ordering:**
   * Messages within each page are always returned in chronological order (oldest first),
   * regardless of direction. This is the natural reading order for chat messages.
   *
   * @example
   * ```typescript
   * // Load most recent 50 messages for display
   * const recent = await adapter.fetchMessages(threadId, { limit: 50 });
   * // recent.messages: [older, ..., newest] in chronological order
   *
   * // Paginate backward to load older messages
   * const older = await adapter.fetchMessages(threadId, {
   *   limit: 50,
   *   cursor: recent.nextCursor,
   * });
   *
   * // Iterate through all history from the beginning
   * const history = await adapter.fetchMessages(threadId, {
   *   limit: 100,
   *   direction: 'forward',
   * });
   * ```
   */
  fetchMessages(
    threadId: string,
    options?: FetchOptions
  ): Promise<FetchResult<TRawMessage>>;

  fetchSubject?(raw: TRawMessage): Promise<MessageSubject | null>;

  /** Fetch thread metadata */
  fetchThread(threadId: string): Promise<ThreadInfo>;

  /**
   * Get the visibility scope of a channel containing the thread.
   *
   * This distinguishes between private channels, workspace-visible channels,
   * and externally shared channels (e.g., Slack Connect).
   *
   * @param threadId - The thread ID to check
   * @returns The channel visibility scope
   */
  getChannelVisibility?(threadId: string): ChannelVisibility;
  getConcurrencyScope?(): string | undefined;

  /** Optional cancellation signal for this specific incoming message, not the whole thread. */
  getMessageSignal?(message: Message): AbortSignal | undefined;

  /**
   * Look up user information by user ID.
   * Optional — not all platforms support this.
   *
   * @param userId - Platform-specific user ID
   * @returns User info, or null if user not found
   */
  getUser?(userId: string): Promise<UserInfo | null>;

  /** Handle incoming webhook request */
  handleWebhook(request: Request, options?: WebhookOptions): Promise<Response>;

  /**
   * Set when a single thread can contain messages for different audiences,
   * such as private and group email. Decision filters then use only the
   * current message unless the application supplies its own history.
   */
  readonly hasMixedThreadHistory?: boolean;

  /** Called when Chat instance is created (internal use) */
  initialize(chat: ChatInstance): Promise<void>;

  /**
   * Check if a thread is a direct message conversation.
   *
   * @param threadId - The thread ID to check
   * @returns True if the thread is a DM, false otherwise
   */
  isDM?(threadId: string): boolean;

  /**
   * List threads in a channel.
   */
  listThreads?(
    channelId: string,
    options?: ListThreadsOptions
  ): Promise<ListThreadsResult<TRawMessage>>;

  /**
   * Default lock scope for this adapter.
   * - `'thread'` (default): lock per threadId
   * - `'channel'`: lock per channelId (for channel-based platforms like WhatsApp, Telegram)
   *
   * Can be overridden by `ChatConfig.lockScope`.
   */
  readonly lockScope?: LockScope;

  /**
   * Send a read receipt for an inbound message.
   *
   * Optional: `Thread.markAsRead()` throws `NotImplementedError` when an
   * adapter leaves this out. The full message is passed alongside its ID when
   * the caller has one, so adapters can read platform data off `message.raw`
   * instead of resolving the ID themselves.
   *
   * @param threadId - Thread containing the message
   * @param messageId - ID of the message to acknowledge
   * @param message - The message itself, when the caller has it
   */
  markAsRead?(
    threadId: string,
    messageId: string,
    message?: Message<TRawMessage>
  ): Promise<void>;

  /** Unique name for this adapter (e.g., "slack", "teams") */
  readonly name: string;

  /**
   * Optional hook called when a thread is subscribed to.
   * Adapters can use this to set up platform-specific subscriptions
   * (e.g., Google Chat Workspace Events).
   */
  onThreadSubscribe?(threadId: string): Promise<void>;

  /**
   * Open a direct message conversation with a user.
   *
   * @param userId - The platform-specific user ID
   * @returns The thread ID for the DM conversation
   *
   * @example
   * ```typescript
   * const dmThreadId = await adapter.openDM("U123456");
   * await adapter.postMessage(dmThreadId, "Hello!");
   * ```
   */
  openDM?(userId: string): Promise<string>;

  /**
   * Open a modal/dialog form.
   *
   * @param triggerId - Platform-specific trigger ID from the action event
   * @param modal - The modal element to display
   * @param contextId - Optional context ID for server-side stored thread/message context
   * @returns The view/dialog ID
   */
  openModal?(
    triggerId: string,
    modal: ModalElement,
    contextId?: string
  ): Promise<{ viewId: string }>;

  /** Parse platform message format to normalized format */
  parseMessage(raw: TRawMessage): Message<TRawMessage>;
  /**
   * @deprecated Renamed to {@link Adapter.persistThreadHistory}. Both flags
   * are read for backwards compatibility; either being `true` enables
   * persistence.
   */
  readonly persistMessageHistory?: boolean;

  /**
   * When true, the SDK persists per-thread message history in the state
   * adapter for this platform. Use for platforms that lack server-side
   * message history APIs (e.g. WhatsApp, Telegram).
   */
  readonly persistThreadHistory?: boolean;

  /**
   * Post a message to channel top-level (not in a thread).
   */
  postChannelMessage?(
    channelId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TRawMessage>>;

  /**
   * Post a message visible only to a specific user, natively or via an explicit fallback.
   *
   * This is optional - if not implemented, Thread.postEphemeral will
   * fall back to openDM + postMessage when fallbackToDM is true.
   *
   * @param threadId - The thread to post in
   * @param userId - The user who should see the message
   * @param message - The message content
   * @returns EphemeralMessage with usedFallback indicating private delivery, or null if unsupported
   */
  postEphemeral?(
    threadId: string,
    userId: string,
    message: AdapterPostableMessage,
    options?: PostEphemeralOptions
  ): Promise<EphemeralMessage<TRawMessage> | null>;

  /** Post a message to a thread */
  postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TRawMessage>>;

  /**
   * Post a special object (Plan, Poll, etc.) as a single message.
   * If not implemented, posting such objects will throw PlanNotSupportedError.
   *
   * @param threadId - The thread to post to
   * @param kind - The object kind (e.g., "plan")
   * @param data - The object data (type depends on kind)
   */
  postObject?(
    threadId: string,
    kind: string,
    data: unknown
  ): Promise<RawMessage<TRawMessage>>;

  /**
   * Reconstruct fetchData on an attachment after deserialization.
   * Called during message rehydration for queue/debounce strategies.
   * Uses fetchMetadata and adapter auth context to rebuild the download closure.
   */
  rehydrateAttachment?(
    attachment: Attachment,
    context?: { raw: TRawMessage; index: number }
  ): Attachment;

  /** Remove a reaction from a message */
  removeReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void>;

  /** Render formatted content to platform-specific string */
  renderFormatted(content: FormattedContent): string;

  reply?(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TRawMessage>>;

  /**
   * Wrap message handlers in adapter-specific context for this dispatched turn.
   * Runs inside the cancellation scope, including for messages drained from a queue.
   */
  runMessageTurn?(
    thread: Thread<unknown>,
    message: Message,
    hasMention: boolean,
    dispatch: () => Promise<boolean>
  ): Promise<boolean>;

  /**
   * Schedule a message for future delivery.
   *
   * Optional — only supported by adapters with native scheduling APIs (e.g., Slack).
   * Thread.schedule() will throw NotImplementedError if this method is absent.
   *
   * @param threadId - The thread to post in
   * @param message - The message content
   * @param options - Scheduling options including the target delivery time
   * @returns A ScheduledMessage with cancel() capability
   */
  scheduleMessage?(
    threadId: string,
    message: AdapterPostableMessage,
    options: { postAt: Date }
  ): Promise<ScheduledMessage<TRawMessage>>;

  /** Show typing indicator */
  startTyping(
    threadId: string,
    status?: string,
    options?: TypingOptions
  ): Promise<void>;

  /**
   * Stream a message using platform-native streaming APIs.
   *
   * The adapter consumes the async iterable and handles the entire streaming lifecycle.
   * Available on platforms with native streaming or preview APIs.
   * Adapters may return `null` before consuming any chunks to delegate back to
   * Chat SDK's built-in post+edit fallback for the current thread.
   *
   * The stream can yield plain strings (text chunks) or {@link StreamChunk} objects
   * for rich content like task progress cards. Adapters that don't support structured
   * chunks will extract text from `markdown_text` chunks and ignore other types.
   *
   * @param threadId - The thread to stream to
   * @param textStream - Async iterable of text chunks or structured StreamChunk objects
   * @param options - Platform-specific streaming options
   * @returns The raw message after streaming completes, or `null` to use core fallback
   */
  stream?(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<RawMessage<TRawMessage> | null>;
  /**
   * Set to `false` if replies must go through the original request. Chat
   * then uses `concurrent` instead of letting another request drain the
   * queue for `queue`, `debounce`, or `burst`. Defaults to `true`.
   */
  readonly supportsQueuedMessages?: boolean;
  /**
   * Whether `stream()` handles `reasoning` chunks. Unless this is `true`,
   * `thread.post()` removes them from the stream before the adapter sees it.
   */
  readonly supportsReasoningChunks?: boolean;
  /** Collect usage for this adapter and distinguish partial from final fallback writes. */
  readonly supportsStreamMetadata?: boolean;
  /** Whether active turns should be published for cross-process cancellation. */
  readonly supportsTurnCancellation?: boolean;
  /** Bot username (can override global userName) */
  readonly userName: string;
}

/**
 * A structured streaming chunk for platform-native rich content.
 *
 * On Slack, these map directly to streaming chunk types:
 * - `markdown_text`: Streamed text content
 * - `task_update`: Tool/step progress cards (pending → in_progress → complete → error)
 * - `plan_update`: Plan title updates
 * - `blocks`: Block Kit blocks shown between the surrounding text (Slack only)
 *
 * `reasoning` chunks carry the model's reasoning. `thread.post()` passes them
 * only to adapters that set `supportsReasoningChunks` (the Web adapter, which
 * streams them as reasoning parts), so reasoning is never posted to a chat
 * platform.
 *
 * Adapters that don't support structured chunks will extract `text` from
 * `markdown_text` chunks and ignore other types gracefully.
 */
export type StreamChunk =
  | MarkdownTextChunk
  | TaskUpdateChunk
  | PlanUpdateChunk
  | BlocksChunk
  | ReasoningChunk;

export interface MarkdownTextChunk {
  text: string;
  type: "markdown_text";
}

export interface TaskUpdateChunk {
  details?: string;
  id: string;
  output?: string;
  status: "pending" | "in_progress" | "complete" | "error";
  title: string;
  type: "task_update";
}

export interface PlanUpdateChunk {
  title: string;
  type: "plan_update";
}

/**
 * Platform-native blocks to show at this point in the stream. Slack renders
 * them as Block Kit. Other adapters ignore the chunk, so stream anything the
 * reader needs as text too.
 */
export interface BlocksChunk {
  /** Slack Block Kit blocks. */
  blocks: unknown[];
  type: "blocks";
}

/**
 * A delta of the model's reasoning text. Consecutive `reasoning` chunks form
 * one reasoning block, and text ends it.
 */
export interface ReasoningChunk {
  text: string;
  type: "reasoning";
}

/** Usage for one streamed reply. Totals are omitted when a call doesn't report them. */
export interface StreamMetadata {
  /** Provider-reported cost in USD. */
  cost?: number;
  /** Elapsed time since Chat SDK started consuming the stream. */
  durationMs?: number;
  inputTokens?: number;
  /** Distinct model IDs in order of use, separated by ` + `. */
  model?: string;
  outputTokens?: number;
}

/**
 * Options for streaming messages.
 * Platform-specific options are passed through to the adapter.
 */
export interface StreamOptions {
  /** Mark the streamed message as AI-generated. Adapters with a native AI label (currently Teams) show it. */
  aiGenerated?: boolean;
  /** Placeholder text when explicitly configured for fallback streaming. */
  fallbackStreamingPlaceholderText?: string | null;
  /** Show native thumbs up/down feedback buttons on the streamed message. Adapters that support them per message (currently Teams) show them. With post+edit streaming, the buttons appear once the stream finishes. */
  feedbackButtons?: boolean;
  /** Read after consuming the stream. Available to adapters with `supportsStreamMetadata`. */
  getStreamMetadata?: () => StreamMetadata;
  /** Slack: The team/workspace ID */
  recipientTeamId?: string;
  /** Slack: The user ID to stream to (for AI assistant context) */
  recipientUserId?: string;
  /** Slack: Agent session state after the stream stops. Defaults to "active". */
  sessionStatus?: AgentSessionStatus;
  /** Stop consuming the stream when this signal is aborted. */
  signal?: AbortSignal;
  /** Block Kit elements to attach when stopping the stream (Slack only, via chat.stopStream) */
  stopBlocks?: unknown[];
  /**
   * Slack: Controls how task_update chunks are displayed.
   * - `"timeline"` — individual task cards shown inline with text (default)
   * - `"plan"` — all tasks grouped into a single plan block
   */
  taskDisplayMode?: "timeline" | "plan";
  /** Minimum interval between updates in ms (default: 1000). Used for fallback mode (GChat/Teams). */
  updateIntervalMs?: number;
}

/** Lifecycle states supported by Slack Agent Sessions. */
export type AgentSessionStatus =
  | "active"
  | "closed"
  | "processing"
  | "suspended";

/** Context supplied when an adapter starts a typing/processing indicator. */
export interface TypingOptions {
  /** User who initiated the current turn, when known. */
  initiatorUserId?: string;
  /** ID of the message that started the current turn, when known. */
  messageId?: string;
}

/**
 * What stopped a turn. `Chat` sets `Thread.signal.reason` to an `AbortError`
 * with this value on its `turnAbort` property: `turn` for `abortTurn`, and
 * `scope` with the scope ID for `abortScope`.
 */
export type TurnAbortSource = { type: "turn" } | { id: string; type: "scope" };

/** Internal interface for Chat instance passed to adapters */
export interface ChatInstance {
  /** Stop turns in this installation that joined the scope at or before the event. */
  abortScope?(adapter: Adapter, id: string, stoppedAt: number): Promise<void>;

  /**
   * Abort active work for a conversation, including work running in another
   * process that shares the configured state adapter.
   */
  abortTurn(threadId: string): Promise<void>;

  /**
   * Bind the current message turn to an additional stop target. Use the
   * platform event time for both start and stop, in the same units.
   * Requires supportsTurnCancellation. The first start for each ID wins.
   */
  addCancellationScope?(
    adapter: Adapter,
    id: string,
    startedAt: number
  ): Promise<void>;

  /**
   * Build a thread for another conversation that the current message turn works
   * in. It uses the Chat configuration that handler threads use, and shares the
   * turn's message and signal.
   */
  createTurnThread?(
    adapter: Adapter,
    threadId: string,
    message: Message,
    signal: AbortSignal
  ): Thread<unknown>;

  /** Get the configured logger, optionally with a child prefix */
  getLogger(prefix?: string): Logger;

  getState(): StateAdapter;
  getUserName(): string;

  /**
   * @deprecated Use processMessage instead. This method is for internal use.
   */
  handleIncomingMessage(
    adapter: Adapter,
    threadId: string,
    message: Message
  ): Promise<void>;

  /**
   * Unified History API. Sub-APIs:
   * - `history.user`    — cross-platform per-user transcript store (throws if not configured)
   * - `history.thread`  — per-thread message listing
   * - `history.channel` — channel-level messages and thread listings
   */
  readonly history: HistoryApi;

  /**
   * Process an incoming action event (button click) from an adapter.
   * Handles waitUntil registration and error catching internally.
   *
   * @param event - The action event (without thread field, will be added)
   * @param options - Webhook options including waitUntil
   */
  processAction(
    event: Omit<ActionEvent, "thread" | "openModal"> & { adapter: Adapter },
    options: WebhookOptions | undefined
  ): Promise<void>;

  processAgentSessionStopped(
    event: AgentSessionStoppedEvent,
    options?: WebhookOptions
  ): void;

  processAgentSessionTitleChanged(
    event: AgentSessionTitleChangedEvent,
    options?: WebhookOptions
  ): void;

  processAppContextChanged(
    event: AppContextChangedEvent,
    options?: WebhookOptions
  ): void;

  processAppHomeOpened(
    event: AppHomeOpenedEvent,
    options?: WebhookOptions
  ): void;

  processAssistantContextChanged(
    event: AssistantContextChangedEvent,
    options?: WebhookOptions
  ): void;

  processAssistantThreadStarted(
    event: AssistantThreadStartedEvent,
    options?: WebhookOptions
  ): void;

  /** Optional so custom ChatInstance implementations predating it keep compiling. */
  processInstalled?(event: InstalledEvent, options?: WebhookOptions): void;

  processMemberJoinedChannel(
    event: MemberJoinedChannelEvent,
    options?: WebhookOptions
  ): void;
  /**
   * Process an incoming message from an adapter.
   * Handles waitUntil registration and error catching internally.
   *
   * @param adapter - The adapter that received the message
   * @param threadId - The thread ID
   * @param message - Either a parsed message, or a factory function for lazy async parsing
   * @param options - Webhook options including waitUntil
   */
  processMessage(
    adapter: Adapter,
    threadId: string,
    message: Message | (() => Promise<Message>),
    options?: WebhookOptions
  ): Promise<void>;

  /**
   * Process an incoming message delete from an adapter.
   * Handles waitUntil registration and error catching internally.
   *
   * @param event - The normalized delete event
   * @param options - Webhook options including waitUntil
   */
  processMessageDeleted(
    event: Omit<MessageDeletedEvent, "adapter" | "platform"> & {
      adapter: Adapter;
      platform?: string;
    },
    options?: WebhookOptions
  ): Promise<void>;

  /**
   * Process an incoming message update from an adapter.
   * Handles waitUntil registration and error catching internally.
   *
   * @param adapter - The adapter that received the update
   * @param threadId - The thread ID
   * @param message - Either a parsed updated message, or a factory function for lazy async parsing
   * @param options - Webhook options including waitUntil
   */
  processMessageUpdated(
    event: {
      adapter: Adapter;
      message: Message | (() => Promise<Message>);
      /** The message as it read before the edit, when the platform sends it. */
      previousMessage?: Message | (() => Promise<Message>);
      threadId: string;
    },
    options?: WebhookOptions
  ): Promise<void>;

  /**
   * Process a modal close event from an adapter.
   *
   * @param event - The modal close event (without relatedThread/relatedMessage/relatedChannel)
   * @param contextId - Context ID for retrieving stored thread/message/channel context
   * @param options - Webhook options
   */
  processModalClose(
    event: Omit<
      ModalCloseEvent,
      "relatedThread" | "relatedMessage" | "relatedChannel"
    >,
    contextId?: string,
    options?: WebhookOptions
  ): void;

  /**
   * Process a modal submit event from an adapter.
   *
   * @param event - The modal submit event (without relatedThread/relatedMessage/relatedChannel)
   * @param contextId - Context ID for retrieving stored thread/message/channel context
   * @param options - Webhook options
   */
  processModalSubmit(
    event: Omit<
      ModalSubmitEvent,
      "relatedThread" | "relatedMessage" | "relatedChannel"
    >,
    contextId?: string,
    options?: WebhookOptions
  ): Promise<ModalResponse | undefined>;

  /**
   * Process an interactive options load event from an adapter.
   * Returns normalized select options for the adapter to render.
   */
  processOptionsLoad(
    event: OptionsLoadEvent,
    options?: WebhookOptions
  ): Promise<OptionsLoadResult | undefined>;

  /**
   * Process an incoming reaction event from an adapter.
   * Handles waitUntil registration and error catching internally.
   *
   * @param event - The reaction event (without adapter field, will be added)
   * @param options - Webhook options including waitUntil
   */
  processReaction(
    event: Omit<ReactionEvent, "adapter" | "thread"> & { adapter?: Adapter },
    options?: ReactionOptions
  ): Promise<void> | void;

  /**
   * Process an incoming slash command from an adapter.
   * Handles waitUntil registration and error catching internally.
   *
   * @param event - The slash command event
   * @param options - Webhook options including waitUntil
   */
  processSlashCommand(
    event: Omit<SlashCommandEvent, "channel" | "openModal"> & {
      adapter: Adapter;
      channelId: string;
    },
    options: WebhookOptions | undefined
  ): Promise<void> | void;

  /** Optional so custom ChatInstance implementations predating it keep compiling. */
  processUninstalled?(event: UninstalledEvent, options?: WebhookOptions): void;

  /**
   * Cross-platform per-user transcript store. Deprecated alias for
   * {@link ChatInstance.history}.user — throws on access when user history
   * was not configured (`history.user` or legacy `transcripts` + `identity`).
   *
   * @deprecated Use {@link ChatInstance.history}.user instead.
   */
  readonly transcripts: TranscriptsApi;
}

// =============================================================================
// Concurrency
// =============================================================================

/** Lock scope determines which messages contend for the same lock. */
export type LockScope = "thread" | "channel";

/** Context provided to the lockScope resolver function. */
export interface LockScopeContext {
  adapter: Adapter;
  channelId: string;
  isDM: boolean;
  threadId: string;
}

/** Concurrency strategy for overlapping messages on the same thread. */
export type ConcurrencyStrategy =
  | "drop"
  | "queue"
  | "debounce"
  | "burst"
  | "concurrent";

/** Fine-grained concurrency configuration. */
export interface ConcurrencyConfig {
  /** Debounce window in milliseconds (debounce/burst strategies). Default: 1500. */
  debounceMs?: number;
  /** Max concurrent handlers per thread (concurrent strategy). Default: Infinity. */
  maxConcurrent?: number;
  /**
   * Max total time one handler run may keep renewing its thread lock, in
   * milliseconds (drop/queue/debounce/burst strategies). After this, renewal
   * stops and the lock lapses at its TTL, so a hung handler cannot block the
   * thread forever. Default: 600000 (10 minutes).
   */
  maxLockLifetimeMs?: number;
  /** Max queued messages per lock (queue, debounce, burst). Default: 10. */
  maxQueueSize?: number;
  /**
   * Overflow policy for queue and burst. Default: 'drop-oldest'.
   * Debounce ignores this setting and keeps the newest entries.
   */
  onQueueFull?: "drop-oldest" | "drop-newest";
  /** TTL for queued entries in milliseconds. Default: 90000 (90s). */
  queueEntryTtlMs?: number;
  /** The concurrency strategy to use. */
  strategy: ConcurrencyStrategy;
}

/**
 * An entry in the per-thread message queue.
 * Used by the `queue`, `debounce`, and `burst` concurrency strategies.
 */
export interface QueueEntry {
  /** When this entry was enqueued (Unix ms). */
  enqueuedAt: number;
  /** When this entry expires (Unix ms). Stale entries are discarded on dequeue. */
  expiresAt: number;
  /** The queued message. */
  message: Message;
}

/**
 * Context for batches dispatched by `queue`, `debounce`, and `burst`.
 * The first message that acquires the lock under `queue` has no context.
 */
export interface MessageContext {
  /** Earlier messages from the same thread, in queue order. */
  skipped: Message[];
  /** Number of messages in this batch, including the latest (skipped.length + 1). */
  totalSinceLastHandler: number;
}

// =============================================================================
// State Adapter Interface
// =============================================================================

export interface StateAdapter {
  /** Acquire a lock on a thread (returns null if already locked) */
  acquireLock(threadId: string, ttlMs: number): Promise<Lock | null>;

  /** Atomically append a value to a list. Trims to maxLength (keeping newest). Refreshes TTL. */
  appendToList(
    key: string,
    value: unknown,
    options?: { maxLength?: number; ttlMs?: number }
  ): Promise<void>;

  /** Connect to the state backend */
  connect(): Promise<void>;

  /** Delete a cached value */
  delete(key: string): Promise<void>;

  /** Pop the next message from the thread's queue. Returns null if empty. */
  dequeue(threadId: string): Promise<QueueEntry | null>;

  /** Disconnect from the state backend */
  disconnect(): Promise<void>;

  /** Atomically append a message to the thread's pending queue. Returns new queue depth. */
  enqueue(
    threadId: string,
    entry: QueueEntry,
    maxSize: number
  ): Promise<number>;

  /**
   * Extend a held lock's TTL. Implementations must compare the lock token
   * and only extend a lock that is still held with that token — never create
   * or resurrect one. Returns false when the lock is no longer held with
   * this token (expired, released, or taken over).
   */
  extendLock(lock: Lock, ttlMs: number): Promise<boolean>;

  /**
   * Force-release a lock on a thread, regardless of ownership token.
   * The previous lock holder's handler continues running — only the lock is released.
   * The old handler's `releaseLock()` becomes a no-op (token mismatch).
   */
  forceReleaseLock(threadId: string): Promise<void>;

  /** Get a cached value by key */
  get<T = unknown>(key: string): Promise<T | null>;

  /** Read all values from a list in insertion order. Returns empty array if key does not exist. */
  getList<T = unknown>(key: string): Promise<T[]>;

  /** Check if subscribed to a thread */
  isSubscribed(threadId: string): Promise<boolean>;

  /** Get the current queue depth for a thread. */
  queueDepth(threadId: string): Promise<number>;

  /** Release a lock */
  releaseLock(lock: Lock): Promise<void>;

  /** Set a cached value with optional TTL in milliseconds */
  set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void>;

  /** Atomically set a value only if the key does not already exist. Returns true if set, false if key existed. */
  setIfNotExists(key: string, value: unknown, ttlMs?: number): Promise<boolean>;

  /**
   * Atomically store the greater of the existing live numeric value and `value`,
   * refreshing TTL when written. Required for cross-conversation cancellation scopes.
   */
  setMax?(key: string, value: number, ttlMs?: number): Promise<void>;

  /** Subscribe to a thread (persists across restarts) */
  subscribe(threadId: string): Promise<void>;

  /** Unsubscribe from a thread */
  unsubscribe(threadId: string): Promise<void>;
}

export interface Lock {
  expiresAt: number;
  threadId: string;
  token: string;
}

// =============================================================================
// Postable (base interface for Thread and Channel)
// =============================================================================

/**
 * Base interface for entities that can receive messages.
 * Both Thread and Channel extend this interface.
 *
 * @template TState - Custom state type stored per entity
 * @template TRawMessage - Platform-specific raw message type
 */
export interface Postable<
  TState = Record<string, unknown>,
  TRawMessage = unknown,
> {
  /** The adapter this entity belongs to */
  readonly adapter: Adapter;
  /** The visibility scope of this channel */
  readonly channelVisibility: ChannelVisibility;
  /** Unique ID */
  readonly id: string;
  /** Whether this is a direct message conversation */
  readonly isDM: boolean;

  /**
   * Get a platform-specific mention string for a user.
   */
  mentionUser(userId: string): string;

  /**
   * Iterate messages newest first (backward from most recent).
   * Auto-paginates lazily — only fetches pages as consumed.
   */
  readonly messages: AsyncIterable<Message<TRawMessage>>;

  /**
   * Post a message.
   */
  post<T extends PostableObject>(message: T): Promise<T>;
  post(
    message: string | PostableMessage | ChatElement
  ): Promise<SentMessage<TRawMessage>>;

  /**
   * Post an ephemeral message visible only to a specific user.
   */
  postEphemeral(
    user: string | Author,
    message: AdapterPostableMessage | ChatElement,
    options: PostEphemeralOptions
  ): Promise<EphemeralMessage<TRawMessage> | null>;

  /**
   * Schedule a message for future delivery.
   *
   * Currently only supported by the Slack adapter. Other adapters
   * will throw NotImplementedError.
   *
   * @param message - The message content (streaming not supported)
   * @param options - Scheduling options including the target delivery time
   * @returns A ScheduledMessage with cancel() capability
   *
   * @example
   * ```typescript
   * const scheduled = await thread.schedule("Reminder: standup!", {
   *   postAt: new Date("2026-03-09T09:00:00Z"),
   * });
   *
   * // Cancel before it's sent
   * await scheduled.cancel();
   * ```
   */
  schedule(
    message: AdapterPostableMessage | ChatElement,
    options: { postAt: Date }
  ): Promise<ScheduledMessage<TRawMessage>>;

  /**
   * Set the state. Merges with existing state by default.
   */
  setState(
    state: Partial<TState>,
    options?: { replace?: boolean }
  ): Promise<void>;

  /** Show typing indicator */
  startTyping(status?: string): Promise<void>;

  /**
   * Get the current state.
   * Returns null if no state has been set.
   */
  readonly state: Promise<TState | null>;
}

// =============================================================================
// Channel
// =============================================================================

/**
 * Represents a channel/conversation container that holds threads.
 * Extends Postable for message posting capabilities.
 *
 * @template TState - Custom state type stored per channel
 * @template TRawMessage - Platform-specific raw message type
 */
export interface Channel<
  TState = Record<string, unknown>,
  TRawMessage = unknown,
> extends Postable<TState, TRawMessage> {
  /** Fetch channel metadata from the platform */
  fetchMetadata(): Promise<ChannelInfo>;
  /** Channel name (e.g., "#general"). Null until fetchInfo() is called. */
  readonly name: string | null;

  /**
   * Iterate threads in this channel, most recently active first.
   * Returns ThreadSummary (lightweight) for efficiency.
   * Empty iterable on threadless platforms.
   */
  threads(): AsyncIterable<ThreadSummary<TRawMessage>>;

  /**
   * Serialize the channel to a plain JSON object.
   * Use this to pass channel data to external systems like workflow engines.
   */
  toJSON(): SerializedChannel;
}

/**
 * Lightweight summary of a thread within a channel.
 */
export interface ThreadSummary<TRawMessage = unknown> {
  /** Full thread ID */
  id: string;
  /** Timestamp of most recent reply */
  lastReplyAt?: Date;
  /** Reply count (if available) */
  replyCount?: number;
  /** Root/first message of the thread */
  rootMessage: Message<TRawMessage>;
}

/**
 * Channel metadata returned by fetchInfo().
 */
export interface ChannelInfo {
  /** The visibility scope of this channel */
  channelVisibility?: ChannelVisibility;
  id: string;
  isDM?: boolean;
  memberCount?: number;
  metadata: Record<string, unknown>;
  name?: string;
}

/**
 * Options for listing threads in a channel.
 */
export interface ListThreadsOptions {
  cursor?: string;
  limit?: number;
}

/**
 * Result of listing threads in a channel.
 */
export interface ListThreadsResult<TRawMessage = unknown> {
  nextCursor?: string;
  threads: ThreadSummary<TRawMessage>[];
}

// =============================================================================
// Thread
// =============================================================================

/** Default TTL for thread state (30 days in milliseconds) */
export const THREAD_STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Thread interface with support for custom state.
 * Extends Postable for shared message posting capabilities.
 *
 * @template TState - Custom state type stored per-thread (default: Record<string, unknown>)
 * @template TRawMessage - Platform-specific raw message type
 */
export interface Thread<TState = Record<string, unknown>, TRawMessage = unknown>
  extends Postable<TState, TRawMessage> {
  /**
   * Async iterator for all messages in the thread.
   * Messages are yielded in chronological order (oldest first).
   * Automatically handles pagination.
   */
  allMessages: AsyncIterable<Message<TRawMessage>>;

  /** Get the Channel containing this thread */
  readonly channel: Channel<TState, TRawMessage>;
  // Inherited from Postable: id, adapter, isDM, state, setState,
  //   messages (newest first), post, postEphemeral, startTyping, mentionUser

  /** Channel/conversation ID */
  readonly channelId: string;

  /**
   * Wrap a Message object as a SentMessage with edit/delete capabilities.
   * Used internally for reconstructing messages from serialized data.
   */
  createSentMessageFromMessage(
    message: Message<TRawMessage>
  ): SentMessage<TRawMessage>;

  /**
   * Get the unique human participants in this thread.
   *
   * Scans all messages in the thread and returns deduplicated authors,
   * excluding the bot itself. Useful for deciding whether to subscribe
   * based on how many humans are participating — subscribe when it's a
   * 1:1 conversation, unsubscribe when others join so humans can talk
   * without the bot replying to every message.
   *
   * @returns Array of unique non-bot authors
   *
   * @example
   * ```typescript
   * // Subscribe only when one person is talking to the bot
   * bot.onNewMention(async (thread, message) => {
   *   const participants = await thread.getParticipants();
   *   if (participants.length === 1) {
   *     await thread.subscribe();
   *     await thread.post("I'm here to help!");
   *   }
   * });
   *
   * // Unsubscribe when the thread becomes a group conversation
   * bot.onSubscribedMessage(async (thread, message) => {
   *   const participants = await thread.getParticipants();
   *   if (participants.length > 1) {
   *     await thread.unsubscribe();
   *     return;
   *   }
   *   await thread.post("Still here to help!");
   * });
   * ```
   */
  getParticipants(): Promise<Author[]>;

  /**
   * Check if this thread is currently subscribed.
   *
   * In a subscribed message handler, this returns true without a state lookup
   * until you successfully unsubscribe through this thread.
   *
   * @returns Promise resolving to true if subscribed, false otherwise
   */
  isSubscribed(): Promise<boolean>;

  /**
   * Send a read receipt for an inbound message.
   *
   * Defaults to the message being handled, so it takes no argument inside a
   * message handler. Pass a `Message` or a message ID to target one explicitly;
   * a `Message` must belong to this thread.
   *
   * Platforms may treat the receipt as a watermark and mark earlier messages
   * read along with the target.
   *
   * @param message - Message or message ID to acknowledge; defaults to the current message
   * @throws NotImplementedError when the adapter does not support read receipts
   */
  markAsRead(message?: string | Message<TRawMessage>): Promise<void>;

  /**
   * Get a platform-specific mention string for a user.
   * Use this to @-mention a user in a message.
   * @example
   * await thread.post(`Hey ${thread.mentionUser(userId)}, check this out!`);
   */
  mentionUser(userId: string): string;

  /**
   * Post a message to this thread.
   *
   * Supports text, markdown, cards, and streaming from async iterables.
   * When posting a stream (e.g., from AI SDK), uses adapter-native streaming
   * when available, or falls back to post + edit with throttling.
   *
   * @param message - String, PostableMessage, JSX Card, or AsyncIterable<string>
   * @returns A SentMessage with methods to edit, delete, or add reactions
   *
   * @example
   * ```typescript
   * // Simple string
   * await thread.post("Hello!");
   *
   * // Markdown
   * await thread.post({ markdown: "**Bold** and _italic_" });
   *
   * // With emoji
   * await thread.post(`${emoji.thumbs_up} Great job!`);
   *
   * // JSX Card (with @jsxImportSource chat)
   * await thread.post(
   *   <Card title="Welcome!">
   *     <CardText>Hello world</CardText>
   *   </Card>
   * );
   *
   * // Stream from AI SDK
   * const result = await agent.stream({ prompt: message.text, abortSignal: thread.signal });
   * await thread.post(result.textStream);
   *
   * // Stream with options via StreamingPlan PostableObject
   * const stream = new StreamingPlan(result.fullStream, {
   *   groupTasks: "plan",
   *   endWith: [feedbackBlocks],
   * });
   * await thread.post(stream);
   *
   * // Plan with live updates
   * const plan = new Plan({ initialMessage: "Working..." });
   * await thread.post(plan);
   * await plan.addTask({ title: "Step 1" });
   * await plan.complete({ completeMessage: "Done!" });
   * ```
   */
  post<T extends PostableObject>(message: T): Promise<T>;
  post(
    message: string | PostableMessage | ChatElement
  ): Promise<SentMessage<TRawMessage>>;

  /**
   * Post an ephemeral message visible only to a specific user.
   *
   * **Platform Behavior:**
   * - **Slack**: Native ephemeral (session-dependent, disappears on reload)
   * - **Google Chat**: Native private message (persists, only target user sees it)
   * - **Teams**: Native targeted message (public preview)
   * - **Discord**: No native support - requires fallbackToDM: true
   *
   * @param user - User ID string or Author object (from message.author or event.user)
   * @param message - Message content (string, markdown, card, etc.). Streaming is not supported.
   * @param options.fallbackToDM - Required. If true, falls back to DM when native
   *   ephemeral is not supported. If false, returns null when unsupported.
   * @returns EphemeralMessage with `usedFallback: true` if DM was used, or null
   *   if native ephemeral not supported and fallbackToDM is false
   *
   * @example
   * ```typescript
   * // Always send (DM fallback on Discord/Teams)
   * await thread.postEphemeral(user, 'Only you can see this!', { fallbackToDM: true })
   *
   * // Only send if native ephemeral supported (Slack/GChat)
   * const result = await thread.postEphemeral(user, 'Secret!', { fallbackToDM: false })
   * if (!result) {
   *   // Platform doesn't support native ephemeral - handle accordingly
   * }
   * ```
   */
  postEphemeral(
    user: string | Author,
    message: AdapterPostableMessage | ChatElement,
    options: PostEphemeralOptions
  ): Promise<EphemeralMessage<TRawMessage> | null>;

  /** Recently fetched messages (cached) */
  recentMessages: Message<TRawMessage>[];

  /**
   * Refresh `recentMessages` from the API.
   *
   * Fetches the latest 50 messages and updates `recentMessages`.
   */
  refresh(): Promise<void>;

  /**
   * Reply to a specific message in this thread, using the platform's native
   * reply (quote, threaded reply) rather than posting a loose message.
   *
   * Throws `NotImplementedError` on adapters without native reply support.
   *
   * @param target - The message to reply to, or its id. Prefer passing the
   *   `Message`: it is checked against this thread, and it is carried through
   *   to `SentMessage.replyTo` and cached thread history. A raw id is resolved
   *   only if it matches a message this thread already holds (`recentMessages`
   *   or the message being handled); otherwise the reply is still sent, but
   *   `replyTo` is left undefined and no cross-thread check happens.
   * @param message - Reply content. Streams are buffered and posted as one
   *   message rather than streamed edit-by-edit.
   *
   * @example
   * ```typescript
   * chat.onNewMessage(async (thread, message) => {
   *   await thread.reply(message, 'Got it');
   * });
   * ```
   */
  reply(
    target: string | Message<TRawMessage>,
    message:
      | AdapterPostableMessage
      | AsyncIterable<string | StreamChunk | StreamEvent>
      | ChatElement
  ): Promise<SentMessage<TRawMessage>>;

  /**
   * Aborted when the platform or application stops the active turn.
   *
   * Pass this to AI/model APIs so cancellation stops upstream generation, not
   * only message delivery.
   */
  readonly signal: AbortSignal;

  /**
   * Show typing indicator in the thread.
   *
   * Some platforms support persistent typing indicators, others just send once.
   * Optional status (e.g. "Typing...", "Searching documents...") is shown where supported.
   */
  startTyping(status?: string): Promise<void>;

  /**
   * Subscribe to future messages in this thread.
   *
   * Once subscribed, messages in non-DM threads trigger `onSubscribedMessage`
   * handlers. DM threads route to `onDirectMessage` first when a direct
   * message handler is registered.
   * The initial message that triggered subscription will NOT fire the handler.
   *
   * @example
   * ```typescript
   * chat.onNewMention(async (thread, message) => {
   *   await thread.subscribe();  // Subscribe to follow-up messages
   *   await thread.post("I'm now watching this thread!");
   * });
   * ```
   */
  subscribe(): Promise<void>;

  /**
   * Serialize the thread to a plain JSON object.
   * Use this to pass thread data to external systems like workflow engines.
   */
  toJSON(): SerializedThread;

  /**
   * Unsubscribe from this thread.
   *
   * Future messages will no longer trigger `onSubscribedMessage` handlers.
   */
  unsubscribe(): Promise<void>;
}

// =============================================================================
// Postable Objects
// =============================================================================

// Re-export Plan types from plan.ts for backwards compatibility
export type {
  AddTaskOptions,
  CompletePlanOptions,
  PlanContent,
  PlanModel,
  PlanModelTask,
  PlanTask,
  PlanTaskStatus,
  StartPlanOptions,
  UpdateTaskInput,
} from "./plan";
// Re-export PostableObject types from plan.ts for backwards compatibility
export type { PostableObject, PostableObjectContext } from "./postable-object";

export interface MessageSubject {
  assignee?: { id: string; name: string };
  author?: { id: string; name: string };
  description?: string;
  id: string;
  labels?: string[];
  raw: unknown;
  status?: string;
  title?: string;
  type: string;
  url?: string;
}

export interface ThreadInfo {
  channelId: string;
  channelName?: string;
  /** The visibility scope of this channel */
  channelVisibility?: ChannelVisibility;
  id: string;
  /** Whether this is a direct message conversation */
  isDM?: boolean;
  /** Platform-specific metadata */
  metadata: Record<string, unknown>;
}

/**
 * Direction for fetching messages.
 *
 * - `backward`: Fetch most recent messages first. Pagination moves toward older messages.
 *   This is the default, suitable for loading a chat view (show latest messages first).
 *
 * - `forward`: Fetch oldest messages first. Pagination moves toward newer messages.
 *   Suitable for iterating through message history from the beginning.
 *
 * In both directions, messages within each page are returned in chronological order
 * (oldest first), which is the natural reading order for chat messages.
 *
 * @example
 * ```typescript
 * // Load most recent 50 messages (default)
 * const recent = await adapter.fetchMessages(threadId, { limit: 50 });
 * // recent.messages: [older, ..., newest] (chronological within page)
 * // recent.nextCursor: points to older messages
 *
 * // Iterate through all history from beginning
 * const history = await adapter.fetchMessages(threadId, {
 *   limit: 50,
 *   direction: 'forward',
 * });
 * // history.messages: [oldest, ..., newer] (chronological within page)
 * // history.nextCursor: points to even newer messages
 * ```
 */
export type FetchDirection = "forward" | "backward";

/**
 * Options for fetching messages from a thread.
 */
export interface FetchOptions {
  /**
   * Pagination cursor for fetching the next page of messages.
   * Pass the `nextCursor` from a previous `FetchResult`.
   */
  cursor?: string;
  /**
   * Direction to fetch messages.
   *
   * - `backward` (default): Fetch most recent messages. Cursor moves to older messages.
   * - `forward`: Fetch oldest messages. Cursor moves to newer messages.
   *
   * Messages within each page are always returned in chronological order (oldest first).
   */
  direction?: FetchDirection;
  /** Maximum number of messages to fetch. Default varies by adapter (50-100). */
  limit?: number;
  /**
   * Ask the adapter not to follow platform pagination links to assemble a
   * backward thread page. Adapters that only receive oldest-first pages may
   * return no messages rather than pass off an older page as recent history.
   */
  singleNativePage?: boolean;
}

/**
 * Result of fetching messages from a thread.
 */
export interface FetchResult<TRawMessage = unknown> {
  /**
   * Messages in chronological order (oldest first within this page).
   *
   * For `direction: 'backward'` (default): These are the N most recent messages.
   * For `direction: 'forward'`: These are the N oldest messages (or next N after cursor).
   */
  messages: Message<TRawMessage>[];
  /**
   * Cursor for fetching the next page.
   * Pass this as `cursor` in the next `fetchMessages` call.
   *
   * - For `direction: 'backward'`: Points to older messages.
   * - For `direction: 'forward'`: Points to newer messages.
   *
   * Undefined if there are no more messages in that direction.
   */
  nextCursor?: string;
}

// =============================================================================
// Message
// =============================================================================

/**
 * Formatted content using mdast AST.
 * This is the canonical representation of message formatting.
 */
export type FormattedContent = Root;

/** Raw message returned from adapter (before wrapping as SentMessage) */
export interface RawMessage<TRawMessage = unknown> {
  /** Files on the message as the platform stored them, downloadable with `fetchData`. */
  attachments?: Attachment[];
  id: string;
  raw: TRawMessage;
  threadId: string;
}

export interface Author {
  /** Email address when provided by the platform */
  email?: string;
  /** Display name */
  fullName: string;
  /** Whether the author is a bot */
  isBot: boolean | "unknown";
  /** Whether this message was sent by this bot/runtime */
  isMe: boolean;
  /**
   * Whether the message was generated by the chat platform itself
   * (e.g. Slack's reserved `USLACK` user). Absent means `false`.
   */
  isSystem?: boolean;
  /** Unique user ID */
  userId: string;
  /** Username/handle for @-mentions */
  userName: string;
}

/** User information returned by adapter.getUser() */
export interface UserInfo {
  /** URL to the user's avatar/profile image */
  avatarUrl?: string;
  /** User's email address (requires appropriate scopes on some platforms) */
  email?: string;
  /** User's display name / full name */
  fullName: string;
  /** Whether the user is a bot */
  isBot: boolean;
  /** Platform-specific user ID */
  userId: string;
  /** Username/handle */
  userName: string;
}

export interface MessageMetadata {
  /** When the message was sent */
  dateSent: Date;
  /** Whether the message has been edited */
  edited: boolean;
  /** When the message was last edited */
  editedAt?: Date;
}

// =============================================================================
// Sent Message (returned from thread.post())
// =============================================================================

export interface SentMessage<TRawMessage = unknown>
  extends Omit<Message<TRawMessage>, "subject"> {
  /** Add a reaction to this message */
  addReaction(emoji: EmojiValue | string): Promise<void>;
  /** Delete this message */
  delete(): Promise<void>;
  /** Edit this message with text, a PostableMessage, or a JSX Card element */
  edit(
    newContent: string | PostableMessage | ChatElement
  ): Promise<SentMessage<TRawMessage>>;
  /** Remove a reaction from this message */
  removeReaction(emoji: EmojiValue | string): Promise<void>;
}

// =============================================================================
// Ephemeral Message (returned from thread.postEphemeral())
// =============================================================================

/**
 * Result of posting an ephemeral message.
 *
 * Ephemeral messages are visible only to a specific user and typically
 * cannot be edited or deleted (platform-dependent).
 */
export interface EphemeralMessage<TRawMessage = unknown> {
  /** Message ID (may be empty for some platforms) */
  id: string;
  /** Platform-specific raw response */
  raw: TRawMessage;
  /** Thread ID where message was sent (or DM thread if fallback was used) */
  threadId: string;
  /** Whether this used native ephemeral or fell back to DM */
  usedFallback: boolean;
}

/**
 * Options for posting ephemeral messages.
 */
export interface PostEphemeralOptions {
  /**
   * Controls behavior when native ephemeral is not supported by the platform.
   *
   * - `true`: Falls back to sending a DM to the user
   * - `false`: Returns `null` if native ephemeral is not supported
   */
  fallbackToDM: boolean;
}

/**
 * Options for `chat.openDM()` and `chat.getUser()`.
 */
export interface UserLookupOptions<TAdapterName extends string = string> {
  /**
   * Skip inference by passing a registered adapter key or the adapter
   * instance itself. In a handler, pass `thread.adapter` to use the same
   * account that received the message.
   */
  adapter?: TAdapterName | Adapter;
}

// =============================================================================
// Scheduled Message (returned from thread.schedule())
// =============================================================================

/**
 * Result of scheduling a message for future delivery.
 *
 * Currently only supported by the Slack adapter via `chat.scheduleMessage`.
 * Other adapters will throw `NotImplementedError` when `schedule()` is called.
 */
export interface ScheduledMessage<TRawMessage = unknown> {
  /** Cancel the scheduled message before it's sent */
  cancel(): Promise<void>;
  /** Channel ID where the message will be posted */
  channelId: string;
  /** When the message will be sent */
  postAt: Date;
  /** Platform-specific raw response */
  raw: TRawMessage;
  /** Platform-specific scheduled message ID */
  scheduledMessageId: string;
}

// =============================================================================
// Postable Message
// =============================================================================

/**
 * Input type for adapter postMessage/editMessage methods.
 * This excludes streams since adapters handle content synchronously.
 */
export type AdapterPostableMessage =
  | string
  | PostableRaw
  | PostableMarkdown
  | PostableAst
  | PostableCard
  | CardElement;

/**
 * A message that can be posted to a thread.
 *
 * - `string` - Raw text, passed through as-is to the platform
 * - `{ raw: string }` - Explicit raw text, passed through as-is
 * - `{ markdown: string }` - Markdown text, converted to platform format
 * - `{ ast: Root }` - mdast AST, converted to platform format
 * - `{ card: CardElement }` - Rich card with buttons (Block Kit / Adaptive Cards / GChat Cards)
 * - `CardElement` - Direct card element
 * - `AsyncIterable<string>` - Streaming text (e.g., from AI SDK's textStream)
 * - `AsyncIterable<string | StreamEvent>` - AI SDK fullStream or TanStack AI `chat()` stream (auto-detected, extracts text with step separators)
 */
export type PostableMessage =
  | AdapterPostableMessage
  | AsyncIterable<string | StreamChunk | StreamEvent>
  | PostableObject;

/**
 * Duck-typed stream event compatible with AI SDK's `fullStream` and with
 * AG-UI protocol streams such as TanStack AI's `chat()`.
 * - `text-delta` (AI SDK) and `TEXT_MESSAGE_CONTENT` (AG-UI) events are extracted as text output.
 * - `finish-step` (AI SDK) and `TEXT_MESSAGE_END` (AG-UI) events trigger paragraph separators between steps.
 * - Adapters can opt into model and usage metadata from completion events.
 * - Other events such as tool calls and tool results are skipped.
 */
export type StreamEvent =
  | { textDelta: string; type: "text-delta" }
  | { text: string; type: "text-delta" }
  | { type: "finish-step" }
  | { delta: string; messageId: string; type: "TEXT_MESSAGE_CONTENT" }
  | { messageId: string; type: "TEXT_MESSAGE_END" }
  | { type: string };

export interface PostableRaw {
  /** Mark the message as AI-generated. Adapters with a native AI label (currently Teams) show it; others ignore it. */
  aiGenerated?: boolean;
  /** File/image attachments */
  attachments?: Attachment[];
  /** Show native thumbs up/down feedback buttons. Adapters that support them per message (currently Teams) show them; others ignore it. */
  feedbackButtons?: boolean;
  /** Files to upload */
  files?: FileUpload[];
  /** Raw text passed through as-is to the platform */
  raw: string;
  /** @internal Marks a temporary placeholder during post-and-edit streaming. */
  streamMetadata?: "pending";
}

export interface PostableMarkdown {
  /** Mark the message as AI-generated. Adapters with a native AI label (currently Teams) show it; others ignore it. */
  aiGenerated?: boolean;
  /** File/image attachments */
  attachments?: Attachment[];
  /** Show native thumbs up/down feedback buttons. Adapters that support them per message (currently Teams) show them; others ignore it. */
  feedbackButtons?: boolean;
  /** Files to upload */
  files?: FileUpload[];
  /** Markdown text, converted to platform format */
  markdown: string;
  /** @internal A partial write or the final write of a post-and-edit stream. */
  streamMetadata?: "pending" | { usage: StreamMetadata; unchanged?: boolean };
}

export interface PostableAst {
  /** Mark the message as AI-generated. Adapters with a native AI label (currently Teams) show it; others ignore it. */
  aiGenerated?: boolean;
  /** mdast AST, converted to platform format */
  ast: Root;
  /** File/image attachments */
  attachments?: Attachment[];
  /** Show native thumbs up/down feedback buttons. Adapters that support them per message (currently Teams) show them; others ignore it. */
  feedbackButtons?: boolean;
  /** Files to upload */
  files?: FileUpload[];
}

export interface PostableCard {
  /** Mark the message as AI-generated. Adapters with a native AI label (currently Teams) show it; others ignore it. */
  aiGenerated?: boolean;
  /** Rich card element */
  card: CardElement;
  /** Fallback text for platforms/clients that can't render cards */
  fallbackText?: string;
  /** Show native thumbs up/down feedback buttons. Adapters that support them per message (currently Teams) show them; others ignore it. */
  feedbackButtons?: boolean;
  /** Files to upload */
  files?: FileUpload[];
}

export interface Attachment {
  /** Binary data (for uploading or if already fetched) */
  data?: Buffer | Blob;
  /**
   * Fetch the attachment data.
   * For platforms that require authentication (like Slack private URLs),
   * this method handles the auth automatically.
   */
  fetchData?: () => Promise<Buffer | ArrayBuffer>;
  /**
   * Platform-specific metadata needed to reconstruct fetchData after serialization.
   * Adapters store IDs here (e.g. WhatsApp mediaId, Telegram fileId) so that
   * fetchData can be rebuilt when a message is rehydrated from the queue.
   */
  fetchMetadata?: Record<string, string>;
  /** Image/video height (if applicable) */
  height?: number;
  /** MIME type */
  mimeType?: string;
  /** Filename */
  name?: string;
  /** File size in bytes */
  size?: number;
  /** Type of attachment */
  type: "image" | "file" | "video" | "audio";
  /** URL to the file (for linking/downloading) */
  url?: string;
  /** Image/video width (if applicable) */
  width?: number;
}

/**
 * A link found in a message, with optional unfurl metadata.
 *
 * On the initial message event, only `url` is available (unfurl metadata
 * arrives later via `message_changed`). The `fetchMessage` callback is
 * provided when the URL points to another chat message on the same platform.
 */
export interface LinkPreview {
  /** Description from unfurl metadata (if available) */
  description?: string;
  /** If this links to a chat message, fetch the full Message */
  fetchMessage?: () => Promise<Message>;
  /** Preview image URL (if available) */
  imageUrl?: string;
  /** Site name (e.g., "Vercel") */
  siteName?: string;
  /** Title from unfurl metadata (if available) */
  title?: string;
  /** The URL */
  url: string;
}

/**
 * File to upload with a message.
 */
export interface FileUpload {
  /** Binary data */
  data: Buffer | Blob | ArrayBuffer;
  /** Filename */
  filename: string;
  /** MIME type (optional, will be inferred from filename if not provided) */
  mimeType?: string;
}

// =============================================================================
// Event Handlers
// =============================================================================

/**
 * Decide whether to run one handler after Chat routes a message.
 * Return `false` to skip that handler without changing the route or skipping
 * other handlers. For direct messages, read the channel from `thread.channel`.
 */
export type MessageFilter<TState = Record<string, unknown>> = (
  thread: Thread<TState>,
  message: Message,
  context?: MessageContext
) => boolean | Promise<boolean>;

/** Options for registering a filtered message handler. */
export interface MessageHandlerOptions<TState = Record<string, unknown>> {
  /** Chat awaits this filter immediately before running the handler. */
  filter: MessageFilter<TState>;
}

/**
 * Handler for new @-mentions of the bot.
 *
 * **Important**: This handler is ONLY called for mentions in **unsubscribed** threads.
 * Once a thread is subscribed (via `thread.subscribe()`), subsequent messages
 * including @-mentions go to `onSubscribedMessage` handlers instead.
 *
 * A mention in `context.skipped` can trigger this handler even when the
 * latest message has `isMention: false`. Use the `mentionsBot` filter to
 * check both in subscribed threads:
 *
 * @example
 * ```typescript
 * // Handle new mentions (unsubscribed threads only)
 * chat.onNewMention(async (thread, message) => {
 *   await thread.subscribe();  // Subscribe to follow-up messages
 *   await thread.post("Hello! I'll be watching this thread.");
 * });
 *
 * // Handle mentions in subscribed threads, including skipped messages.
 * chat.onSubscribedMessage({ filter: mentionsBot }, async (thread) => {
 *   await thread.post("You mentioned me again!");
 * });
 * ```
 */
export type MentionHandler<TState = Record<string, unknown>> = (
  thread: Thread<TState>,
  message: Message,
  context?: MessageContext
) => void | Promise<void>;

/**
 * Handler for direct messages (1:1 conversations with the bot).
 *
 * Register with `chat.onDirectMessage(handler)` or
 * `chat.onDirectMessage({ filter }, handler)`. When you register a direct
 * message handler, DMs route only to direct message handlers, even if all
 * filters return `false`.
 *
 * If no `onDirectMessage` handlers are registered, DMs continue through normal
 * routing. Unsubscribed DMs fall through to `onNewMention` for backward
 * compatibility.
 */
export type DirectMessageHandler<TState = Record<string, unknown>> = (
  thread: Thread<TState>,
  message: Message,
  channel: Channel<TState>,
  context?: MessageContext
) => void | Promise<void>;

/**
 * Handler for messages that reach pattern routing.
 *
 * `chat.onNewMessage(handler)` receives every message that reaches this route,
 * including messages without text. Use `chat.onNewMessage(pattern, handler)`
 * to match text or `chat.onNewMessage({ filter }, handler)` to check the
 * thread, message, or context. Handlers run sequentially in registration order.
 */
export type MessageHandler<TState = Record<string, unknown>> = (
  thread: Thread<TState>,
  message: Message,
  context?: MessageContext
) => void | Promise<void>;

/**
 * Handler for message edit/update events.
 *
 * Registered via `chat.onMessageUpdated(handler)`. Called when an adapter
 * receives a platform edit event and can provide the updated message.
 *
 * Message updates are lifecycle events: they do not route through
 * `onNewMessage`, `onNewMention`, or `onSubscribedMessage`, and they are not
 * subject to the concurrency strategies. There is no `MessageContext` here
 * because nothing coalesces edits, every edit dispatches on its own.
 *
 * The bot's own edits are filtered out, so post-and-edit streaming does not
 * call this handler back once per delta.
 *
 * `previousMessage` is the message as it read before the edit, present when
 * the platform sends it (Slack does). Use it to diff the change rather than
 * only seeing the result.
 */
export type MessageUpdatedHandler<TState = Record<string, unknown>> = (
  thread: Thread<TState>,
  message: Message,
  previousMessage?: Message
) => void | Promise<void>;

/**
 * Handler for messages in subscribed threads.
 *
 * Called for all messages in threads that have been subscribed via `thread.subscribe()`.
 * This includes:
 * - Follow-up messages from users
 * - Messages that @-mention the bot (check `message.isMention`)
 *
 * Does NOT fire for:
 * - The message that triggered the subscription (e.g., the initial @mention)
 * - Messages sent by the bot itself
 *
 * @example
 * ```typescript
 * chat.onSubscribedMessage(async (thread, message) => {
 *   // Handle all follow-up messages
 *   if (message.isMention) {
 *     // User @-mentioned us in a subscribed thread
 *   }
 *   await thread.post(`Got your message: ${message.text}`);
 * });
 * ```
 */
export type SubscribedMessageHandler<TState = Record<string, unknown>> = (
  thread: Thread<TState>,
  message: Message,
  context?: MessageContext
) => void | Promise<void>;

// =============================================================================
// Reactions / Emoji
// =============================================================================

/**
 * Well-known emoji that work across platforms (Slack and Google Chat).
 * These are normalized to a common format regardless of platform.
 */
export type WellKnownEmoji =
  // Reactions & Gestures
  | "thumbs_up"
  | "thumbs_down"
  | "clap"
  | "wave"
  | "pray"
  | "muscle"
  | "ok_hand"
  | "point_up"
  | "point_down"
  | "point_left"
  | "point_right"
  | "raised_hands"
  | "shrug"
  | "facepalm"
  // Emotions & Faces
  | "heart"
  | "smile"
  | "laugh"
  | "thinking"
  | "sad"
  | "cry"
  | "angry"
  | "love_eyes"
  | "cool"
  | "wink"
  | "surprised"
  | "worried"
  | "confused"
  | "neutral"
  | "sleeping"
  | "sick"
  | "mind_blown"
  | "relieved"
  | "grimace"
  | "rolling_eyes"
  | "hug"
  | "zany"
  // Status & Symbols
  | "check"
  | "x"
  | "question"
  | "exclamation"
  | "warning"
  | "stop"
  | "info"
  | "100"
  | "fire"
  | "star"
  | "sparkles"
  | "lightning"
  | "boom"
  | "eyes"
  // Status Indicators
  | "green_circle"
  | "yellow_circle"
  | "red_circle"
  | "blue_circle"
  | "white_circle"
  | "black_circle"
  // Objects & Tools
  | "rocket"
  | "party"
  | "confetti"
  | "balloon"
  | "gift"
  | "trophy"
  | "medal"
  | "lightbulb"
  | "gear"
  | "wrench"
  | "hammer"
  | "bug"
  | "link"
  | "lock"
  | "unlock"
  | "key"
  | "pin"
  | "memo"
  | "clipboard"
  | "calendar"
  | "clock"
  | "hourglass"
  | "bell"
  | "megaphone"
  | "speech_bubble"
  | "email"
  | "inbox"
  | "outbox"
  | "package"
  | "folder"
  | "file"
  | "chart_up"
  | "chart_down"
  | "coffee"
  | "pizza"
  | "beer"
  // Arrows & Directions
  | "arrow_up"
  | "arrow_down"
  | "arrow_left"
  | "arrow_right"
  | "refresh"
  // Nature & Weather
  | "sun"
  | "cloud"
  | "rain"
  | "snow"
  | "rainbow";

/**
 * Platform-specific emoji formats for a single emoji.
 */
export interface EmojiFormats {
  /** Google Chat unicode emoji, e.g., "👍", "❤️" */
  gchat: string | string[];
  /** Slack emoji name (without colons), e.g., "+1", "heart" */
  slack: string | string[];
}

/**
 * Emoji map type - can be extended by users to add custom emoji.
 *
 * @example
 * ```typescript
 * // Extend with custom emoji
 * declare module "chat" {
 *   interface CustomEmojiMap {
 *     "custom_emoji": EmojiFormats;
 *   }
 * }
 *
 * const myEmojiMap: EmojiMapConfig = {
 *   custom_emoji: { slack: "custom", gchat: "🎯" },
 * };
 * ```
 */
// biome-ignore lint/suspicious/noEmptyInterface: Required for TypeScript module augmentation
export interface CustomEmojiMap {}

/**
 * Full emoji type including well-known and custom emoji.
 */
export type Emoji = WellKnownEmoji | keyof CustomEmojiMap;

/**
 * Configuration for emoji mapping.
 */
export type EmojiMapConfig = Partial<Record<Emoji, EmojiFormats>>;

/**
 * Immutable emoji value object with object identity.
 *
 * These objects are singletons - the same emoji name always returns
 * the same frozen object instance, enabling `===` comparison.
 *
 * @example
 * ```typescript
 * // Object identity comparison works
 * if (event.emoji === emoji.thumbs_up) {
 *   console.log("User gave a thumbs up!");
 * }
 *
 * // Works in template strings via toString()
 * await thread.post(`${emoji.thumbs_up} Great job!`);
 * ```
 */
export interface EmojiValue {
  /** The normalized emoji name (e.g., "thumbs_up") */
  readonly name: string;
  /** Returns the placeholder string (for JSON.stringify) */
  toJSON(): string;
  /** Returns the placeholder string for message formatting */
  toString(): string;
}

/**
 * Reaction event fired when a user adds or removes a reaction.
 */
export interface ReactionEvent<TRawMessage = unknown> {
  /** The adapter that received the event */
  adapter: Adapter;
  /** Whether the reaction was added (true) or removed (false) */
  added: boolean;
  /** The normalized emoji as an EmojiValue singleton (enables `===` comparison) */
  emoji: EmojiValue;
  /** The message that was reacted to (if available) */
  message?: Message<TRawMessage>;
  /** The message ID that was reacted to */
  messageId: string;
  /** Platform-specific raw event data */
  raw: unknown;
  /** The raw platform-specific emoji (e.g., "+1" for Slack, "👍" for GChat) */
  rawEmoji: string;
  /**
   * The thread where the reaction occurred.
   * Use this to post replies or check subscription status.
   *
   * @example
   * ```typescript
   * chat.onReaction([emoji.thumbs_up], async (event) => {
   *   await event.thread.post(`Thanks for the ${event.emoji}!`);
   * });
   * ```
   */
  thread: Thread<TRawMessage>;
  /** The thread ID */
  threadId: string;
  /** The user who added/removed the reaction */
  user: Author;
}

/**
 * Handler for reaction events.
 *
 * @example
 * ```typescript
 * // Handle specific emoji
 * chat.onReaction(["thumbs_up", "heart"], async (event) => {
 *   console.log(`${event.user.userName} ${event.added ? "added" : "removed"} ${event.emoji}`);
 * });
 *
 * // Handle all reactions
 * chat.onReaction(async (event) => {
 *   // ...
 * });
 * ```
 */
export type ReactionHandler = (event: ReactionEvent) => void | Promise<void>;

/**
 * Message delete event fired when a platform reports that a message was
 * deleted. The deleted message body is usually unavailable; adapters include
 * `previousMessage` when the platform supplied enough data to parse it.
 */
export interface MessageDeletedEvent<TRawMessage = unknown> {
  /** The adapter that received the event */
  adapter: Adapter;
  /** Platform/channel identifier from the adapter event */
  channelId: string;
  /** When the delete event happened, if supplied by the platform */
  deletedAt?: Date;
  /** The deleted platform-native message ID */
  messageId: string;
  /** Adapter name, e.g. "slack" */
  platform: string;
  /** Previous message snapshot, if supplied by the platform */
  previousMessage?: Message<TRawMessage>;
  /** Platform-specific raw delete event */
  raw: unknown;
  /** Thread containing the deleted message */
  threadId: string;
}

/**
 * Handler for message delete events.
 *
 * Registered via `chat.onMessageDeleted(handler)`. This is a lifecycle event
 * and does not route through normal message handlers.
 *
 * Unlike every other handler this receives an event rather than
 * `(thread, message)`. A delete has no message: platforms usually report only
 * the id of what was removed, and `previousMessage` is best-effort. Handing
 * over a `Thread` built from nothing would imply context that is not there.
 * Call `chat.thread(event.threadId)` when you need one, for example to post a
 * notice in the conversation the message was removed from.
 */
export type MessageDeletedHandler = (
  event: MessageDeletedEvent
) => void | Promise<void>;

// =============================================================================
// Action Events (Button Clicks)
// =============================================================================

/**
 * Action event fired when a user clicks a button in a card.
 *
 * @example
 * ```typescript
 * chat.onAction("approve", async (event) => {
 *   await event.thread.post(`Order ${event.value} approved by ${event.user.userName}`);
 * });
 * ```
 */
export interface ActionEvent<TRawMessage = unknown> {
  /** The action ID from the button (matches Button's `id` prop) */
  actionId: string;
  /** The adapter that received the event */
  adapter: Adapter;
  /** The message ID containing the card */
  messageId: string;
  /** Selected option values by multi-select or checkbox input ID. Cleared fields have an empty array. */
  multiValues?: Record<string, string[]>;
  /**
   * Open a modal/dialog form in response to this action.
   *
   * @param modal - The modal element to display (JSX or ModalElement)
   * @returns The view/dialog ID, or undefined if modals are not supported
   */
  openModal(
    modal: ModalElement | ChatElement
  ): Promise<{ viewId: string } | undefined>;
  /** Platform-specific raw event data */
  raw: unknown;
  /** The thread where the action occurred (null for view-based actions like home tab buttons) */
  thread: Thread<TRawMessage> | null;
  /** The thread ID */
  threadId: string;
  /** Trigger ID for opening modals (required by some platforms, may expire quickly) */
  triggerId?: string;
  /** User who clicked the button */
  user: Author;
  /** Optional value/payload from the button */
  value?: string;
  /**
   * Single-value inputs at the moment the action fired, keyed by input ID.
   * Absent when the platform supplies no populated single-value inputs.
   */
  values?: Record<string, string>;
}

/**
 * Handler for action events (button clicks in cards).
 *
 * @example
 * ```typescript
 * // Handle specific action
 * chat.onAction("approve", async (event) => {
 *   await event.thread.post("Approved!");
 * });
 *
 * // Handle multiple actions
 * chat.onAction(["approve", "reject"], async (event) => {
 *   if (event.actionId === "approve") {
 *     // ...
 *   }
 * });
 *
 * // Handle all actions (catch-all)
 * chat.onAction(async (event) => {
 *   console.log(`Action: ${event.actionId}`);
 * });
 * ```
 */
export type ActionHandler = (event: ActionEvent) => void | Promise<void>;

// =============================================================================
// Options Load Events
// =============================================================================

/**
 * Event emitted when an adapter needs dynamic options for an external select.
 */
export interface OptionsLoadEvent {
  /** The action ID of the select requesting options */
  actionId: string;
  /** The adapter that received this event */
  adapter: Adapter;
  /** The current user-entered query text */
  query: string;
  /** Raw platform-specific payload */
  raw: unknown;
  /** The user requesting options */
  user: Author;
}

export interface OptionsLoadGroup {
  label: string;
  options: SelectOptionElement[];
}

export type OptionsLoadResult = SelectOptionElement[] | OptionsLoadGroup[];

export type OptionsLoadHandler = (
  event: OptionsLoadEvent
) => OptionsLoadResult | Promise<OptionsLoadResult | undefined> | undefined;

// =============================================================================
// Modal Events (Form Submissions)
// =============================================================================

/**
 * Event emitted when a user submits a modal form.
 */
export interface ModalSubmitEvent<TRawMessage = unknown> {
  /** The adapter that received this event */
  adapter: Adapter;
  /** The callback ID specified when creating the modal */
  callbackId: string;
  /** Selected option values by multi-select or checkbox input ID. Cleared fields have an empty array. */
  multiValues?: Record<string, string[]>;
  /**
   * The private metadata string set when the modal was created.
   * Use this to pass arbitrary context (e.g., JSON) through the modal lifecycle.
   */
  privateMetadata?: string;
  /** Raw platform-specific payload */
  raw: unknown;
  /**
   * The channel where the modal was originally triggered from.
   * Available when the modal was opened via SlashCommandEvent.openModal().
   */
  relatedChannel?: Channel<Record<string, unknown>, TRawMessage>;
  /**
   * The message that contained the action which opened the modal.
   * Available when the modal was opened from a message action via ActionEvent.openModal().
   * This is a SentMessage with edit/delete capabilities.
   */
  relatedMessage?: SentMessage<TRawMessage>;
  /**
   * The thread where the modal was originally triggered from.
   * Available when the modal was opened via ActionEvent.openModal().
   */
  relatedThread?: Thread<Record<string, unknown>, TRawMessage>;
  /** The user who submitted the modal */
  user: Author;
  /** Single-value form fields keyed by input ID. See `multiValues` for arrays. */
  values: Record<string, string>;
  /** Platform-specific view/dialog ID */
  viewId: string;
}

/**
 * Event emitted when a user closes/cancels a modal (requires notifyOnClose).
 */
export interface ModalCloseEvent<TRawMessage = unknown> {
  /** The adapter that received this event */
  adapter: Adapter;
  /** The callback ID specified when creating the modal */
  callbackId: string;
  /**
   * The private metadata string set when the modal was created.
   * Use this to pass arbitrary context (e.g., JSON) through the modal lifecycle.
   */
  privateMetadata?: string;
  /** Raw platform-specific payload */
  raw: unknown;
  /**
   * The channel where the modal was originally triggered from.
   * Available when the modal was opened via SlashCommandEvent.openModal().
   */
  relatedChannel?: Channel<Record<string, unknown>, TRawMessage>;
  /**
   * The message that contained the action which opened the modal.
   * Available when the modal was opened from a message action via ActionEvent.openModal().
   * This is a SentMessage with edit/delete capabilities.
   */
  relatedMessage?: SentMessage<TRawMessage>;
  /**
   * The thread where the modal was originally triggered from.
   * Available when the modal was opened via ActionEvent.openModal().
   */
  relatedThread?: Thread<Record<string, unknown>, TRawMessage>;
  /** The user who closed the modal */
  user: Author;
  /** Platform-specific view/dialog ID */
  viewId: string;
}

export interface ModalErrorsResponse {
  action: "errors";
  errors: Record<string, string>;
}

export interface ModalUpdateResponse {
  action: "update";
  modal: import("./modals").ModalElement;
}

export interface ModalPushResponse {
  action: "push";
  modal: import("./modals").ModalElement;
}

export interface ModalCloseResponse {
  action: "close";
}

export interface ModalClearResponse {
  action: "clear";
}

export type ModalResponse =
  | ModalCloseResponse
  | ModalClearResponse
  | ModalErrorsResponse
  | ModalUpdateResponse
  | ModalPushResponse;

export type ModalSubmitHandler = (
  event: ModalSubmitEvent
  // biome-ignore lint/suspicious/noConfusingVoidType: void is needed for sync handlers that return nothing
) => void | Promise<ModalResponse | void | undefined>;

export type ModalCloseHandler = (
  event: ModalCloseEvent
) => void | Promise<void>;

// =============================================================================
// Slash Command Events
// =============================================================================

/**
 * Event emitted when a user invokes a slash command.
 *
 * Slash commands are triggered when a user types `/command` in the message composer.
 * The event provides access to the channel where the command was invoked, allowing
 * you to post responses using standard SDK methods.
 *
 * @example
 * ```typescript
 * chat.onSlashCommand("/help", async (event) => {
 *   // Post visible to everyone in the channel
 *   await event.channel.post("Here are the available commands...");
 * });
 *
 * chat.onSlashCommand("/secret", async (event) => {
 *   // Post ephemeral (only the invoking user sees it)
 *   await event.channel.postEphemeral(
 *     event.user,
 *     "This is just for you!",
 *     { fallbackToDM: false }
 *   );
 * });
 *
 * chat.onSlashCommand("/feedback", async (event) => {
 *   // Open a modal
 *   await event.openModal({
 *     type: "modal",
 *     callbackId: "feedback_modal",
 *     title: "Submit Feedback",
 *     children: [{ type: "text_input", id: "feedback", label: "Your feedback" }],
 *   });
 * });
 * ```
 */
export interface SlashCommandEvent<TState = Record<string, unknown>> {
  /** The adapter that received this event */
  adapter: Adapter;

  /** The channel where the command was invoked */
  channel: Channel<TState>;
  /** The slash command name (e.g., "/help") */
  command: string;

  /**
   * Open a modal/dialog form in response to this slash command.
   *
   * @param modal - The modal element to display (JSX or ModalElement)
   * @returns The view/dialog ID, or undefined if modals are not supported
   */
  openModal(
    modal: ModalElement | ChatElement
  ): Promise<{ viewId: string } | undefined>;

  /** Platform-specific raw payload */
  raw: unknown;

  /** Arguments text after the command (e.g., "topic search" from "/help topic search") */
  text: string;

  /** Trigger ID for opening modals (time-limited, typically ~3 seconds) */
  triggerId?: string;

  /** The user who invoked the command */
  user: Author;
}

/**
 * Handler for slash command events.
 *
 * @example
 * ```typescript
 * // Handle a specific command
 * chat.onSlashCommand("/status", async (event) => {
 *   await event.channel.post("All systems operational!");
 * });
 *
 * // Handle multiple commands
 * chat.onSlashCommand(["/help", "/info"], async (event) => {
 *   await event.channel.post(`You invoked ${event.command}`);
 * });
 *
 * // Catch-all handler
 * chat.onSlashCommand(async (event) => {
 *   console.log(`Command: ${event.command}, Args: ${event.text}`);
 * });
 * ```
 */
export type SlashCommandHandler<TState = Record<string, unknown>> = (
  event: SlashCommandEvent<TState>
) => void | Promise<void>;

// =============================================================================
// Assistant Events (Slack Assistants API / AI Apps)
// =============================================================================

export interface AgentSessionStoppedEvent {
  adapter: Adapter;
  channelId: string;
  streamingMessageTs: string[];
  threadId: string;
  threadTs: string;
  userId: string;
}

export type AgentSessionStoppedHandler = (
  event: AgentSessionStoppedEvent
) => void | Promise<void>;

export interface AgentSessionTitleChangedEvent {
  adapter: Adapter;
  channelId: string;
  previousTitle?: string;
  threadId: string;
  threadTs: string;
  title: string;
  userId: string;
}

export type AgentSessionTitleChangedHandler = (
  event: AgentSessionTitleChangedEvent
) => void | Promise<void>;

export interface AssistantThreadStartedEvent {
  adapter: Adapter;
  channelId: string;
  context: {
    channelId?: string;
    teamId?: string;
    enterpriseId?: string;
    threadEntryPoint?: string;
    forceSearch?: boolean;
  };
  threadId: string;
  threadTs: string;
  userId: string;
}

export type AssistantThreadStartedHandler = (
  event: AssistantThreadStartedEvent
) => void | Promise<void>;

export interface AssistantContextChangedEvent {
  adapter: Adapter;
  channelId: string;
  context: {
    channelId?: string;
    teamId?: string;
    enterpriseId?: string;
    threadEntryPoint?: string;
    forceSearch?: boolean;
  };
  threadId: string;
  threadTs: string;
  userId: string;
}

export type AssistantContextChangedHandler = (
  event: AssistantContextChangedEvent
) => void | Promise<void>;

export interface AppHomeOpenedEvent {
  adapter: Adapter;
  channelId: string;
  /** Folded active-view context (agent_view only); omitted otherwise. */
  entities?: AppContextEntity[];
  /**
   * The opened tab as reported by the platform (Slack: "home" or "messages").
   * Under agent_view the event fires for every tab, so use this to distinguish
   * a Home-tab open from the Messages-tab DM-open signal.
   */
  tab?: string;
  userId: string;
}

export type AppHomeOpenedHandler = (
  event: AppHomeOpenedEvent
) => void | Promise<void>;

export interface AppContextEntityBase {
  enterpriseId?: string;
  teamId?: string;
}

export interface AppContextChannelEntity extends AppContextEntityBase {
  channelId: string;
  kind: "channel";
}

export interface AppContextCanvasEntity extends AppContextEntityBase {
  canvasId: string;
  kind: "canvas";
}

export interface AppContextListEntity extends AppContextEntityBase {
  kind: "list";
  listId: string;
}

export interface AppContextMessageEntity extends AppContextEntityBase {
  channelId: string;
  kind: "message";
  messageTs: string;
}

export interface AppContextUnknownEntity extends AppContextEntityBase {
  kind: "unknown";
  type: string;
  value: unknown;
}

export type AppContextEntity =
  | AppContextChannelEntity
  | AppContextCanvasEntity
  | AppContextListEntity
  | AppContextMessageEntity
  | AppContextUnknownEntity;

/** Reports what the user is currently viewing (Slack `app_context_changed`, agent_view only). */
export interface AppContextChangedEvent {
  adapter: Adapter;
  /** The agent conversation channel. */
  channelId: string;
  /** Entities the user is viewing, ordered by relevance. Empty when Slack sends `context: {}`. */
  entities: AppContextEntity[];
  /** Platform-specific raw payload (escape hatch). */
  raw: unknown;
  /** The user whose active view changed. */
  userId: string;
}

export type AppContextChangedHandler = (
  event: AppContextChangedEvent
) => void | Promise<void>;

/**
 * Installation lifecycle action. `add-upgrade` and `remove-upgrade` are sent
 * when an app upgrade adds or removes the bot from its manifest, respectively.
 */
export type InstallationAction =
  | "add"
  | "add-upgrade"
  | "remove"
  | "remove-upgrade";

/**
 * Installation lifecycle metadata. Currently emitted by the Teams adapter, and
 * by the Slack adapter for uninstalls.
 */
export interface InstallationEvent {
  action: InstallationAction;
  adapter: Adapter;
  /**
   * Normalized Chat destination for the installation location, usable with
   * `bot.channel(channelId)` and safe to persist for later proactive sends.
   * Absent only when the platform supplied no way to reach the conversation.
   */
  channelId?: string;
  /**
   * Platform ID identifying the installation location. Teams sends the
   * conversation ID. Slack sends the installation key, the `team_id` or the
   * `enterprise_id` for org-wide installs, which is not a channel.
   */
  conversationId: string;
  /** Platform activity ID, useful for application-level idempotency. */
  id: string;
  locale?: string;
  raw: unknown;
  /**
   * Organization the installation belongs to: the Microsoft Entra tenant ID
   * on Teams, or the Enterprise Grid `enterprise_id` on Slack.
   */
  tenantId?: string;
  /** Actor who installed or removed the bot, distinct from the bot itself. */
  userId?: string;
}

export interface InstalledEvent extends InstallationEvent {
  action: "add" | "add-upgrade";
}

export interface UninstalledEvent extends InstallationEvent {
  action: "remove" | "remove-upgrade";
}

export type InstalledHandler = (event: InstalledEvent) => void | Promise<void>;
export type UninstalledHandler = (
  event: UninstalledEvent
) => void | Promise<void>;

export interface MemberJoinedChannelEvent {
  adapter: Adapter;
  channelId: string;
  inviterId?: string;
  userId: string;
}

export type MemberJoinedChannelHandler = (
  event: MemberJoinedChannelEvent
) => void | Promise<void>;

// =============================================================================
// History API (unified message/transcript history)
// =============================================================================

/**
 * Configuration for cross-platform per-user history.
 * Replaces the top-level `transcripts` config field.
 *
 * Set {@link UserHistoryConfig.identity} here, or continue using the
 * deprecated top-level {@link ChatConfig.identity} during migration.
 */
export interface UserHistoryConfig {
  /**
   * Resolves a stable cross-platform user key from inbound messages.
   * Preferred location for the identity resolver when using `history.user`.
   * If omitted, {@link ChatConfig.identity} is used as a migration fallback.
   * One of the two must be set when user history is enabled.
   */
  identity?: IdentityResolver;
  /** Hard cap; older entries evicted on append. Default 200. Set false for no cap. */
  maxPerUser?: number | false;
  /**
   * Default retention applied as the list TTL. Refreshed on every append.
   * Omit for no expiry.
   */
  retention?: number | DurationString;
  /** Persist `formatted` (mdast AST). Default false. */
  storeFormatted?: boolean;
}

/**
 * Unified history configuration block. Supersedes the individual
 * `transcripts`, `threadHistory`, and `messageHistory` fields on {@link ChatConfig}.
 */
export interface HistoryConfig {
  /**
   * Per-thread message history backfill.
   * Used by adapters that set `persistThreadHistory: true` (e.g. WhatsApp, and
   * Telegram by default).
   * Replaces the top-level `threadHistory` / `messageHistory` config fields.
   */
  thread?: {
    /** Maximum messages to store per thread (default: 100) */
    maxMessages?: number;
    /**
     * Store each message's `formatted` tree (default: true). Set to `false`
     * to store a single text node holding the message's `text` instead, which
     * keeps stored history close to the size of the text.
     */
    storeFormatted?: boolean;
    /** TTL for cached history in milliseconds (default: 7 days) */
    ttlMs?: number;
  };
  /**
   * Cross-platform per-user message persistence.
   * Replaces the top-level `transcripts` config field.
   * Requires an identity resolver via {@link UserHistoryConfig.identity}
   * (preferred) or the deprecated top-level {@link ChatConfig.identity}.
   */
  user?: UserHistoryConfig;
}

/**
 * Per-user history sub-API.
 * Identical in shape to {@link TranscriptsApi} — this alias lets consumers
 * reference it through the unified `HistoryApi` interface without importing
 * `TranscriptsApi` directly.
 */
export type UserHistoryApi = TranscriptsApi;

/**
 * Per-thread message history sub-API.
 * Provides message listing and collection for a single thread.
 */
export interface ThreadHistoryApi {
  /**
   * Append a message to the local SDK-side thread history cache.
   * Only relevant for adapters with `persistThreadHistory: true`.
   */
  append(threadId: string, message: Message): Promise<void>;
  /**
   * Async generator that yields all messages in chronological order,
   * handling pagination automatically.
   */
  collect(
    threadId: string,
    options?: { limit?: number }
  ): AsyncIterable<Message>;
  /**
   * Fetch a single page of messages from a thread.
   * Delegates to the adapter's `fetchMessages`; adapters that persist
   * history in the SDK-side store (`persistThreadHistory`) fall back to
   * that cache when the platform returns nothing.
   * @throws if the adapter embedded in the thread ID is not registered
   */
  list(threadId: string, options?: FetchOptions): Promise<FetchResult>;
}

/**
 * Per-channel history sub-API.
 * Provides access to channel-level messages and thread listings.
 */
export interface ChannelHistoryApi {
  /**
   * Fetch top-level messages in a channel (not thread replies).
   * Delegates to `adapter.fetchChannelMessages` when available. Adapters
   * that persist history in the SDK-side store (`persistThreadHistory`)
   * are served from the channel-keyed cache instead.
   * @throws if the adapter for the channel ID is not registered, or does
   * not support fetching channel messages
   */
  listMessages(channelId: string, options?: FetchOptions): Promise<FetchResult>;
  /**
   * List threads in a channel.
   * Delegates to `adapter.listThreads`.
   * @throws if the adapter does not support thread listing
   */
  listThreads(
    channelId: string,
    options?: ListThreadsOptions
  ): Promise<ListThreadsResult>;
  /**
   * Convenience: list threads and fetch messages for each in parallel.
   * Fetches up to `maxThreads` (default 5) threads, then `messagesPerThread`
   * messages per thread.
   */
  listThreadsWithMessages(
    channelId: string,
    options?: {
      cursor?: string;
      messagesPerThread?: number;
      maxThreads?: number;
    }
  ): Promise<{
    nextCursor?: string;
    threads: Array<{ threadId: string; messages: Message[] }>;
  }>;
}

/**
 * Unified History API available on every Chat instance.
 *
 * - `history.user`    — cross-platform per-user transcript store (throws if not configured)
 * - `history.thread`  — per-thread message listing (always available)
 * - `history.channel` — channel-level messages and thread listings (always available;
 *   individual methods throw when the adapter does not support them)
 */
export interface HistoryApi {
  /**
   * Per-channel history operations.
   * Individual methods throw when the adapter does not implement them.
   */
  readonly channel: ChannelHistoryApi;
  /**
   * Per-thread message history.
   * Always available — delegates to the adapter's `fetchMessages`.
   */
  readonly thread: ThreadHistoryApi;
  /**
   * Cross-platform per-user transcript store.
   * Throws if `history.user` (or legacy `transcripts`) is not configured.
   */
  readonly user: UserHistoryApi;
}

// =============================================================================
// Transcripts API (cross-platform per-user message persistence)
// =============================================================================

/**
 * Resolves a stable, cross-platform user key from an inbound message context.
 *
 * Return `null` to skip persistence for this event (unknown user, system
 * message, or the bot itself). The SDK fails loudly rather than silently
 * falling back to a platform-specific ID.
 */
export type IdentityResolver = (
  context: IdentityContext
) => string | null | Promise<string | null>;

export interface IdentityContext {
  /** Adapter name (e.g. "slack", "discord"). */
  adapter: string;
  author: Author;
  message: Message;
}

/**
 * Role tag on a stored message.
 *
 * - `user`: produced by the resolved end-user
 * - `assistant`: produced by this bot
 * - `system`: SDK-injected marker (handoff, summary). Adapters never produce it.
 */
export type TranscriptRole = "user" | "assistant" | "system";

/**
 * @deprecated Use {@link HistoryEntry} instead.
 */
export interface TranscriptEntry {
  /** mdast AST. Only present when `transcripts.storeFormatted` is true. */
  formatted?: FormattedContent;
  /**
   * UUID assigned by the SDK at append time. Opaque — not lexicographically
   * sortable. Entries are returned by `list()` in append order (the underlying
   * list semantics of `state.appendToList`); use `timestamp` to reason about
   * ordering across stores.
   */
  id: string;
  /** Originating adapter name. */
  platform: string;
  /** Platform-native message ID, when known. */
  platformMessageId?: string;
  role: TranscriptRole;
  /** Plain-text body — canonical field for prompt building. */
  text: string;
  /** Originating thread ID. */
  threadId: string;
  /** ms-since-epoch, set at append time on the SDK side. */
  timestamp: number;
  /** Cross-platform user key from the IdentityResolver. */
  userKey: string;
}

/**
 * Canonical name for a user-scoped history entry returned by
 * {@link UserHistoryApi.append} and {@link UserHistoryApi.list}.
 */
export type HistoryEntry = TranscriptEntry;

/** User-scoped history entry alias — identical to {@link HistoryEntry}. */
export type UserHistoryEntry = HistoryEntry;

/** Duration shorthand: e.g. `"7d"`, `"30m"`, `"2h"`, `"45s"`. */
export type DurationString = `${number}${"s" | "m" | "h" | "d"}`;

export interface TranscriptsConfig {
  /** Hard cap; older messages evicted on append. Default 200. Set false for no cap. */
  maxPerUser?: number | false;
  /**
   * Default retention applied as the list TTL. Refreshed on every append
   * (matches `appendToList` semantics). Omit for no expiry.
   */
  retention?: number | DurationString;
  /** Persist `formatted` (mdast). Default false to keep storage small. */
  storeFormatted?: boolean;
}

/**
 * Input shape for appending a non-Message (e.g. an assistant reply you
 * just posted via `thread.post()`).
 */
export interface AppendInput {
  formatted?: FormattedContent;
  platformMessageId?: string;
  role: TranscriptRole;
  text: string;
}

export interface AppendOptions {
  /**
   * Required when appending an `AppendInput` (assistant/system role) — the
   * SDK has no Message instance from which to read the resolved key.
   *
   * Ignored when appending a Message; the Message's own `userKey` is used.
   */
  userKey?: string;
}

export interface ListQuery {
  /** Newest N kept (still returned in chronological order). Default 50. */
  limit?: number;
  /** Filter to a subset of adapter names. */
  platforms?: string[];
  /** Filter to specific roles. Default: all. */
  roles?: TranscriptRole[];
  /** Filter to a single thread. */
  threadId?: string;
  userKey: string;
}

/**
 * Target for {@link TranscriptsApi.delete}. Wipes every stored message under
 * the given user key.
 */
export interface DeleteTarget {
  userKey: string;
}

/** Query shape for {@link TranscriptsApi.count}. */
export interface CountQuery {
  userKey: string;
}

/**
 * Cross-platform per-user message store.
 *
 * Distinct from the existing per-thread `threadHistory` config (which exists
 * to backfill thread context for adapters that lack server-side history APIs).
 * The Transcripts API is keyed by a resolved cross-platform user key and is
 * intended for transcript-style use cases (LLM context building, audit).
 */
export interface TranscriptsApi {
  /**
   * Persist a Message (or AppendInput) under the user key.
   *
   * - For Message: `userKey` is read from the Message instance (set by the
   *   SDK during inbound dispatch via the configured IdentityResolver).
   *   No-op if the Message has no `userKey` (resolver returned null).
   * - For AppendInput: `options.userKey` is required.
   */
  append<TState = Record<string, unknown>, TRawMessage = unknown>(
    thread: Postable<TState, TRawMessage>,
    message: Message | AppendInput,
    options?: AppendOptions
  ): Promise<TranscriptEntry | null>;

  /** Total stored count for a user key. */
  count(query: CountQuery): Promise<number>;

  /** GDPR / DSR delete — wipes every stored message under the user key. */
  delete(target: DeleteTarget): Promise<{ deleted: number }>;

  /**
   * Returns the most recent entries in chronological order (oldest first),
   * capped at `query.limit` (default 50).
   *
   * Pagination is intentionally not supported — the store keeps at most
   * `transcripts.maxPerUser` entries per user. To widen the window, raise
   * `maxPerUser`; to fetch a different slice, narrow with `threadId` /
   * `platforms` / `roles`.
   */
  list(query: ListQuery): Promise<TranscriptEntry[]>;
}
