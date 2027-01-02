import { randomUUID } from "node:crypto";
import {
  createCallbackReceipt,
  decodeCallbackValue,
  postToCallbackUrl,
  resolveCallbackUrl,
  restoreCallbackToken,
} from "./callback-url";
import { CancellationScopes, turnAbortReason } from "./cancellation-scopes";
import { ChannelImpl, type SerializedChannel } from "./channel";
import {
  getChatSingleton,
  hasChatSingleton,
  setChatSingleton,
} from "./chat-singleton";
import {
  claimTracedDelivery,
  type Delivery,
  runAsOwnDelivery,
  runInConversation,
  runInTracedDelivery,
} from "./context";
import { HistoryApiImpl } from "./history";
import { persistsHistory } from "./history/resolve-adapter";
import { isJSX, toModalElement } from "./jsx-runtime";
import { textMentionsBot } from "./mention";
import { Message, type SerializedMessage, setMessageAdapter } from "./message";
import type { ModalElement } from "./modals";
import { createReviver } from "./reviver";
import {
  type ChatTelemetry,
  type ChatTelemetryEvent,
  runDetached,
  traceOperation,
} from "./telemetry";
import { type SerializedThread, ThreadImpl } from "./thread";
import { ThreadHistoryCache } from "./thread-history";
import type {
  ActionEvent,
  ActionHandler,
  Adapter,
  AgentSessionStoppedEvent,
  AgentSessionStoppedHandler,
  AgentSessionTitleChangedEvent,
  AgentSessionTitleChangedHandler,
  AppContextChangedEvent,
  AppContextChangedHandler,
  AppHomeOpenedEvent,
  AppHomeOpenedHandler,
  AssistantContextChangedEvent,
  AssistantContextChangedHandler,
  AssistantThreadStartedEvent,
  AssistantThreadStartedHandler,
  Attachment,
  Author,
  Channel,
  ChatConfig,
  ChatInstance,
  ConcurrencyConfig,
  ConcurrencyStrategy,
  DirectMessageHandler,
  EmojiValue,
  FormattedContent,
  HistoryApi,
  IdentityResolver,
  InstallationEvent,
  InstalledEvent,
  InstalledHandler,
  LinkPreview,
  Lock,
  LockScope,
  Logger,
  LogLevel,
  MemberJoinedChannelEvent,
  MemberJoinedChannelHandler,
  MentionHandler,
  MessageContext,
  MessageDeletedEvent,
  MessageDeletedHandler,
  MessageFilter,
  MessageHandler,
  MessageHandlerOptions,
  MessageUpdatedHandler,
  ModalCloseEvent,
  ModalCloseHandler,
  ModalResponse,
  ModalSubmitEvent,
  ModalSubmitHandler,
  OptionsLoadEvent,
  OptionsLoadHandler,
  OptionsLoadResult,
  ReactionEvent,
  ReactionHandler,
  ReactionOptions,
  SentMessage,
  SlashCommandEvent,
  SlashCommandHandler,
  StateAdapter,
  SubscribedMessageHandler,
  Thread,
  TranscriptsApi,
  UninstalledEvent,
  UninstalledHandler,
  UserInfo,
  UserLookupOptions,
  WebhookOptions,
} from "./types";
import { ChatError, ConsoleLogger, LockError } from "./types";

const DEFAULT_LOCK_TTL_MS = 30_000; // 30 seconds
const DEFAULT_MAX_LOCK_LIFETIME_MS = 600_000; // 10 minutes
const ACTIVE_TURN_TTL_MS = 60 * 60 * 1000; // 1 hour
const ABORT_POLL_INTERVAL_MS = 250;

interface Initialization {
  attempt?: Promise<void>;
  /** Created once the state adapter connects. */
  initializedAdapters?: Set<string>;
}

/** Handle returned by startLockHeartbeat for the duration of a held lock. */
interface LockHeartbeat {
  /** True once this instance can no longer assume it still owns the lock. */
  isOwnershipLost: () => boolean;
  /** Stop renewing. Waits for any in-flight extend so it cannot land after release. */
  stop: () => Promise<void>;
}

interface HandlerFailure {
  error?: unknown;
}

type QueueDispatch = (
  threadId: string,
  message: Message,
  context?: MessageContext
) => Promise<void>;

function isQueuedStrategy(strategy: ConcurrencyStrategy) {
  return (
    strategy === "queue" || strategy === "debounce" || strategy === "burst"
  );
}

/** Promise-based sleep for debounce timing. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepUntilAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
const SLACK_USER_ID_REGEX = /^[UW][A-Z0-9]+$/;
const DISCORD_SNOWFLAKE_REGEX = /^\d{17,19}$/;
const LINEAR_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_REGEX = /^\d+$/;
/**
 * TTL for message deduplication entries. Must outlive the longest platform
 * redelivery window so a retried event still hits the dedupe entry from its
 * first processing — Slack's Events API retries up to ~5 minutes after the
 * original delivery.
 */
const DEDUPE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MODAL_CONTEXT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Callback URLs can carry bearer tokens (Workflow webhook URLs do), so logs
 * only get the origin.
 */
function callbackOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "[invalid URL]";
  }
}

function modalStaysOpen(response: ModalResponse | undefined): boolean {
  return (
    response?.action === "errors" ||
    response?.action === "update" ||
    response?.action === "push"
  );
}

/** Server-side stored modal context */
interface StoredModalContext {
  callbackUrl?: string;
  channel?: SerializedChannel;
  message?: SerializedMessage;
  thread?: SerializedThread;
}

interface MessageRegistration<TState> {
  filter?: MessageFilter<TState>;
  handler: MessageHandler<TState>;
  pattern?: RegExp;
}

function patternLabel<TState>({
  pattern,
  filter,
}: MessageRegistration<TState>) {
  return pattern?.toString() ?? (filter ? "filtered" : "unfiltered");
}

/** Filter can be EmojiValue objects, emoji names, or raw emoji formats */
type EmojiFilter = EmojiValue | string;

interface ReactionPattern {
  /** If specified, only these emoji trigger the handler. Empty means all emoji. */
  emoji: EmojiFilter[];
  handler: ReactionHandler;
}

interface ActionPattern {
  /** If specified, only these action IDs trigger the handler. Empty means all actions. */
  actionIds: string[];
  handler: ActionHandler;
}

interface OptionsLoadPattern {
  /** If specified, only these action IDs trigger the handler. Empty means all selects. */
  actionIds: string[];
  handler: OptionsLoadHandler;
}

interface ModalSubmitPattern {
  callbackIds: string[];
  handler: ModalSubmitHandler;
}

interface ModalClosePattern {
  callbackIds: string[];
  handler: ModalCloseHandler;
}

interface SlashCommandPattern<TState = Record<string, unknown>> {
  /** If specified, only these commands trigger the handler. Empty means all commands. */
  commands: string[];
  handler: SlashCommandHandler<TState>;
}

/**
 * Type-safe webhook handler that is available for each adapter.
 */
export type WebhookHandler = (
  request: Request,
  options?: WebhookOptions
) => Promise<Response>;

/**
 * Creates a type-safe webhooks object based on the adapter names.
 */
type Webhooks<TAdapters extends Record<string, Adapter>> = {
  [K in keyof TAdapters]: WebhookHandler;
};

/**
 * Main Chat class with type-safe adapter inference and custom thread state.
 *
 * @template TAdapters - Map of adapter names to Adapter instances
 * @template TState - Custom state type stored per-thread (default: Record<string, unknown>)
 *
 * @example
 * // Define custom thread state type
 * interface MyThreadState {
 *   aiMode?: boolean;
 *   userName?: string;
 * }
 *
 * const chat = new Chat<typeof adapters, MyThreadState>({
 *   userName: "mybot",
 *   adapters: {
 *     slack: createSlackAdapter({ ... }),
 *     teams: createTeamsAdapter({ ... }),
 *   },
 *   state: createMemoryState(),
 * });
 *
 * // Type-safe thread state
 * chat.onNewMention(async (thread, message) => {
 *   await thread.setState({ aiMode: true });
 *   const state = await thread.state; // Type: MyThreadState | null
 * });
 */
export class Chat<
  TAdapters extends Record<string, Adapter> = Record<string, Adapter>,
  TState = Record<string, unknown>,
> implements ChatInstance
{
  /**
   * Register this Chat instance as the global singleton.
   * Required for Thread deserialization via @workflow/serde.
   *
   * @example
   * ```typescript
   * const chat = new Chat({ ... });
   * chat.registerSingleton();
   *
   * // Now threads can be deserialized without passing chat explicitly
   * const thread = ThreadImpl.fromJSON(serializedThread);
   * ```
   */
  registerSingleton(): this {
    setChatSingleton(this);
    return this;
  }

  /**
   * Cross-platform per-user transcript store.
   *
   * @deprecated Use {@link Chat.history}.user instead.
   *
   * Available only when `transcripts` is configured on the Chat instance
   * (and an `identity` resolver is set). Throws on access otherwise so
   * callers fail loudly rather than silently no-op'ing.
   */
  get transcripts(): TranscriptsApi {
    return this.history.user;
  }

  /**
   * Unified History API.
   *
   * - `history.user`    — cross-platform per-user transcript store (throws if not configured)
   * - `history.thread`  — per-thread message listing
   * - `history.channel` — channel-level messages and thread listings
   */
  get history(): HistoryApi {
    return this._history;
  }

  /**
   * Get the registered singleton Chat instance.
   * Throws if no singleton has been registered.
   */
  static getSingleton(): Chat {
    return getChatSingleton() as Chat;
  }

  /**
   * Check if a singleton has been registered.
   */
  static hasSingleton(): boolean {
    return hasChatSingleton();
  }

  private readonly adapters: Map<string, Adapter>;
  private readonly _stateAdapter: StateAdapter;
  private readonly userName: string;
  private readonly logger: Logger;
  readonly telemetry?: ChatTelemetry;
  private readonly _streamingUpdateIntervalMs: number;
  private readonly _fallbackStreamingPlaceholderText: string | null | undefined;
  private readonly _dedupeTtlMs: number;
  private readonly _onLockConflict: ChatConfig["onLockConflict"];
  private readonly _threadHistory: ThreadHistoryCache;
  private readonly _identity: IdentityResolver | undefined;
  private readonly _history: HistoryApiImpl;
  private readonly _concurrencyStrategy: ConcurrencyStrategy;
  private readonly _concurrencyConfig: Required<
    Omit<ConcurrencyConfig, "strategy">
  >;
  private readonly _concurrentSlots = new Map<
    string,
    { inFlight: number; waiters: Array<() => void> }
  >();
  private readonly _lockScope: ChatConfig["lockScope"];

  private readonly mentionHandlers: MessageRegistration<TState>[] = [];
  private readonly directMessageHandlers: MessageRegistration<TState>[] = [];
  private readonly messagePatterns: MessageRegistration<TState>[] = [];
  private readonly messageUpdatedHandlers: MessageUpdatedHandler<TState>[] = [];
  private readonly messageDeletedHandlers: MessageDeletedHandler[] = [];
  private readonly subscribedMessageHandlers: MessageRegistration<TState>[] =
    [];
  private readonly reactionHandlers: ReactionPattern[] = [];
  private readonly actionHandlers: ActionPattern[] = [];
  private readonly optionsLoadHandlers: OptionsLoadPattern[] = [];
  private readonly modalSubmitHandlers: ModalSubmitPattern[] = [];
  private readonly modalCloseHandlers: ModalClosePattern[] = [];
  private readonly slashCommandHandlers: SlashCommandPattern<TState>[] = [];
  private readonly assistantThreadStartedHandlers: AssistantThreadStartedHandler[] =
    [];
  private readonly assistantContextChangedHandlers: AssistantContextChangedHandler[] =
    [];
  private readonly agentSessionStoppedHandlers: AgentSessionStoppedHandler[] =
    [];
  private readonly agentSessionTitleChangedHandlers: AgentSessionTitleChangedHandler[] =
    [];
  private readonly appHomeOpenedHandlers: AppHomeOpenedHandler[] = [];
  private readonly appContextChangedHandlers: AppContextChangedHandler[] = [];
  private readonly installedHandlers: InstalledHandler[] = [];
  private readonly uninstalledHandlers: UninstalledHandler[] = [];
  private readonly memberJoinedChannelHandlers: MemberJoinedChannelHandler[] =
    [];
  private readonly cancellationScopes: CancellationScopes;
  private readonly activeTurnControllers = new Map<
    string,
    Map<string, AbortController>
  >();

  private initialization: Initialization = {};

  /**
   * Type-safe webhook handlers keyed by adapter name.
   * @example
   * chat.webhooks.slack(request, { waitUntil });
   */
  readonly webhooks: Webhooks<TAdapters>;

  constructor(config: ChatConfig<TAdapters>) {
    this.userName = config.userName;
    this.telemetry = config.telemetry;
    this._stateAdapter = config.state;
    this.cancellationScopes = new CancellationScopes(config.state);
    this.adapters = new Map();
    this._streamingUpdateIntervalMs = config.streamingUpdateIntervalMs ?? 500;
    this._fallbackStreamingPlaceholderText =
      config.fallbackStreamingPlaceholderText;
    this._dedupeTtlMs = config.dedupeTtlMs ?? DEDUPE_TTL_MS;
    this._onLockConflict = config.onLockConflict;
    this._lockScope = config.lockScope;

    // Initialize logger first so concurrency parsing can warn on misconfig
    if (typeof config.logger === "string") {
      this.logger = new ConsoleLogger(config.logger as LogLevel);
    } else {
      this.logger = config.logger || new ConsoleLogger("info");
    }

    // Parse concurrency config — new `concurrency` option takes precedence over deprecated `onLockConflict`
    const concurrency = config.concurrency;
    if (concurrency) {
      if (typeof concurrency === "string") {
        this._concurrencyStrategy = concurrency;
        this._concurrencyConfig = {
          debounceMs: 1500,
          maxConcurrent: Number.POSITIVE_INFINITY,
          maxLockLifetimeMs: DEFAULT_MAX_LOCK_LIFETIME_MS,
          maxQueueSize: 10,
          onQueueFull: "drop-oldest",
          queueEntryTtlMs: 90_000,
        };
      } else {
        if (
          concurrency.maxConcurrent !== undefined &&
          concurrency.maxConcurrent < 1
        ) {
          throw new Error(
            `concurrency.maxConcurrent must be >= 1 (got ${concurrency.maxConcurrent})`
          );
        }
        if (
          concurrency.maxConcurrent !== undefined &&
          concurrency.strategy !== "concurrent"
        ) {
          this.logger.warn(
            `concurrency.maxConcurrent has no effect when strategy is "${concurrency.strategy}" — it only applies to the "concurrent" strategy.`
          );
        }
        this._concurrencyStrategy = concurrency.strategy;
        this._concurrencyConfig = {
          debounceMs: concurrency.debounceMs ?? 1500,
          maxConcurrent:
            concurrency.strategy === "concurrent"
              ? (concurrency.maxConcurrent ?? Number.POSITIVE_INFINITY)
              : Number.POSITIVE_INFINITY,
          maxLockLifetimeMs:
            concurrency.maxLockLifetimeMs ?? DEFAULT_MAX_LOCK_LIFETIME_MS,
          maxQueueSize: concurrency.maxQueueSize ?? 10,
          onQueueFull: concurrency.onQueueFull ?? "drop-oldest",
          queueEntryTtlMs: concurrency.queueEntryTtlMs ?? 90_000,
        };
      }
    } else {
      this._concurrencyStrategy = "drop";
      this._concurrencyConfig = {
        debounceMs: 1500,
        maxConcurrent: Number.POSITIVE_INFINITY,
        maxLockLifetimeMs: DEFAULT_MAX_LOCK_LIFETIME_MS,
        maxQueueSize: 10,
        onQueueFull: "drop-oldest",
        queueEntryTtlMs: 90_000,
      };
    }

    this._threadHistory = new ThreadHistoryCache(
      this._stateAdapter,
      config.history?.thread ?? config.threadHistory ?? config.messageHistory
    );

    // Resolve user-history config: merge new config.history?.user over legacy
    // config.transcripts, field by field, so a migration that only moves the
    // identity resolver does not silently drop retention/maxPerUser settings
    // still living on the legacy block. Identity may live on history.user or
    // the deprecated top-level config.identity field.
    const userHistoryConfig =
      config.history?.user || config.transcripts
        ? { ...config.transcripts, ...config.history?.user }
        : undefined;
    const resolvedIdentity = config.history?.user?.identity ?? config.identity;

    if (userHistoryConfig && !resolvedIdentity) {
      throw new Error(
        "ChatConfig requires an identity resolver when user history (or legacy `transcripts`) is configured — set `history.user.identity` or the deprecated top-level `identity` field"
      );
    }
    this._identity = resolvedIdentity;

    this._history = new HistoryApiImpl({
      adapterResolver: (name) => this.adapters.get(name),
      cache: this._threadHistory,
      user: userHistoryConfig
        ? { config: userHistoryConfig, state: this._stateAdapter }
        : undefined,
    });

    // Register adapters and create webhook handlers
    const webhooks: [string, WebhookHandler][] = [];
    for (const [name, adapter] of Object.entries(config.adapters)) {
      this.adapters.set(name, adapter);
      if (
        this.resolveConcurrencyStrategy(adapter) !== this._concurrencyStrategy
      ) {
        this.logger.warn(
          `The ${adapter.name} adapter doesn't support queued messages. Using "concurrent" instead of "${this._concurrencyStrategy}" for this adapter.`
        );
      }
      // Create webhook handler for each adapter
      const handler: WebhookHandler = async (request, options) => {
        // Initialize before the span starts: listeners that adapters start
        // during initialize() outlive this request and keep the context they
        // were started in.
        const init = this.initialization;
        let initFailure: { error: unknown } | undefined;
        try {
          await this.ensureInitialized();
        } catch (error) {
          initFailure = { error };
        }
        return await traceOperation(
          this.telemetry,
          "chat.webhook",
          { "chat.platform": adapter.name },
          async () => {
            if (initFailure) {
              throw initFailure.error;
            }
            if (init !== this.initialization) {
              throw new ChatError(
                "Chat shut down before webhook dispatch",
                "CHAT_SHUTDOWN"
              );
            }
            return await this.handleWebhook(name, request, options);
          },
          (response) => ({ "http.response.status_code": response.status })
        );
      };
      webhooks.push([name, handler]);
    }
    this.webhooks = Object.fromEntries(webhooks) as Webhooks<TAdapters>;

    this.logger.debug("Chat instance created", {
      adapters: Object.keys(config.adapters),
    });
  }

  /**
   * Handle a webhook request for a specific adapter.
   * The webhook handlers initialize the chat instance before calling this.
   */
  private async handleWebhook(
    adapterName: string,
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    const adapter = this.adapters.get(adapterName);
    if (!adapter) {
      return new Response(`Unknown adapter: ${adapterName}`, { status: 404 });
    }

    return await adapter.handleWebhook(request, options);
  }

  /**
   * Ensure the chat instance is initialized.
   * This is called automatically before handling webhooks.
   */
  private ensureInitialized(): Promise<void> {
    const init = this.initialization;
    if (!init.attempt) {
      this.logger.info("Initializing chat instance...");
      init.attempt = runDetached(this.telemetry, () =>
        this.doInitialize(init)
      ).catch((error: unknown) => {
        // Only forget this lifecycle's attempt, even if shutdown ran meanwhile.
        init.attempt = undefined;
        throw error;
      });
    }
    return init.attempt;
  }

  private async connectState(init: Initialization): Promise<Set<string>> {
    if (!init.initializedAdapters) {
      await this._stateAdapter.connect();
      init.initializedAdapters = new Set();
      this.logger.debug("State connected");
    }
    return init.initializedAdapters;
  }

  private async doInitialize(init: Initialization): Promise<void> {
    // Even on retry, publish the shared attempt before calling adapter code.
    const initializedAdapters = await this.connectState(init);
    if (init !== this.initialization) {
      return;
    }

    const pending = Array.from(this.adapters, async ([name, adapter]) => {
      if (initializedAdapters.has(name)) {
        return;
      }
      this.logger.debug("Initializing adapter", adapter.name);
      await adapter.initialize(this);
      initializedAdapters.add(name);
      this.logger.debug("Adapter initialized", adapter.name);
    });
    try {
      await Promise.all(pending);
    } catch (error) {
      // Preserve the first rejection, but don't let a retry race a slow sibling.
      await Promise.allSettled(pending);
      throw error;
    }

    if (init === this.initialization) {
      this.logger.info("Chat instance initialized", {
        adapters: Array.from(this.adapters.keys()),
      });
    }
  }

  /**
   * Gracefully shut down the chat instance.
   */
  async shutdown(): Promise<void> {
    this.logger.info("Shutting down chat instance...");
    const shutdownPromises = Array.from(this.adapters.values()).map(
      async (adapter) => {
        if (!adapter.disconnect) {
          return;
        }
        this.logger.debug("Disconnecting adapter", adapter.name);
        await adapter.disconnect();
        this.logger.debug("Adapter disconnected", adapter.name);
      }
    );
    const results = await Promise.allSettled(shutdownPromises);
    for (const result of results) {
      if (result.status === "rejected") {
        this.logger.error("Adapter disconnect failed", result.reason);
      }
    }
    await this._stateAdapter.disconnect();
    this.initialization = {};
    this.logger.info("Chat instance shut down");
  }

  /**
   * Initialize the chat instance and all adapters.
   * This is called automatically when handling webhooks, but can be called
   * manually for non-webhook use cases (e.g., Gateway listeners).
   */
  async initialize(): Promise<void> {
    await this.ensureInitialized();
  }

  private resolveMessageHandler<
    H extends MessageHandler<TState> | DirectMessageHandler<TState>,
  >(
    name: string,
    optionsOrHandler: MessageHandlerOptions<TState> | H,
    handler?: H
  ): { filter?: MessageFilter<TState>; handler: H } {
    if (typeof optionsOrHandler === "function") {
      if (handler !== undefined) {
        throw new ChatError(
          `${name} received a handler followed by an extra argument. Pass the handler last.`,
          "INVALID_PATTERN"
        );
      }
      return { handler: optionsOrHandler };
    }
    if (
      Array.isArray(optionsOrHandler) ||
      typeof optionsOrHandler?.filter !== "function"
    ) {
      throw new ChatError(
        `Invalid first argument to ${name}. To filter messages, use ${name}({ filter }, handler) with a filter function.`,
        "INVALID_PATTERN"
      );
    }
    if (typeof handler !== "function") {
      throw new ChatError(
        `${name}({ filter }, handler) requires a handler function, received ${typeof handler}`,
        "INVALID_HANDLER"
      );
    }
    return { filter: optionsOrHandler.filter, handler };
  }

  /** Register a handler for new mentions that pass the filter. */
  onNewMention(
    options: MessageHandlerOptions<TState>,
    handler: MentionHandler<TState>
  ): void;

  /**
   * Register a handler for new @-mentions of the bot.
   *
   * **Important**: This handler is ONLY called for mentions in **unsubscribed** threads.
   * Once a thread is subscribed (via `thread.subscribe()`), subsequent messages
   * including @-mentions go to `onSubscribedMessage` handlers instead.
   *
   * Use `mentionsBot` in subscribed threads to include mentions in `context.skipped`:
   *
   * @example
   * ```typescript
   * // Handle new mentions (unsubscribed threads only)
   * chat.onNewMention(async (thread, message) => {
   *   await thread.subscribe();  // Subscribe to follow-up messages
   *   await thread.post("Hello! I'll be watching this thread.");
   * });
   *
   * // Handle mentions in subscribed threads
   * chat.onSubscribedMessage({ filter: mentionsBot }, async (thread) => {
   *   await thread.post("You mentioned me again!");
   * });
   * ```
   */
  onNewMention(handler: MentionHandler<TState>): void;
  onNewMention(
    optionsOrHandler: MessageHandlerOptions<TState> | MentionHandler<TState>,
    handler?: MentionHandler<TState>
  ): void {
    this.mentionHandlers.push(
      this.resolveMessageHandler("onNewMention", optionsOrHandler, handler)
    );
    this.logger.debug("Registered mention handler");
  }

  /**
   * Register a handler for direct messages that pass the filter.
   * The filter receives context as its third argument. The handler receives
   * the channel third and context fourth. Skipped DMs stay on this route.
   */
  onDirectMessage(
    options: MessageHandlerOptions<TState>,
    handler: DirectMessageHandler<TState>
  ): void;

  /**
   * Register a handler for direct messages.
   *
   * Called for every message received in a DM thread when at least one
   * direct message handler is registered. Direct message handlers run before
   * `onSubscribedMessage`, `onNewMention`, and pattern handlers.
   *
   * If no `onDirectMessage` handlers are registered, DMs continue through
   * normal routing. Unsubscribed DMs fall through to `onNewMention` for
   * backward compatibility.
   *
   * @param handler - Handler called for DM messages
   *
   * @example
   * ```typescript
   * chat.onDirectMessage(async (thread, message) => {
   *   await thread.subscribe();
   *   await thread.post("Thanks for the DM!");
   * });
   * ```
   */
  onDirectMessage(handler: DirectMessageHandler<TState>): void;
  onDirectMessage(
    optionsOrHandler:
      | MessageHandlerOptions<TState>
      | DirectMessageHandler<TState>,
    handler?: DirectMessageHandler<TState>
  ): void {
    const { filter, handler: handle } = this.resolveMessageHandler(
      "onDirectMessage",
      optionsOrHandler,
      handler
    );
    this.directMessageHandlers.push({
      filter,
      handler: (thread, message, context) =>
        handle(thread, message, thread.channel, context),
    });
    this.logger.debug("Registered direct message handler");
  }

  /**
   * Register an unfiltered handler for every message that reaches pattern
   * routing: unsubscribed, unmentioned, non-DM messages, including messages
   * without text such as attachment-only messages.
   *
   * All `onNewMessage` handlers run sequentially in registration order. DMs,
   * mentions, and subscribed threads use their higher-priority handlers.
   *
   * @param handler - Handler called for every message reaching pattern routing
   */
  onNewMessage(handler: MessageHandler<TState>): void;

  /**
   * Register a handler for messages that reach pattern routing and match a
   * regular expression or pass a filter.
   *
   * @param patternOrOptions - Regular expression to match against message text or a filter to run before the handler
   * @param handler - Handler to call for matching messages
   *
   * @example
   * ```typescript
   * // Match messages starting with "!help"
   * chat.onNewMessage(/^!help/, async (thread, message) => {
   *   await thread.post("Available commands: !help, !status, !ping");
   * });
   *
   * chat.onNewMessage(
   *   { filter: (_, message) => message.attachments.length > 0 },
   *   async (thread) => {
   *     await thread.post("Thanks for the attachment!");
   *   }
   * );
   * ```
   */
  // biome-ignore lint/style/useUnifiedTypeSignatures: Parameters<Chat["onNewMessage"]> must keep the final RegExp overload.
  onNewMessage(
    patternOrOptions: RegExp | MessageHandlerOptions<TState>,
    handler: MessageHandler<TState>
  ): void;
  onNewMessage(pattern: RegExp, handler: MessageHandler<TState>): void;

  onNewMessage(
    patternOrHandler:
      | RegExp
      | MessageHandlerOptions<TState>
      | MessageHandler<TState>,
    handler?: MessageHandler<TState>
  ): void {
    let registration: MessageRegistration<TState>;
    if (patternOrHandler instanceof RegExp) {
      if (typeof handler !== "function") {
        throw new ChatError(
          `onNewMessage(pattern, handler) requires a handler function, received ${typeof handler}`,
          "INVALID_HANDLER"
        );
      }
      registration = { pattern: patternOrHandler, handler };
    } else {
      registration = this.resolveMessageHandler(
        "onNewMessage",
        patternOrHandler,
        handler
      );
    }
    this.messagePatterns.push(registration);
    this.logger.debug("Registered message pattern handler", {
      pattern: patternLabel(registration),
    });
  }

  /**
   * Register a handler for message edit/update events.
   *
   * These lifecycle events are dispatched directly by adapters and do not
   * route through `onNewMessage`, `onNewMention`, or `onSubscribedMessage`.
   */
  onMessageUpdated(handler: MessageUpdatedHandler<TState>): void {
    this.messageUpdatedHandlers.push(handler);
    this.logger.debug("Registered message updated handler");
  }

  /**
   * Register a handler for message delete events.
   *
   * Delete events usually do not include the deleted message body. Handlers get
   * the normalized platform IDs needed to update external storage.
   */
  onMessageDeleted(handler: MessageDeletedHandler): void {
    this.messageDeletedHandlers.push(handler);
    this.logger.debug("Registered message deleted handler");
  }

  /** Register a handler for messages in subscribed threads that pass the filter. */
  onSubscribedMessage(
    options: MessageHandlerOptions<TState>,
    handler: SubscribedMessageHandler<TState>
  ): void;

  /**
   * Register a handler for messages in subscribed threads.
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
  onSubscribedMessage(handler: SubscribedMessageHandler<TState>): void;
  onSubscribedMessage(
    optionsOrHandler:
      | MessageHandlerOptions<TState>
      | SubscribedMessageHandler<TState>,
    handler?: SubscribedMessageHandler<TState>
  ): void {
    this.subscribedMessageHandlers.push(
      this.resolveMessageHandler(
        "onSubscribedMessage",
        optionsOrHandler,
        handler
      )
    );
    this.logger.debug("Registered subscribed message handler");
  }

  /**
   * Register a handler for reaction events.
   *
   * @example
   * ```typescript
   * // Handle specific emoji using EmojiValue objects (recommended)
   * chat.onReaction([emoji.thumbs_up, emoji.heart], async (event) => {
   *   if (event.emoji === emoji.thumbs_up) {
   *     console.log("Thumbs up!");
   *   }
   * });
   *
   * // Handle all reactions
   * chat.onReaction(async (event) => {
   *   console.log(`${event.added ? "Added" : "Removed"} ${event.emoji.name}`);
   * });
   * ```
   *
   * @param emojiOrHandler - Either an array of emoji to filter (EmojiValue or string), or the handler
   * @param handler - The handler (if emoji filter is provided)
   */
  onReaction(handler: ReactionHandler): void;
  onReaction(emoji: EmojiFilter[], handler: ReactionHandler): void;
  onReaction(
    emojiOrHandler: EmojiFilter[] | ReactionHandler,
    handler?: ReactionHandler
  ): void {
    if (typeof emojiOrHandler === "function") {
      // No emoji filter - handle all reactions
      this.reactionHandlers.push({ emoji: [], handler: emojiOrHandler });
      this.logger.debug("Registered reaction handler for all emoji");
    } else if (handler) {
      // Specific emoji filter
      this.reactionHandlers.push({ emoji: emojiOrHandler, handler });
      this.logger.debug("Registered reaction handler", {
        emoji: emojiOrHandler.map((e) => (typeof e === "string" ? e : e.name)),
      });
    }
  }

  /**
   * Register a handler for action events (button clicks in cards).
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
   *     await event.thread.post("Approved!");
   *   } else {
   *     await event.thread.post("Rejected!");
   *   }
   * });
   *
   * // Handle all actions (catch-all)
   * chat.onAction(async (event) => {
   *   console.log(`Action: ${event.actionId}`);
   * });
   * ```
   *
   * @param actionIdOrHandler - Either an action ID, array of action IDs, or the handler
   * @param handler - The handler (if action ID filter is provided)
   */
  onAction(handler: ActionHandler): void;
  onAction(actionIds: string[] | string, handler: ActionHandler): void;
  onAction(
    actionIdOrHandler: string | string[] | ActionHandler,
    handler?: ActionHandler
  ): void {
    if (typeof actionIdOrHandler === "function") {
      // No action filter - handle all actions
      this.actionHandlers.push({ actionIds: [], handler: actionIdOrHandler });
      this.logger.debug("Registered action handler for all actions");
    } else if (handler) {
      // Specific action ID(s) filter
      const actionIds = Array.isArray(actionIdOrHandler)
        ? actionIdOrHandler
        : [actionIdOrHandler];
      this.actionHandlers.push({ actionIds, handler });
      this.logger.debug("Registered action handler", { actionIds });
    }
  }

  /**
   * Register a handler for loading dynamic options for external selects.
   * Specific action IDs run before catch-all handlers.
   */
  onOptionsLoad(handler: OptionsLoadHandler): void;
  onOptionsLoad(
    actionIds: string[] | string,
    handler: OptionsLoadHandler
  ): void;
  onOptionsLoad(
    actionIdOrHandler: string | string[] | OptionsLoadHandler,
    handler?: OptionsLoadHandler
  ): void {
    if (typeof actionIdOrHandler === "function") {
      this.optionsLoadHandlers.push({
        actionIds: [],
        handler: actionIdOrHandler,
      });
      this.logger.debug("Registered options load handler for all action IDs");
    } else if (handler) {
      const actionIds = Array.isArray(actionIdOrHandler)
        ? actionIdOrHandler
        : [actionIdOrHandler];
      this.optionsLoadHandlers.push({ actionIds, handler });
      this.logger.debug("Registered options load handler", { actionIds });
    }
  }

  /**
   * Register a handler for modal form submissions.
   *
   * @example
   * ```typescript
   * // Handle specific modal
   * chat.onModalSubmit("settings-modal", async (event) => {
   *   const name = event.values["name"];
   *   await event.relatedThread?.post(`Updated name to ${name}`);
   * });
   *
   * // Handle all modal submissions
   * chat.onModalSubmit(async (event) => {
   *   console.log(`Modal ${event.callbackId} submitted`);
   * });
   * ```
   *
   * @param callbackIdOrHandler - Either a callback ID, array of callback IDs, or the handler
   * @param handler - The handler (if callback ID filter is provided)
   */
  onModalSubmit(handler: ModalSubmitHandler): void;
  onModalSubmit(
    callbackIds: string[] | string,
    handler: ModalSubmitHandler
  ): void;
  onModalSubmit(
    callbackIdOrHandler: string | string[] | ModalSubmitHandler,
    handler?: ModalSubmitHandler
  ): void {
    if (typeof callbackIdOrHandler === "function") {
      this.modalSubmitHandlers.push({
        callbackIds: [],
        handler: callbackIdOrHandler,
      });
      this.logger.debug("Registered modal submit handler for all modals");
    } else if (handler) {
      const callbackIds = Array.isArray(callbackIdOrHandler)
        ? callbackIdOrHandler
        : [callbackIdOrHandler];
      this.modalSubmitHandlers.push({ callbackIds, handler });
      this.logger.debug("Registered modal submit handler", { callbackIds });
    }
  }

  /**
   * Register a handler for modal close/cancel events.
   * Only fires when the modal was created with `notifyOnClose: true`.
   *
   * @example
   * ```typescript
   * // Handle specific modal close
   * chat.onModalClose("settings-modal", async (event) => {
   *   console.log("User cancelled settings");
   * });
   *
   * // Handle all modal close events
   * chat.onModalClose(async (event) => {
   *   console.log(`Modal ${event.callbackId} closed`);
   * });
   * ```
   *
   * @param callbackIdOrHandler - Either a callback ID, array of callback IDs, or the handler
   * @param handler - The handler (if callback ID filter is provided)
   */
  onModalClose(handler: ModalCloseHandler): void;
  onModalClose(
    callbackIds: string[] | string,
    handler: ModalCloseHandler
  ): void;
  onModalClose(
    callbackIdOrHandler: string | string[] | ModalCloseHandler,
    handler?: ModalCloseHandler
  ): void {
    if (typeof callbackIdOrHandler === "function") {
      this.modalCloseHandlers.push({
        callbackIds: [],
        handler: callbackIdOrHandler,
      });
      this.logger.debug("Registered modal close handler for all modals");
    } else if (handler) {
      const callbackIds = Array.isArray(callbackIdOrHandler)
        ? callbackIdOrHandler
        : [callbackIdOrHandler];
      this.modalCloseHandlers.push({ callbackIds, handler });
      this.logger.debug("Registered modal close handler", { callbackIds });
    }
  }

  /**
   * Register a handler for slash command events.
   *
   * Slash commands are triggered when a user types `/command` in the message composer.
   * Use `event.channel.post()` or `event.channel.postEphemeral()` to respond.
   *
   * @example
   * ```typescript
   * // Handle a specific command
   * chat.onSlashCommand("/help", async (event) => {
   *   await event.channel.post("Here are the available commands...");
   * });
   *
   * // Handle multiple commands
   * chat.onSlashCommand(["/status", "/health"], async (event) => {
   *   await event.channel.post("All systems operational!");
   * });
   *
   * // Handle all commands (catch-all)
   * chat.onSlashCommand(async (event) => {
   *   console.log(`Received command: ${event.command} ${event.text}`);
   * });
   *
   * // Open a modal from a slash command
   * chat.onSlashCommand("/feedback", async (event) => {
   *   await event.openModal({
   *     callbackId: "feedback_modal",
   *     title: "Submit Feedback",
   *     inputs: [{ id: "feedback", type: "text_input", label: "Your feedback" }],
   *   });
   * });
   * ```
   *
   * @param commandOrHandler - Either a command, array of commands, or the handler
   * @param handler - The handler (if command filter is provided)
   */
  onSlashCommand(handler: SlashCommandHandler<TState>): void;
  onSlashCommand(
    commands: string[] | string,
    handler: SlashCommandHandler<TState>
  ): void;
  onSlashCommand(
    commandOrHandler: string | string[] | SlashCommandHandler<TState>,
    handler?: SlashCommandHandler<TState>
  ): void {
    if (typeof commandOrHandler === "function") {
      this.slashCommandHandlers.push({
        commands: [],
        handler: commandOrHandler,
      });
      this.logger.debug("Registered slash command handler for all commands");
    } else if (handler) {
      const commands = Array.isArray(commandOrHandler)
        ? commandOrHandler
        : [commandOrHandler];
      const normalizedCommands = commands.map((cmd) =>
        cmd.startsWith("/") ? cmd : `/${cmd}`
      );
      this.slashCommandHandlers.push({ commands: normalizedCommands, handler });
      this.logger.debug("Registered slash command handler", {
        commands: normalizedCommands,
      });
    }
  }

  onAssistantThreadStarted(handler: AssistantThreadStartedHandler): void {
    this.assistantThreadStartedHandlers.push(handler);
    this.logger.debug("Registered assistant thread started handler");
  }

  onAssistantContextChanged(handler: AssistantContextChangedHandler): void {
    this.assistantContextChangedHandlers.push(handler);
    this.logger.debug("Registered assistant context changed handler");
  }

  onAgentSessionStopped(handler: AgentSessionStoppedHandler): void {
    this.agentSessionStoppedHandlers.push(handler);
    this.logger.debug("Registered agent session stopped handler");
  }

  onAgentSessionTitleChanged(handler: AgentSessionTitleChangedHandler): void {
    this.agentSessionTitleChangedHandlers.push(handler);
    this.logger.debug("Registered agent session title changed handler");
  }

  onAppHomeOpened(handler: AppHomeOpenedHandler): void {
    this.appHomeOpenedHandlers.push(handler);
    this.logger.debug("Registered app home opened handler");
  }

  onAppContextChanged(handler: AppContextChangedHandler): void {
    this.appContextChangedHandlers.push(handler);
    this.logger.debug("Registered app context changed handler");
  }

  /** Handle bot installation, including upgrades that add the bot (currently Teams only). */
  onInstalled(handler: InstalledHandler): void {
    this.installedHandlers.push(handler);
  }

  /** Handle bot removal, including upgrades that remove the bot (currently Teams and Slack). */
  onUninstalled(handler: UninstalledHandler): void {
    this.uninstalledHandlers.push(handler);
  }

  onMemberJoinedChannel(handler: MemberJoinedChannelHandler): void {
    this.memberJoinedChannelHandlers.push(handler);
    this.logger.debug("Registered member joined channel handler");
  }

  /**
   * Look up a webhook handler by its configured adapter key, for example
   * from a route parameter. Returns `undefined` for unknown keys.
   */
  getWebhook(name: string): WebhookHandler | undefined {
    return Object.hasOwn(this.webhooks, name) ? this.webhooks[name] : undefined;
  }

  /**
   * Get an adapter by name with type safety.
   */
  getAdapter<K extends keyof TAdapters>(name: K): TAdapters[K] {
    return this.adapters.get(name as string) as TAdapters[K];
  }

  /**
   * Get a JSON.parse reviver function that automatically deserializes
   * chat:Thread and chat:Message objects.
   *
   * Use this when parsing JSON that contains serialized Thread or Message objects
   * (e.g., from workflow engine payloads).
   *
   * @returns A reviver function for JSON.parse
   *
   * @example
   * ```typescript
   * // Parse workflow payload with automatic deserialization
   * const data = JSON.parse(payload, chat.reviver());
   *
   * // data.thread is now a ThreadImpl instance
   * // data.message is now a Message object with Date fields restored
   * await data.thread.post("Hello from workflow!");
   * ```
   */
  reviver(): (key: string, value: unknown) => unknown {
    // Ensure this chat instance is registered as singleton for thread deserialization
    this.registerSingleton();
    return createReviver(this);
  }

  // ChatInstance interface implementations

  /**
   * Process an incoming message from an adapter.
   * Handles waitUntil registration and error catching internally.
   * Adapters should call this instead of handleIncomingMessage directly.
   */
  processMessage(
    adapter: Adapter,
    threadId: string,
    messageOrFactory: Message | (() => Promise<Message>),
    options?: WebhookOptions
  ): Promise<void> {
    const task = this.traceMessage(adapter, async (delivery) => {
      const message =
        typeof messageOrFactory === "function"
          ? await messageOrFactory()
          : messageOrFactory;
      if (options?.deduplicate === false) {
        await runInConversation(threadId, () =>
          this.routeIncomingMessage(adapter, threadId, message, delivery, false)
        );
        return;
      }
      await runInTracedDelivery(this, delivery, () =>
        this.handleIncomingMessage(adapter, threadId, message)
      );
    });

    // Keep existing fulfilled waitUntil semantics by default while logging.
    // The returned task itself still rejects so streaming adapters (e.g.
    // @chat-adapter/web) can surface failures to the client.
    const tracked = task.catch((err) => {
      this.logger.error("Message processing error", { error: err, threadId });
    });

    if (options?.waitUntil) {
      options.waitUntil(options.propagateHandlerErrors ? task : tracked);
    }

    return task;
  }

  /**
   * Process an incoming message update from an adapter.
   * Handles waitUntil registration and error catching internally.
   */
  processMessageUpdated(
    event: {
      adapter: Adapter;
      message: Message | (() => Promise<Message>);
      previousMessage?: Message | (() => Promise<Message>);
      threadId: string;
    },
    options?: WebhookOptions
  ): Promise<void> {
    const { adapter, threadId } = event;
    const resolve = async (
      value: Message | (() => Promise<Message>) | undefined
    ): Promise<Message | undefined> =>
      typeof value === "function" ? await value() : value;

    const task = traceOperation(
      this.telemetry,
      "chat.processMessageUpdated",
      { "chat.platform": adapter.name, "chat.event": "message_updated" },
      async () => {
        const message = (await resolve(event.message)) as Message;
        const previousMessage = await resolve(event.previousMessage);
        await this.handleMessageUpdated(
          adapter,
          threadId,
          message,
          previousMessage
        );
      }
    );

    const tracked = task.catch((err) => {
      this.logger.error("Message update processing error", {
        error: err,
        threadId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(tracked);
    }

    return task;
  }

  /**
   * Process an incoming message delete from an adapter.
   * Handles waitUntil registration and error catching internally.
   */
  processMessageDeleted(
    event: Omit<MessageDeletedEvent, "adapter" | "platform"> & {
      adapter: Adapter;
      platform?: string;
    },
    options?: WebhookOptions
  ): Promise<void> {
    const task = traceOperation(
      this.telemetry,
      "chat.processMessageDeleted",
      { "chat.platform": event.adapter.name, "chat.event": "message_deleted" },
      () => this.handleMessageDeleted(event)
    );

    const tracked = task.catch((err) => {
      this.logger.error("Message delete processing error", {
        error: err,
        threadId: event.threadId,
        messageId: event.messageId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(tracked);
    }

    return task;
  }

  /**
   * Process an incoming reaction event from an adapter.
   * Handles waitUntil registration and error catching internally.
   */
  processReaction(
    event: Omit<ReactionEvent, "adapter" | "thread"> & { adapter?: Adapter },
    options?: ReactionOptions
  ): Promise<void> {
    const task = traceOperation(
      this.telemetry,
      "chat.processReaction",
      {
        "chat.platform": event.adapter?.name ?? "unknown",
        "chat.event": "reaction",
      },
      () =>
        runInConversation(event.threadId, () =>
          this.handleReactionEvent(event, options?.claim)
        )
    );
    const tracked = task.catch((err) => {
      this.logger.error("Reaction processing error", {
        error: err,
        emoji: event.emoji,
        messageId: event.messageId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(tracked);
    }
    return task;
  }

  /**
   * Process an incoming action event (button click) from an adapter.
   * Handles waitUntil registration and error catching internally.
   */
  processAction(
    event: Omit<ActionEvent, "thread" | "openModal"> & { adapter: Adapter },
    options: WebhookOptions | undefined
  ): Promise<void> {
    const task = traceOperation(
      this.telemetry,
      "chat.processAction",
      { "chat.platform": event.adapter.name, "chat.event": "action" },
      () =>
        runInConversation(event.threadId, () =>
          this.handleActionEvent(event, options)
        )
    );
    const tracked = task.catch((err) => {
      this.logger.error("Action processing error", {
        error: err,
        actionId: event.actionId,
        messageId: event.messageId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(options.propagateHandlerErrors ? task : tracked);
    }

    return task;
  }

  async processOptionsLoad(
    event: OptionsLoadEvent,
    _options?: WebhookOptions
  ): Promise<OptionsLoadResult | undefined> {
    return await traceOperation(
      this.telemetry,
      "chat.processOptionsLoad",
      { "chat.platform": event.adapter.name, "chat.event": "options_load" },
      async () => {
        const matchingHandlers = [
          ...this.optionsLoadHandlers.filter(
            ({ actionIds }) =>
              actionIds.length > 0 && actionIds.includes(event.actionId)
          ),
          ...this.optionsLoadHandlers.filter(
            ({ actionIds }) => actionIds.length === 0
          ),
        ];

        return await runInConversation(undefined, async () => {
          for (const { handler } of matchingHandlers) {
            try {
              const options = await this.traceHandler(
                "onOptionsLoad",
                event.adapter,
                () => handler(event)
              );
              if (options) {
                return options;
              }
            } catch (err) {
              this.logger.error("Options load handler error", {
                error: err,
                actionId: event.actionId,
              });
            }
          }
        });
      }
    );
  }

  async processModalSubmit(
    event: Omit<
      ModalSubmitEvent,
      "relatedThread" | "relatedMessage" | "relatedChannel"
    >,
    contextId?: string,
    options?: WebhookOptions
  ): Promise<ModalResponse | undefined> {
    return await traceOperation(
      this.telemetry,
      "chat.processModalSubmit",
      { "chat.platform": event.adapter.name, "chat.event": "modal_submit" },
      async () => {
        const { callbackUrl, relatedThread, relatedMessage, relatedChannel } =
          await this.retrieveModalContext(event.adapter.name, contextId);

        const fullEvent: ModalSubmitEvent = {
          ...event,
          relatedThread,
          relatedMessage,
          relatedChannel,
        };

        const conversationId = relatedThread?.id ?? relatedChannel?.id;
        const runHandlers = async (): Promise<ModalResponse | undefined> => {
          for (const { callbackIds, handler } of this.modalSubmitHandlers) {
            if (
              callbackIds.length === 0 ||
              callbackIds.includes(event.callbackId)
            ) {
              try {
                const response = await this.traceHandler(
                  "onModalSubmit",
                  event.adapter,
                  () => handler(fullEvent)
                );
                if (response) {
                  return response;
                }
              } catch (err) {
                this.logger.error("Modal submit handler error", {
                  error: err,
                  callbackId: event.callbackId,
                });
              }
            }
          }
          return;
        };
        let result: ModalResponse | undefined;
        try {
          result = await runInConversation(conversationId, runHandlers);
        } finally {
          if (!modalStaysOpen(result)) {
            await this.deleteModalContext(event.adapter.name, contextId);
          }
        }

        if (
          callbackUrl &&
          result?.action !== "errors" &&
          (await this.claimModalCallback(event.adapter.name, contextId))
        ) {
          const task = postToCallbackUrl(callbackUrl, {
            type: "modal_submit",
            callbackId: event.callbackId,
            values: event.values,
            multiValues: event.multiValues,
            user: { id: event.user.userId, name: event.user.userName },
          })
            .then(({ error }) => {
              if (error) {
                this.logger.error("Modal callbackUrl POST failed", {
                  callbackOrigin: callbackOrigin(callbackUrl),
                  error,
                });
              }
            })
            .catch((error) => {
              this.logger.error("Modal callbackUrl POST failed", {
                callbackOrigin: callbackOrigin(callbackUrl),
                error,
              });
            });

          if (options?.waitUntil) {
            options.waitUntil(task);
          }
        }

        return result;
      }
    );
  }

  processModalClose(
    event: Omit<
      ModalCloseEvent,
      "relatedThread" | "relatedMessage" | "relatedChannel"
    >,
    contextId?: string,
    options?: WebhookOptions
  ): void {
    const task = traceOperation(
      this.telemetry,
      "chat.processModalClose",
      { "chat.platform": event.adapter.name, "chat.event": "modal_close" },
      async () => {
        const { relatedThread, relatedMessage, relatedChannel } =
          await this.retrieveModalContext(event.adapter.name, contextId);

        const fullEvent: ModalCloseEvent = {
          ...event,
          relatedThread,
          relatedMessage,
          relatedChannel,
        };

        const conversationId = relatedThread?.id ?? relatedChannel?.id;
        const runHandlers = async () => {
          for (const { callbackIds, handler } of this.modalCloseHandlers) {
            if (
              callbackIds.length === 0 ||
              callbackIds.includes(event.callbackId)
            ) {
              await this.traceHandler("onModalClose", event.adapter, () =>
                handler(fullEvent)
              );
            }
          }
        };
        try {
          await runInConversation(conversationId, runHandlers);
        } finally {
          await this.deleteModalContext(event.adapter.name, contextId);
        }
      }
    ).catch((err) => {
      this.logger.error("Modal close handler error", {
        error: err,
        callbackId: event.callbackId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(task);
    }
  }

  /**
   * Process an incoming slash command from an adapter.
   * Handles waitUntil registration and error catching internally.
   */
  processSlashCommand(
    event: Omit<SlashCommandEvent, "channel" | "openModal"> & {
      adapter: Adapter;
      channelId: string;
    },
    options: WebhookOptions | undefined
  ): Promise<void> {
    const task = traceOperation(
      this.telemetry,
      "chat.processSlashCommand",
      { "chat.platform": event.adapter.name, "chat.event": "slash_command" },
      () => this.handleSlashCommandEvent(event, options)
    );
    const tracked = task.catch((err) => {
      this.logger.error("Slash command processing error", {
        error: err,
        command: event.command,
        text: event.text,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(options.propagateHandlerErrors ? task : tracked);
    }
    return task;
  }

  processAssistantThreadStarted(
    event: AssistantThreadStartedEvent,
    options?: WebhookOptions
  ): void {
    const task = traceOperation(
      this.telemetry,
      "chat.processAssistantThreadStarted",
      {
        "chat.platform": event.adapter.name,
        "chat.event": "assistant_thread_started",
      },
      () =>
        runInConversation(event.threadId, async () => {
          for (const handler of this.assistantThreadStartedHandlers) {
            await this.traceHandler(
              "onAssistantThreadStarted",
              event.adapter,
              () => handler(event)
            );
          }
        })
    ).catch((err) => {
      this.logger.error("Assistant thread started handler error", {
        error: err,
        threadId: event.threadId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(task);
    }
  }

  processAgentSessionStopped(
    event: AgentSessionStoppedEvent,
    options?: WebhookOptions
  ): void {
    const task = traceOperation(
      this.telemetry,
      "chat.processAgentSessionStopped",
      {
        "chat.platform": event.adapter.name,
        "chat.event": "agent_session_stopped",
      },
      () =>
        runInConversation(event.threadId, async () => {
          for (const handler of this.agentSessionStoppedHandlers) {
            await this.traceHandler(
              "onAgentSessionStopped",
              event.adapter,
              () => handler(event)
            );
          }
        })
    ).catch((err) => {
      this.logger.error("Agent session stopped handler error", {
        error: err,
        threadId: event.threadId,
      });
    });

    options?.waitUntil?.(task);
  }

  processAgentSessionTitleChanged(
    event: AgentSessionTitleChangedEvent,
    options?: WebhookOptions
  ): void {
    const task = traceOperation(
      this.telemetry,
      "chat.processAgentSessionTitleChanged",
      {
        "chat.platform": event.adapter.name,
        "chat.event": "agent_session_title_changed",
      },
      () =>
        runInConversation(event.threadId, async () => {
          for (const handler of this.agentSessionTitleChangedHandlers) {
            await this.traceHandler(
              "onAgentSessionTitleChanged",
              event.adapter,
              () => handler(event)
            );
          }
        })
    ).catch((err) => {
      this.logger.error("Agent session title changed handler error", {
        error: err,
        threadId: event.threadId,
      });
    });

    options?.waitUntil?.(task);
  }

  /** @internal Register another stop target without changing the thread or its lock. */
  addCancellationScope(
    adapter: Adapter,
    id: string,
    startedAt: number
  ): Promise<void> {
    return this.cancellationScopes.add(adapter, id, startedAt);
  }

  /** @internal Stop matching turns on this instance and others sharing state. */
  abortScope(adapter: Adapter, id: string, stoppedAt: number): Promise<void> {
    return this.cancellationScopes.abort(adapter, id, stoppedAt);
  }

  /** @internal Build a thread for another conversation the current turn works in. */
  createTurnThread(
    adapter: Adapter,
    threadId: string,
    message: Message,
    signal: AbortSignal
  ): Thread<TState> {
    return this.createThread(
      adapter,
      threadId,
      undefined,
      false,
      signal,
      message
    );
  }

  async abortTurn(threadId: string): Promise<void> {
    const adapter = this.resolveAdapterForThread(threadId);
    const key = this.concurrencyKey(
      adapter,
      threadId,
      this.resolveConcurrencyScope(adapter)
    );
    const localControllers = this.activeTurnControllers.get(key);
    if (localControllers) {
      for (const controller of localControllers.values()) {
        controller.abort(turnAbortReason({ type: "turn" }));
      }
    }

    const activeTurnId = await this._stateAdapter.get<string>(
      this.activeTurnKey(key)
    );
    if (activeTurnId) {
      await this._stateAdapter.set(
        this.abortTurnKey(key),
        activeTurnId,
        ACTIVE_TURN_TTL_MS
      );
    }
  }

  processAssistantContextChanged(
    event: AssistantContextChangedEvent,
    options?: WebhookOptions
  ): void {
    const task = traceOperation(
      this.telemetry,
      "chat.processAssistantContextChanged",
      {
        "chat.platform": event.adapter.name,
        "chat.event": "assistant_context_changed",
      },
      () =>
        runInConversation(event.threadId, async () => {
          for (const handler of this.assistantContextChangedHandlers) {
            await this.traceHandler(
              "onAssistantContextChanged",
              event.adapter,
              () => handler(event)
            );
          }
        })
    ).catch((err) => {
      this.logger.error("Assistant context changed handler error", {
        error: err,
        threadId: event.threadId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(task);
    }
  }

  processAppHomeOpened(
    event: AppHomeOpenedEvent,
    options?: WebhookOptions
  ): void {
    const task = traceOperation(
      this.telemetry,
      "chat.processAppHomeOpened",
      {
        "chat.platform": event.adapter.name,
        "chat.event": "app_home_opened",
      },
      () =>
        runInConversation(event.channelId, async () => {
          for (const handler of this.appHomeOpenedHandlers) {
            await this.traceHandler("onAppHomeOpened", event.adapter, () =>
              handler(event)
            );
          }
        })
    ).catch((err) => {
      this.logger.error("App home opened handler error", {
        error: err,
        userId: event.userId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(task);
    }
  }

  processAppContextChanged(
    event: AppContextChangedEvent,
    options?: WebhookOptions
  ): void {
    const task = traceOperation(
      this.telemetry,
      "chat.processAppContextChanged",
      {
        "chat.platform": event.adapter.name,
        "chat.event": "app_context_changed",
      },
      () =>
        runInConversation(event.channelId, async () => {
          for (const handler of this.appContextChangedHandlers) {
            await this.traceHandler("onAppContextChanged", event.adapter, () =>
              handler(event)
            );
          }
        })
    ).catch((err) => {
      this.logger.error("App context changed handler error", {
        error: err,
        userId: event.userId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(task);
    }
  }

  processInstalled(event: InstalledEvent, options?: WebhookOptions): void {
    this.runInstallationHandlers(
      "Installed",
      this.installedHandlers,
      event,
      options
    );
  }

  processUninstalled(event: UninstalledEvent, options?: WebhookOptions): void {
    this.runInstallationHandlers(
      "Uninstalled",
      this.uninstalledHandlers,
      event,
      options
    );
  }

  private runInstallationHandlers<TEvent extends InstallationEvent>(
    kind: "Installed" | "Uninstalled",
    handlers: readonly ((event: TEvent) => void | Promise<void>)[],
    event: TEvent,
    options: WebhookOptions | undefined
  ): void {
    if (handlers.length === 0) {
      return;
    }
    const task = traceOperation(
      this.telemetry,
      `chat.process${kind}`,
      {
        "chat.platform": event.adapter.name,
        "chat.event": kind.toLowerCase(),
      },
      () =>
        runInConversation(event.channelId, async () => {
          for (const handler of handlers) {
            await this.traceHandler(`on${kind}`, event.adapter, () =>
              handler(event)
            );
          }
        })
    ).catch((error) => {
      this.logger.error(`${kind} handler error`, {
        error,
        conversationId: event.conversationId,
        activityId: event.id,
      });
    });

    options?.waitUntil?.(task);
  }

  processMemberJoinedChannel(
    event: MemberJoinedChannelEvent,
    options?: WebhookOptions
  ): void {
    const task = traceOperation(
      this.telemetry,
      "chat.processMemberJoinedChannel",
      {
        "chat.platform": event.adapter.name,
        "chat.event": "member_joined_channel",
      },
      () =>
        runInConversation(event.channelId, async () => {
          for (const handler of this.memberJoinedChannelHandlers) {
            await this.traceHandler(
              "onMemberJoinedChannel",
              event.adapter,
              () => handler(event)
            );
          }
        })
    ).catch((err) => {
      this.logger.error("Member joined channel handler error", {
        error: err,
        channelId: event.channelId,
        userId: event.userId,
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(task);
    }
  }

  /**
   * Handle a slash command event internally.
   */
  private async handleSlashCommandEvent(
    event: Omit<SlashCommandEvent, "channel" | "openModal"> & {
      adapter: Adapter;
      channelId: string;
    },
    options: WebhookOptions | undefined
  ): Promise<void> {
    this.logger.debug("Incoming slash command", {
      adapter: event.adapter.name,
      command: event.command,
      text: event.text,
      user: event.user.userName,
    });
    if (event.user.isMe) {
      this.logger.debug("Skipping slash command from self", {
        command: event.command,
      });
      return;
    }
    const channel = new ChannelImpl<TState>({
      telemetry: this.telemetry,
      id: event.channelId,
      adapter: event.adapter,
      stateAdapter: this._stateAdapter,
    });
    return runInConversation(event.channelId, () =>
      this.dispatchSlashCommand(event, channel, options)
    );
  }

  private async dispatchSlashCommand(
    event: Omit<SlashCommandEvent<TState>, "channel" | "openModal"> & {
      adapter: Adapter;
    },
    channel: ChannelImpl<TState>,
    options: WebhookOptions | undefined
  ): Promise<void> {
    const fullEvent: SlashCommandEvent<TState> = {
      ...event,
      channel,
      openModal: async (modal) => {
        // Allow if onOpenModal is provided OR triggerId exists
        if (!(event.triggerId || options?.onOpenModal)) {
          this.logger.warn("Cannot open modal: no triggerId available");
          return undefined;
        }
        if (!(options?.onOpenModal || event.adapter.openModal)) {
          this.logger.warn(
            `Cannot open modal: ${event.adapter.name} does not support modals`
          );
          return undefined;
        }
        let modalElement: ModalElement = modal as ModalElement;
        if (isJSX(modal)) {
          const converted = toModalElement(modal);
          if (!converted) {
            throw new Error("Invalid JSX element: must be a Modal element");
          }
          modalElement = converted;
        }
        const contextId = crypto.randomUUID();
        await this.storeModalContext(
          event.adapter.name,
          contextId,
          undefined,
          undefined,
          channel,
          modalElement.callbackUrl
        );

        // Use hook if provided, otherwise fall back to adapter.openModal
        if (options?.onOpenModal) {
          return options.onOpenModal(modalElement, contextId);
        }
        if (event.triggerId && event.adapter.openModal) {
          return event.adapter.openModal(
            event.triggerId,
            modalElement,
            contextId
          );
        }
        return undefined;
      },
    };
    this.logger.debug("Checking slash command handlers", {
      handlerCount: this.slashCommandHandlers.length,
      command: event.command,
    });
    for (const { commands, handler } of this.slashCommandHandlers) {
      if (commands.length === 0) {
        this.logger.debug("Running catch-all slash command handler");
        await this.traceHandler("onSlashCommand", fullEvent.adapter, () =>
          handler(fullEvent)
        );
        continue;
      }
      if (commands.includes(event.command)) {
        this.logger.debug("Running matched slash command handler", {
          command: event.command,
        });
        await this.traceHandler("onSlashCommand", fullEvent.adapter, () =>
          handler(fullEvent)
        );
      }
    }
  }

  /**
   * Store modal context server-side with a context ID.
   * Called when opening a modal to preserve thread/message/channel for the submit handler.
   */
  private async storeModalContext(
    adapterName: string,
    contextId: string,
    thread?: ThreadImpl<TState>,
    message?: Message,
    channel?: ChannelImpl<TState>,
    callbackUrl?: string
  ): Promise<void> {
    const key = `modal-context:${adapterName}:${contextId}`;
    const context: StoredModalContext = {
      thread: thread?.toJSON(),
      message: message?.toJSON(),
      channel: channel?.toJSON(),
      callbackUrl,
    };
    try {
      await this._stateAdapter.set(key, context, MODAL_CONTEXT_TTL_MS);
    } catch (err) {
      this.logger.error("Failed to store modal context", {
        contextId,
        error: err,
      });
    }
  }

  private async deleteModalContext(
    adapterName: string,
    contextId: string | undefined
  ): Promise<void> {
    if (!contextId) {
      return;
    }
    try {
      await this._stateAdapter.delete(
        `modal-context:${adapterName}:${contextId}`
      );
    } catch (err) {
      this.logger.error("Failed to delete modal context", {
        contextId,
        error: err,
      });
    }
  }

  /**
   * Atomically claim the one POST to a modal's callbackUrl, so concurrent
   * submits that both read the stored context do not both resume the hook.
   */
  private async claimModalCallback(
    adapterName: string,
    contextId: string | undefined
  ): Promise<boolean> {
    if (!contextId) {
      return false;
    }
    return await this._stateAdapter.setIfNotExists(
      `modal-callback:${adapterName}:${contextId}`,
      true,
      MODAL_CONTEXT_TTL_MS
    );
  }

  /**
   * Retrieve modal context from server-side storage.
   * Called when processing modal submit/close to reconstruct thread/message/channel.
   * The context is deleted separately once the modal closes.
   */
  private async retrieveModalContext(
    adapterName: string,
    contextId?: string
  ): Promise<{
    callbackUrl: string | undefined;
    relatedThread: Thread | undefined;
    relatedMessage: SentMessage | undefined;
    relatedChannel: Channel | undefined;
  }> {
    const empty = {
      callbackUrl: undefined,
      relatedThread: undefined,
      relatedMessage: undefined,
      relatedChannel: undefined,
    };
    if (!contextId) {
      return empty;
    }

    const key = `modal-context:${adapterName}:${contextId}`;
    const stored = await this._stateAdapter.get<StoredModalContext>(key);

    if (!stored) {
      return empty;
    }

    const adapter = this.adapters.get(adapterName);

    // Reconstruct thread with adapter directly (if present)
    let relatedThread: Thread | undefined;
    if (stored.thread) {
      relatedThread = ThreadImpl.fromJSON(
        stored.thread,
        adapter,
        this
      ) as Thread;
    }

    // Reconstruct message if present
    let relatedMessage: SentMessage | undefined;
    if (stored.message && relatedThread) {
      const message = Message.fromJSON(stored.message);
      relatedMessage = (
        relatedThread as ThreadImpl<TState>
      ).createSentMessageFromMessage(message);
    }

    // Reconstruct channel if present
    let relatedChannel: Channel | undefined;
    if (stored.channel) {
      relatedChannel = ChannelImpl.fromJSON(
        stored.channel,
        adapter,
        this
      ) as Channel;
    }

    return {
      callbackUrl: stored.callbackUrl,
      relatedThread,
      relatedMessage,
      relatedChannel,
    };
  }

  /**
   * Handle an action event internally.
   */
  private async handleActionEvent(
    event: Omit<ActionEvent, "thread" | "openModal"> & { adapter: Adapter },
    options: WebhookOptions | undefined
  ): Promise<void> {
    this.logger.debug("Incoming action", {
      adapter: event.adapter.name,
      actionId: event.actionId,
      value: event.value,
      userId: event.user.userId,
      messageId: event.messageId,
      threadId: event.threadId,
    });

    // Skip actions from self (shouldn't happen, but be safe)
    if (event.user.isMe) {
      this.logger.debug("Skipping action from self", {
        actionId: event.actionId,
      });
      return;
    }

    const { callbackToken } = decodeCallbackValue(event.value);

    let resolved: Awaited<ReturnType<typeof resolveCallbackUrl>> = null;
    if (callbackToken) {
      const channelId = event.threadId
        ? event.adapter.channelIdFromThreadId(event.threadId)
        : undefined;
      resolved = await resolveCallbackUrl(callbackToken, this._stateAdapter, {
        actionId: event.actionId,
        channelId,
        threadId: event.threadId,
      });
    }

    const actionEvent = resolved
      ? { ...event, value: resolved.originalValue }
      : event;

    let callbackUrlPromise: Promise<void> | undefined;
    if (resolved && callbackToken) {
      const callbackUrl = resolved.url;
      callbackUrlPromise = (async () => {
        const user = { id: event.user.userId, name: event.user.userName };
        let receipt: string;
        try {
          receipt = await createCallbackReceipt(this._stateAdapter, {
            url: callbackUrl,
            actionId: resolved.actionId,
            user,
            threadId: event.threadId,
            messageId: event.messageId,
            ...(resolved.originalValue !== undefined
              ? { value: resolved.originalValue }
              : {}),
            ...(event.values !== undefined &&
            Object.keys(event.values).length > 0
              ? { values: event.values }
              : {}),
          });
        } catch (error) {
          // Without a receipt the receiver cannot verify the click, so skip
          // the POST and hand the spent token back for the user to retry.
          this.logger.error("Button callbackUrl receipt write failed", {
            callbackOrigin: callbackOrigin(callbackUrl),
            actionId: event.actionId,
            error,
          });
          try {
            await restoreCallbackToken(
              this._stateAdapter,
              callbackToken,
              resolved
            );
          } catch (restoreError) {
            this.logger.error("Button callback token restore failed", {
              callbackOrigin: callbackOrigin(callbackUrl),
              actionId: event.actionId,
              error: restoreError,
            });
          }
          return;
        }

        const { error } = await postToCallbackUrl(callbackUrl, {
          type: "action",
          actionId: resolved.actionId,
          value: resolved.originalValue,
          // Card inputs travel with the click, the same way modal submits
          // forward their values. Absent when the card has none.
          values: event.values,
          user,
          threadId: event.threadId,
          messageId: event.messageId,
          receipt,
        });
        if (error) {
          this.logger.error("Button callbackUrl POST failed", {
            callbackOrigin: callbackOrigin(callbackUrl),
            actionId: event.actionId,
            error,
          });
        }
      })();
    }

    const isSubscribed = false;
    const messageForThread = event.messageId
      ? new Message({
          id: event.messageId,
          threadId: event.threadId,
          text: "",
          formatted: { type: "root", children: [] },
          raw: event.raw,
          author: event.user,
          metadata: { dateSent: new Date(), edited: false },
          attachments: [],
        })
      : undefined;

    // Create thread for the action event (skip for view-based actions with no threadId)
    const thread = event.threadId
      ? await this.createThread(
          event.adapter,
          event.threadId,
          messageForThread,
          isSubscribed
        )
      : null;

    // Build full event with thread and openModal helper
    const fullEvent: ActionEvent = {
      ...actionEvent,
      thread,
      openModal: async (modal) => {
        // Allow if onOpenModal is provided OR triggerId exists
        if (!(event.triggerId || options?.onOpenModal)) {
          this.logger.warn("Cannot open modal: no triggerId available");
          return undefined;
        }
        if (!(options?.onOpenModal || event.adapter.openModal)) {
          this.logger.warn(
            `Cannot open modal: ${event.adapter.name} does not support modals`
          );
          return undefined;
        }

        // Convert JSX to ModalElement if needed (same pattern as thread.post)
        let modalElement: ModalElement = modal as ModalElement;
        if (isJSX(modal)) {
          const converted = toModalElement(modal);
          if (!converted) {
            throw new Error("Invalid JSX element: must be a Modal element");
          }
          modalElement = converted;
        }

        // Store context server-side and pass contextId to adapter
        let message: Message | undefined;
        if (thread) {
          const isEphemeralMessage = event.messageId?.startsWith("ephemeral:");
          if (isEphemeralMessage) {
            const recentMessage = thread.recentMessages[0];
            if (recentMessage && typeof recentMessage.toJSON === "function") {
              message = recentMessage as Message;
            }
          } else if (event.messageId && event.adapter.fetchMessage) {
            const fetched = await event.adapter
              .fetchMessage(event.threadId, event.messageId)
              .catch(() => null);
            if (fetched) {
              message = new Message(fetched);
            } else {
              const recentMessage = thread.recentMessages[0];
              if (recentMessage && typeof recentMessage.toJSON === "function") {
                message = recentMessage as Message;
              }
            }
          }
        }
        const contextId = crypto.randomUUID();
        const channel = thread
          ? ((thread as ThreadImpl<TState>).channel as ChannelImpl<TState>)
          : undefined;
        await this.storeModalContext(
          event.adapter.name,
          contextId,
          thread ? (thread as ThreadImpl<TState>) : undefined,
          message,
          channel,
          modalElement.callbackUrl
        );

        // Use hook if provided, otherwise fall back to adapter.openModal
        if (options?.onOpenModal) {
          return options.onOpenModal(modalElement, contextId);
        }
        if (event.triggerId && event.adapter.openModal) {
          return event.adapter.openModal(
            event.triggerId,
            modalElement,
            contextId
          );
        }
        return undefined;
      },
    };

    // Run matching handlers
    this.logger.debug("Checking action handlers", {
      handlerCount: this.actionHandlers.length,
      actionId: event.actionId,
    });

    for (const { actionIds, handler } of this.actionHandlers) {
      // If no action ID filter, run handler for all actions
      if (actionIds.length === 0) {
        this.logger.debug("Running catch-all action handler");
        await this.traceHandler("onAction", fullEvent.adapter, () =>
          handler(fullEvent)
        );
        continue;
      }

      // Check if the action matches any of the specified action IDs
      if (actionIds.includes(event.actionId)) {
        this.logger.debug("Running matched action handler", {
          actionId: event.actionId,
        });
        await this.traceHandler("onAction", fullEvent.adapter, () =>
          handler(fullEvent)
        );
      }
    }

    if (callbackUrlPromise) {
      await callbackUrlPromise;
    }
  }

  /**
   * Handle a reaction event internally.
   */
  private async handleReactionEvent(
    event: Omit<ReactionEvent, "adapter" | "thread"> & { adapter?: Adapter },
    claim?: () => Promise<boolean>
  ): Promise<void> {
    this.logger.debug("Incoming reaction", {
      adapter: event.adapter?.name,
      emoji: event.emoji,
      rawEmoji: event.rawEmoji,
      added: event.added,
      user: event.user.userName,
      messageId: event.messageId,
      threadId: event.threadId,
    });

    // Skip reactions from self
    if (event.user.isMe) {
      this.logger.debug("Skipping reaction from self", {
        emoji: event.emoji,
      });
      return;
    }

    // Adapter is required for thread creation
    if (!event.adapter) {
      this.logger.error("Reaction event missing adapter");
      return;
    }

    // Create thread for the reaction event
    const isSubscribed = await this._stateAdapter.isSubscribed(event.threadId);
    const thread = await this.createThread(
      event.adapter,
      event.threadId,
      event.message,
      isSubscribed
    );

    // Build full event with thread and adapter
    const fullEvent: ReactionEvent = {
      ...event,
      adapter: event.adapter,
      thread,
    };

    if (claim && !(await claim())) {
      this.logger.debug("Skipping duplicate reaction", {
        messageId: event.messageId,
      });
      return;
    }

    // Run matching handlers
    this.logger.debug("Checking reaction handlers", {
      handlerCount: this.reactionHandlers.length,
      emoji: event.emoji.name,
      rawEmoji: event.rawEmoji,
    });

    for (const { emoji: emojiFilter, handler } of this.reactionHandlers) {
      // If no emoji filter, run handler for all reactions
      if (emojiFilter.length === 0) {
        this.logger.debug("Running catch-all reaction handler");
        await this.traceHandler("onReaction", fullEvent.adapter, () =>
          handler(fullEvent)
        );
        continue;
      }

      // Check if the reaction matches any of the specified emoji
      const matches = emojiFilter.some((filter) => {
        // EmojiValue object identity comparison (recommended)
        if (filter === fullEvent.emoji) {
          return true;
        }

        // String comparison: check against emoji name or rawEmoji
        const filterName = typeof filter === "string" ? filter : filter.name;
        return (
          filterName === fullEvent.emoji.name ||
          filterName === fullEvent.rawEmoji
        );
      });

      this.logger.debug("Reaction filter check", {
        filterEmoji: emojiFilter.map((e) =>
          typeof e === "string" ? e : e.name
        ),
        eventEmoji: fullEvent.emoji.name,
        matches,
      });

      if (matches) {
        this.logger.debug("Running matched reaction handler");
        await this.traceHandler("onReaction", fullEvent.adapter, () =>
          handler(fullEvent)
        );
      }
    }
  }

  getState(): StateAdapter {
    return this._stateAdapter;
  }

  /**
   * Streaming defaults applied to restored threads.
   * @internal Used by ThreadImpl via the ChatSingleton interface.
   */
  getStreamingOptions() {
    return {
      updateIntervalMs: this._streamingUpdateIntervalMs,
      fallbackStreamingPlaceholderText: this._fallbackStreamingPlaceholderText,
    };
  }

  /**
   * Whether this exact adapter instance is registered with this Chat.
   * @internal Used by ThreadImpl and ChannelImpl to verify restored ownership.
   */
  ownsAdapter(adapter: Adapter): boolean {
    for (const registered of this.adapters.values()) {
      if (registered === adapter) {
        return true;
      }
    }
    return false;
  }

  getUserName(): string {
    return this.userName;
  }

  getLogger(prefix?: string): Logger {
    if (prefix) {
      return this.logger.child(prefix);
    }
    return this.logger;
  }

  /**
   * Open a direct message conversation with a user.
   *
   * Accepts either a user ID string or an Author object (from message.author or event.user).
   *
   * The adapter is automatically inferred from the userId format:
   * - Slack: `U...` (e.g., "U00FAKEUSER1")
   * - Teams: `29:...` (e.g., "29:198PbJuw...")
   * - Google Chat: `users/...` (e.g., "users/100000000000000000001")
   * - Discord: numeric snowflake (e.g., "1033044521375764530")
   *
   * Pass `{ adapter }` to skip inference: a registered adapter key, or the
   * adapter instance itself (in a handler, `thread.adapter`).
   *
   * @param user - Platform-specific user ID string, or an Author object
   * @param options - `adapter`: registered key or adapter instance to use
   * @returns A Thread that can be used to post messages
   *
   * @example
   * ```ts
   * // Using user ID directly
   * const dmThread = await chat.openDM("U123456");
   * await dmThread.post("Hello via DM!");
   *
   * // Using Author object from a message
   * chat.onSubscribedMessage(async (thread, message) => {
   *   const dmThread = await chat.openDM(message.author, {
   *     adapter: thread.adapter,
   *   });
   *   await dmThread.post("Hello via DM!");
   * });
   * ```
   */
  async openDM(
    user: string | Author,
    options?: UserLookupOptions<keyof TAdapters & string>
  ): Promise<Thread<TState>> {
    const userId = typeof user === "string" ? user : user.userId;
    const adapter = this.resolveUserAdapter(userId, options, "openDM");
    if (!adapter.openDM) {
      throw new ChatError(
        `Adapter "${adapter.name}" does not support openDM`,
        "NOT_SUPPORTED"
      );
    }

    const threadId = await adapter.openDM(userId);
    return this.createThread(adapter, threadId, undefined, false);
  }

  /**
   * Look up user information by user ID.
   *
   * The adapter is automatically inferred from the user ID format, or
   * given with `{ adapter }` (a registered key or the adapter instance).
   * Returns user details including email (where available — requires
   * appropriate scopes on some platforms, e.g. `users:read.email` on Slack).
   *
   * @param user - Platform-specific user ID string, or an Author object
   * @param options - `adapter`: registered key or adapter instance to use
   * @returns User info, or null if user not found
   *
   * @example
   * ```typescript
   * const user = await chat.getUser("U123456");
   * console.log(user?.email); // "alice@company.com"
   * ```
   */
  async getUser(
    user: string | Author,
    options?: UserLookupOptions<keyof TAdapters & string>
  ): Promise<UserInfo | null> {
    const userId = typeof user === "string" ? user : user.userId;
    const adapter = this.resolveUserAdapter(userId, options, "getUser");
    if (!adapter.getUser) {
      throw new ChatError(
        `Adapter "${adapter.name}" does not support getUser`,
        "NOT_SUPPORTED"
      );
    }

    return adapter.getUser(userId);
  }

  /**
   * Get a Channel by its channel ID.
   *
   * The adapter is automatically inferred from the channel ID prefix.
   *
   * @param channelId - Channel ID (e.g., "slack:C123ABC", "gchat:spaces/ABC123")
   * @returns A Channel that can be used to list threads, post messages, iterate messages, etc.
   *
   * @example
   * ```typescript
   * const channel = chat.channel("slack:C123ABC");
   *
   * // Iterate messages newest first
   * for await (const msg of channel.messages) {
   *   console.log(msg.text);
   * }
   *
   * // List threads
   * for await (const t of channel.threads()) {
   *   console.log(t.rootMessage.text, t.replyCount);
   * }
   *
   * // Post to channel
   * await channel.post("Hello channel!");
   * ```
   */
  channel(channelId: string): Channel<TState> {
    const adapterName = channelId.split(":")[0];
    if (!adapterName) {
      throw new ChatError(
        `Invalid channel ID: ${channelId}`,
        "INVALID_CHANNEL_ID"
      );
    }

    const adapter = this.adapters.get(adapterName);
    if (!adapter) {
      throw new ChatError(
        `Adapter "${adapterName}" not found for channel ID "${channelId}"`,
        "ADAPTER_NOT_FOUND"
      );
    }

    return new ChannelImpl<TState>({
      telemetry: this.telemetry,
      id: channelId,
      adapter,
      stateAdapter: this._stateAdapter,
      threadHistory: persistsHistory(adapter) ? this._threadHistory : undefined,
    });
  }

  /**
   * Get a Thread handle by its thread ID.
   *
   * The adapter is automatically inferred from the thread ID prefix.
   *
   * @param threadId - Full thread ID (e.g., "slack:C123ABC:1234567890.123456")
   * @returns A Thread that can be used to post messages, subscribe, etc.
   *
   * @example
   * ```typescript
   * const thread = chat.thread("slack:C123ABC:1234567890.123456");
   * await thread.post("Hello from outside a webhook!");
   * ```
   */
  thread(threadId: string): Thread<TState> {
    const adapter = this.resolveAdapterForThread(threadId);
    return this.createThread(adapter, threadId, undefined, false);
  }

  private resolveAdapterForThread(threadId: string): Adapter {
    const adapterName = threadId.split(":")[0];
    if (!adapterName) {
      throw new ChatError(
        `Invalid thread ID: ${threadId}`,
        "INVALID_THREAD_ID"
      );
    }

    const adapter = this.adapters.get(adapterName);
    if (!adapter) {
      throw new ChatError(
        `Adapter "${adapterName}" not found for thread ID "${threadId}"`,
        "ADAPTER_NOT_FOUND"
      );
    }

    return adapter;
  }

  /**
   * Pick the adapter for a user ID: the one given in `options.adapter`
   * (a registered key, or an adapter instance registered with this Chat),
   * else the one inferred from the ID.
   */
  private resolveUserAdapter(
    userId: string,
    options: UserLookupOptions | undefined,
    method: "openDM" | "getUser"
  ): Adapter {
    const target = options?.adapter;
    if (target === undefined) {
      return this.inferAdapterFromUserId(userId, method);
    }

    if (typeof target === "string") {
      const adapter = this.adapters.get(target);
      if (adapter) {
        return adapter;
      }
    } else if (this.ownsAdapter(target)) {
      return target;
    }

    throw new ChatError(
      "Adapter is not registered with this Chat instance",
      "ADAPTER_NOT_FOUND"
    );
  }

  /**
   * Infer which adapter to use based on the userId format.
   */
  private inferAdapterFromUserId(
    userId: string,
    method: "openDM" | "getUser"
  ): Adapter {
    // Unique-prefix formats — no collision possible across adapters

    // Google Chat: "users/123456789"
    if (userId.startsWith("users/")) {
      const adapter = this.adapters.get("gchat");
      if (adapter) {
        return adapter;
      }
    }

    // Teams: "29:base64string..."
    if (userId.startsWith("29:")) {
      const adapter = this.adapters.get("teams");
      if (adapter) {
        return adapter;
      }
    }

    // Linear: UUID v4 (e.g., "8f1f3c7e-d4e1-4f9a-bf2b-1c3d4e5f6a7b")
    if (LINEAR_UUID_REGEX.test(userId)) {
      const adapter = this.adapters.get("linear");
      if (adapter) {
        return adapter;
      }
    }

    // Slack: "U..." or "W..." (uppercase, alphanumeric, 7+ chars total)
    // — never lowercase, so won't collide with GitHub logins like "user123"
    if (SLACK_USER_ID_REGEX.test(userId)) {
      const adapter = this.adapters.get("slack");
      if (adapter) {
        return adapter;
      }
    }

    // Numeric IDs are shared by Discord (17-19 digit snowflakes), Telegram
    // (positive integer up to 52 bits), and GitHub (numeric account_id).
    // Disambiguate by which adapters the caller actually registered.
    if (NUMERIC_REGEX.test(userId)) {
      const candidates: string[] = [];
      if (
        DISCORD_SNOWFLAKE_REGEX.test(userId) &&
        this.adapters.has("discord")
      ) {
        candidates.push("discord");
      }
      if (this.adapters.has("telegram")) {
        candidates.push("telegram");
      }
      if (this.adapters.has("github")) {
        candidates.push("github");
      }

      if (candidates.length === 1) {
        const adapter = this.adapters.get(candidates[0] as string);
        if (adapter) {
          return adapter;
        }
      }
      if (candidates.length > 1) {
        throw new ChatError(
          `Numeric userId "${userId}" is ambiguous between adapters: ${candidates.join(", ")}. Pass the adapter, e.g. \`chat.${method}(userId, { adapter: "${candidates[0]}" })\`, or \`{ adapter: thread.adapter }\` in a handler.`,
          "AMBIGUOUS_USER_ID"
        );
      }
    }

    throw new ChatError(
      `Cannot infer adapter from userId "${userId}". Expected: Slack ("U..."), Teams ("29:..."), Google Chat ("users/..."), Linear (UUID), or Discord/Telegram/GitHub (numeric). For other formats, pass the adapter, e.g. \`chat.${method}(userId, { adapter: "twilio" })\`, or \`{ adapter: thread.adapter }\` in a handler.`,
      "UNKNOWN_USER_ID_FORMAT"
    );
  }

  /**
   * Resolve the lock key for a message based on lock scope.
   * With 'thread' scope, uses threadId. With 'channel' scope,
   * uses channelId (derived via adapter.channelIdFromThreadId).
   * Adapters can namespace the key with their authenticated tenant scope.
   */
  private async getLockKey(
    adapter: Adapter,
    threadId: string,
    concurrencyScope: string | undefined
  ): Promise<string> {
    const channelId = adapter.channelIdFromThreadId(threadId);

    let scope: LockScope;
    if (typeof this._lockScope === "function") {
      const isDM = adapter.isDM?.(threadId) ?? false;
      scope = await this._lockScope({
        adapter,
        channelId,
        isDM,
        threadId,
      });
    } else {
      scope = this._lockScope ?? adapter.lockScope ?? "thread";
    }

    return this.concurrencyKey(
      adapter,
      scope === "channel" ? channelId : threadId,
      concurrencyScope
    );
  }

  private resolveConcurrencyStrategy(adapter: Adapter): ConcurrencyStrategy {
    const strategy = this._concurrencyStrategy;
    if (
      adapter.supportsQueuedMessages === false &&
      isQueuedStrategy(strategy)
    ) {
      return "concurrent";
    }
    return strategy;
  }

  private resolveConcurrencyScope(adapter: Adapter): string | undefined {
    return adapter.getConcurrencyScope?.();
  }

  private concurrencyKey(
    adapter: Adapter,
    key: string,
    scope: string | undefined
  ): string {
    return scope === undefined
      ? key
      : `concurrency:${JSON.stringify([adapter.name, scope, key])}`;
  }

  /**
   * Handle an incoming message from an adapter.
   * This is called by adapters when they receive a webhook.
   *
   * The Chat class handles common concerns centrally:
   * - Deduplication: Same message may arrive multiple times (e.g., Slack sends
   *   both `message` and `app_mention` events, GChat sends direct webhook + Pub/Sub)
   * - Bot filtering: Messages from the bot itself are skipped
   * - Concurrency: Controlled by `concurrency` config (drop, queue, debounce, burst, concurrent)
   */
  handleIncomingMessage(
    adapter: Adapter,
    threadId: string,
    message: Message
  ): Promise<void> {
    const route = (delivery: Delivery) =>
      runInConversation(threadId, () =>
        this.routeIncomingMessage(adapter, threadId, message, delivery)
      );
    const traced = claimTracedDelivery(this);
    return traced ? route(traced) : this.traceMessage(adapter, route);
  }

  private traceMessage(
    adapter: Adapter,
    process: (delivery: Delivery) => Promise<void>
  ) {
    const delivery: Delivery = { dropped: false };
    const dropped = { "chat.outcome": "dropped" };
    return traceOperation(
      this.telemetry,
      "chat.processMessage",
      {
        "chat.platform": adapter.name,
        "chat.event": "message",
        "chat.concurrency": this.resolveConcurrencyStrategy(adapter),
      },
      () => runAsOwnDelivery(() => process(delivery)),
      () => (delivery.dropped ? dropped : undefined),
      (error) =>
        delivery.rejection !== undefined && error === delivery.rejection
          ? dropped
          : undefined
    );
  }

  private async routeIncomingMessage(
    adapter: Adapter,
    threadId: string,
    message: Message,
    delivery: Delivery,
    deduplicate = true
  ): Promise<void> {
    setMessageAdapter(message, adapter);

    this.logger.debug("Incoming message", {
      adapter: adapter.name,
      threadId,
      messageId: message.id,
      isBot: message.author.isBot,
      isMe: message.author.isMe,
    });

    // Skip messages from self (bot's own messages)
    if (message.author.isMe) {
      this.logger.debug("Skipping message from self (isMe=true)", {
        adapter: adapter.name,
        threadId,
        author: message.author.userName,
      });
      return;
    }

    const scope = this.resolveConcurrencyScope(adapter);

    if (!deduplicate) {
      await this.dispatchIncomingMessage(
        adapter,
        threadId,
        message,
        scope,
        delivery
      );
      return;
    }

    // Deduplicate messages atomically - same message can arrive via multiple paths
    // (e.g., Slack message + app_mention events, GChat direct webhook + Pub/Sub)
    const dedupeKey = this.concurrencyKey(
      adapter,
      `dedupe:${adapter.name}:${message.id}`,
      scope
    );
    const isFirstProcess = await traceOperation(
      this.telemetry,
      "chat.deduplicate",
      { "chat.platform": adapter.name },
      () =>
        this._stateAdapter.setIfNotExists(dedupeKey, true, this._dedupeTtlMs),
      (first) => ({ "chat.duplicate": !first })
    );
    if (!isFirstProcess) {
      this.logger.debug("Skipping duplicate message", {
        adapter: adapter.name,
        messageId: message.id,
      });
      return;
    }

    await this.dispatchIncomingMessage(
      adapter,
      threadId,
      message,
      scope,
      delivery
    );
  }

  private async dispatchIncomingMessage(
    adapter: Adapter,
    threadId: string,
    message: Message,
    scope: string | undefined,
    delivery: Delivery
  ): Promise<void> {
    // Persist incoming message BEFORE acquiring the lock.
    // If the lock is already held (e.g., bot is processing a previous message),
    // we still want to save this message to history so it's not lost.
    if (persistsHistory(adapter)) {
      const channelId = adapter.channelIdFromThreadId(threadId);
      const appends = [this._threadHistory.append(threadId, message)];
      if (channelId !== threadId) {
        appends.push(this._threadHistory.append(channelId, message));
      }
      await Promise.all(appends);
    }

    // Resolve lock key based on lock scope (thread vs channel)
    const lockKey = await this.getLockKey(adapter, threadId, scope);

    // Route to the appropriate concurrency strategy
    const strategy = this.resolveConcurrencyStrategy(adapter);

    if (strategy === "concurrent") {
      await this.handleConcurrent(adapter, threadId, message, scope);
      return;
    }

    if (isQueuedStrategy(strategy)) {
      await this.handleQueueOrDebounce(
        adapter,
        threadId,
        lockKey,
        message,
        strategy,
        scope,
        delivery
      );
      return;
    }

    // Default: 'drop' strategy (original behavior)
    await this.handleDrop(adapter, threadId, lockKey, message, scope, delivery);
  }

  /**
   * Handle a normalized message update from an adapter.
   *
   * Updates are lifecycle notifications, so they bypass subscription, mention,
   * pattern, dedupe, and lock routing used for newly-created messages.
   */
  private async handleMessageUpdated(
    adapter: Adapter,
    threadId: string,
    message: Message,
    previousMessage?: Message
  ): Promise<void> {
    setMessageAdapter(message, adapter);

    this.logger.debug("Incoming message update", {
      adapter: adapter.name,
      isBot: message.author.isBot,
      isMe: message.author.isMe,
    });

    // Skip the bot's own edits, matching processMessage. Post-and-edit
    // streaming drives chat.update repeatedly, and Slack emits a
    // message_changed for each one, so without this a single streamed reply
    // fires this handler once per delta on the bot's own message.
    if (message.author.isMe) {
      this.logger.debug("Skipping message update from self (isMe=true)", {
        adapter: adapter.name,
      });
      return;
    }

    const isSubscribed = await this._stateAdapter.isSubscribed(threadId);
    const thread = this.createThread(adapter, threadId, message, isSubscribed);
    await this.resolveMessageIdentity(adapter, threadId, message);

    await runInConversation(threadId, async () => {
      for (const handler of this.messageUpdatedHandlers) {
        await this.traceHandler("onMessageUpdated", adapter, () =>
          handler(thread, message, previousMessage)
        );
      }
    });
  }

  /**
   * Handle a normalized message delete from an adapter.
   *
   * Deletes often do not include a message body, so the event carries platform
   * IDs directly and does not construct a Thread unless the app chooses to.
   */
  private async handleMessageDeleted(
    event: Omit<MessageDeletedEvent, "adapter" | "platform"> & {
      adapter: Adapter;
      platform?: string;
    }
  ): Promise<void> {
    if (event.previousMessage) {
      setMessageAdapter(event.previousMessage, event.adapter);
    }

    this.logger.debug("Incoming message delete", {
      adapter: event.adapter.name,
      threadId: event.threadId,
      messageId: event.messageId,
      channelId: event.channelId,
    });

    const normalized: MessageDeletedEvent = {
      ...event,
      platform: event.platform ?? event.adapter.name,
    };

    await runInConversation(event.threadId, async () => {
      for (const handler of this.messageDeletedHandlers) {
        await this.traceHandler("onMessageDeleted", event.adapter, () =>
          handler(normalized)
        );
      }
    });
  }

  private record(event: ChatTelemetryEvent) {
    try {
      this.telemetry?.record?.(event);
    } catch {
      // Telemetry must not affect dispatch or lock cleanup.
    }
  }

  private recordEnqueued(adapter: Adapter, depth: number) {
    this.record({
      type: "message.enqueued",
      platform: adapter.name,
      strategy: this._concurrencyStrategy,
      depth,
    });
  }

  private acquireLock(adapter: Adapter, lockKey: string) {
    return traceOperation(
      this.telemetry,
      "chat.acquireLock",
      { "chat.platform": adapter.name },
      () => this._stateAdapter.acquireLock(lockKey, DEFAULT_LOCK_TTL_MS),
      (lock) => ({ "chat.lock.acquired": Boolean(lock) })
    );
  }

  /**
   * Drop strategy: acquire lock or fail. Original behavior.
   */
  private async handleDrop(
    adapter: Adapter,
    threadId: string,
    lockKey: string,
    message: Message,
    scope: string | undefined,
    delivery: Delivery
  ): Promise<void> {
    let lock = await this.acquireLock(adapter, lockKey);
    if (!lock) {
      // Legacy onLockConflict support
      const resolution =
        typeof this._onLockConflict === "function"
          ? await this._onLockConflict(threadId, message)
          : (this._onLockConflict ?? "drop");
      if (resolution === "force") {
        this.logger.info("Force-releasing lock on thread", {
          threadId,
          lockKey,
        });
        await this._stateAdapter.forceReleaseLock(lockKey);
        lock = await this.acquireLock(adapter, lockKey);
      }
      if (!lock) {
        this.record({
          type: "message.dropped",
          platform: adapter.name,
          strategy: "drop",
          reason: "lock_conflict",
        });
        this.logger.warn("Could not acquire lock on thread", {
          threadId,
          lockKey,
        });
        delivery.rejection = new LockError(
          `Could not acquire lock on thread ${threadId}. Another instance may be processing.`
        );
        throw delivery.rejection;
      }
    }

    this.logger.debug("Lock acquired", {
      threadId,
      lockKey,
      token: lock.token,
    });

    await this.withHeldLock(adapter, lock, threadId, lockKey, () =>
      this.dispatchToHandlers(adapter, threadId, message, scope)
    );
  }

  /**
   * Queue/Debounce strategy: enqueue if lock is busy, drain after processing.
   */
  private async handleQueueOrDebounce(
    adapter: Adapter,
    threadId: string,
    lockKey: string,
    message: Message,
    strategy: "queue" | "debounce" | "burst",
    scope: string | undefined,
    delivery: Delivery
  ): Promise<void> {
    const { maxQueueSize, queueEntryTtlMs, onQueueFull, debounceMs } =
      this._concurrencyConfig;

    const enqueue = async () => {
      const depth = await this._stateAdapter.enqueue(
        lockKey,
        {
          message,
          enqueuedAt: Date.now(),
          expiresAt: Date.now() + queueEntryTtlMs,
        },
        maxQueueSize
      );
      this.recordEnqueued(adapter, depth);
      return depth;
    };

    let lock = await this.acquireLock(adapter, lockKey);
    let processIncoming = Boolean(lock);
    if (!lock) {
      // Lock is busy — enqueue this message for later processing
      if (
        strategy !== "debounce" &&
        onQueueFull === "drop-newest" &&
        (await this._stateAdapter.queueDepth(lockKey)) >= maxQueueSize
      ) {
        delivery.dropped = true;
        this.record({
          type: "message.dropped",
          platform: adapter.name,
          strategy,
          reason: "queue_full",
        });
        this.logger.info("message-dropped", {
          threadId,
          lockKey,
          messageId: message.id,
          reason: "queue-full",
        });
        return;
      }

      const newDepth = await enqueue();
      this.logger.info(
        strategy === "debounce" ? "message-debounce-reset" : "message-queued",
        {
          threadId,
          lockKey,
          messageId: message.id,
          queueDepth: newDepth,
        }
      );

      // The holder may have released before our enqueue landed. If the lock
      // is still busy, the holder will check the queue after releasing it.
      lock = await this.acquireLock(adapter, lockKey);
    }

    // A failed handler must not strand messages that arrived while it ran.
    // Keep the first rejection for the caller, but never retry the failed turn.
    const outcome: HandlerFailure = {};
    const dispatch: QueueDispatch = async (id, entry, context) => {
      const failure: HandlerFailure = {};
      try {
        await this.dispatchToHandlers(
          adapter,
          id,
          entry,
          scope,
          context,
          failure
        );
      } catch (error) {
        // Only a registered handler's own rejection is safe to drain past.
        // Routing or adapter failures can affect every remaining entry.
        if (!("error" in failure && Object.is(failure.error, error))) {
          throw error;
        }
        if ("error" in outcome) {
          this.logger.error("Queued message handler failed", {
            error,
            threadId: id,
          });
        } else {
          outcome.error = error;
        }
      }
    };

    let ownershipLost = false;
    const processBatch = async (heartbeat: LockHeartbeat) => {
      if (processIncoming && strategy === "queue") {
        await dispatch(threadId, message);
      } else if (processIncoming) {
        await enqueue();
        this.logger.info("message-debouncing", {
          threadId,
          lockKey,
          messageId: message.id,
          debounceMs,
        });
      } else if (
        strategy !== "queue" &&
        (await this._stateAdapter.queueDepth(lockKey)) === 0
      ) {
        // Another worker drained the queue before we got the lock. Starting
        // a timer now would shorten the next batch's collection window.
        ownershipLost = heartbeat.isOwnershipLost();
        return;
      }

      if (strategy === "debounce") {
        await this.debounceLoop(heartbeat, adapter, lockKey, dispatch);
      } else {
        if (strategy === "burst") {
          await sleep(debounceMs);
        }
        await this.drainQueue(heartbeat, adapter, lockKey, dispatch);
      }
      ownershipLost = heartbeat.isOwnershipLost();
    };

    try {
      while (lock) {
        this.logger.debug("Lock acquired", {
          threadId,
          lockKey,
          token: lock.token,
        });
        await this.withHeldLock(adapter, lock, threadId, lockKey, processBatch);

        // An enqueue can race the last empty dequeue and lock release. Only
        // drain queued entries on reacquisition, never replay our own message.
        if (
          ownershipLost ||
          (await this._stateAdapter.queueDepth(lockKey)) === 0
        ) {
          break;
        }
        processIncoming = false;
        lock = await this.acquireLock(adapter, lockKey);
      }
    } catch (error) {
      // Stop on state errors rather than looping on a broken adapter.
      if (!("error" in outcome)) {
        throw error;
      }
      this.logger.error("Queue drain failed after handler error", {
        error,
        lockKey,
      });
    }
    if ("error" in outcome) {
      throw outcome.error;
    }
  }

  /**
   * Run `fn` while keeping `lock` alive with a renewal heartbeat, then stop
   * the heartbeat and release the lock. Every lock-holding path must go
   * through this so acquiring a lock is never paired with a missing
   * heartbeat.
   */
  private async withHeldLock(
    adapter: Adapter,
    lock: Lock,
    threadId: string,
    lockKey: string,
    fn: (heartbeat: LockHeartbeat) => Promise<void>
  ): Promise<void> {
    const heartbeat = this.startLockHeartbeat(lock, threadId);
    try {
      await fn(heartbeat);
    } finally {
      await heartbeat.stop();
      await traceOperation(
        this.telemetry,
        "chat.releaseLock",
        { "chat.platform": adapter.name },
        () => this._stateAdapter.releaseLock(lock)
      );
      this.logger.debug("Lock released", { threadId, lockKey });
    }
  }

  private startLockHeartbeat(lock: Lock, threadId: string): LockHeartbeat {
    const { maxLockLifetimeMs } = this._concurrencyConfig;
    const startedAt = Date.now();
    let stopped = false;
    let ownershipLost = false;
    let inFlight: Promise<void> | undefined;
    // Latest instant we know the lock is still ours; refreshed on each
    // successful extend. Once it passes, the lock has lapsed on the backend.
    let heldUntil = lock.expiresAt;

    const heartbeat = setInterval(() => {
      if (inFlight) {
        // The previous extend is still in flight (degraded backend) —
        // don't stack concurrent calls onto it.
        return;
      }
      if (Date.now() - startedAt >= maxLockLifetimeMs) {
        // Renewal cap: let the lock lapse at its TTL so a hung handler
        // can't block the thread forever.
        clearInterval(heartbeat);
        this.logger.warn(
          "Lock heartbeat reached maxLockLifetimeMs — the lock will lapse at its TTL",
          {
            threadId,
            lockKey: lock.threadId,
            token: lock.token,
            maxLockLifetimeMs,
          }
        );
        return;
      }
      inFlight = this._stateAdapter
        .extendLock(lock, DEFAULT_LOCK_TTL_MS)
        .then((extended) => {
          if (extended) {
            heldUntil = Date.now() + DEFAULT_LOCK_TTL_MS;
            return;
          }
          ownershipLost = true;
          clearInterval(heartbeat);
          if (!stopped) {
            this.logger.warn(
              "Lock heartbeat stopped after ownership was lost",
              {
                threadId,
                lockKey: lock.threadId,
                token: lock.token,
              }
            );
          }
        })
        .catch((error) => {
          if (stopped) {
            return;
          }
          if (Date.now() >= heldUntil) {
            ownershipLost = true;
            clearInterval(heartbeat);
            this.logger.warn(
              "Lock lapsed while the heartbeat could not reach the state backend",
              {
                error,
                threadId,
                lockKey: lock.threadId,
                token: lock.token,
              }
            );
          } else {
            this.logger.warn("Lock heartbeat failed", {
              error,
              threadId,
              lockKey: lock.threadId,
              token: lock.token,
            });
          }
        })
        .finally(() => {
          inFlight = undefined;
        });
    }, DEFAULT_LOCK_TTL_MS / 3);
    // Don't pin the process for a hung handler nothing else is waiting on —
    // on exit the lock lapses at its TTL and another instance takes over.
    heartbeat.unref?.();

    return {
      isOwnershipLost: () => ownershipLost || Date.now() >= heldUntil,
      stop: async () => {
        stopped = true;
        clearInterval(heartbeat);
        await inFlight;
      },
    };
  }

  /**
   * Debounce loop: wait for debounceMs, check if newer message arrived,
   * repeat until no new messages, then process the final message.
   */
  private async debounceLoop(
    heartbeat: LockHeartbeat,
    adapter: Adapter,
    lockKey: string,
    dispatch: QueueDispatch
  ): Promise<void> {
    const { debounceMs } = this._concurrencyConfig;
    const skipped: Message[] = [];

    while (true) {
      await sleep(debounceMs);
      if (heartbeat.isOwnershipLost()) {
        // Another instance may hold the lock now — leave the queue to it.
        this.logger.warn(
          "Stopping debounce loop after lock ownership was lost",
          { lockKey }
        );
        return;
      }

      // Atomically take pending messages
      const pending: Array<{ message: Message; expiresAt: number }> = [];
      while (true) {
        const entry = await this._stateAdapter.dequeue(lockKey);
        if (!entry) {
          break;
        }
        const msg = this.rehydrateMessage(entry.message, adapter);
        if (Date.now() <= entry.expiresAt) {
          pending.push({ message: msg, expiresAt: entry.expiresAt });
        } else {
          this.logger.info("message-expired", {
            threadId: msg.threadId,
            lockKey,
            messageId: msg.id,
          });
        }
      }

      if (pending.length === 0) {
        break;
      }

      const latest = pending.at(-1);
      if (!latest) {
        break;
      }
      skipped.push(...pending.slice(0, -1).map((entry) => entry.message));

      // Check if anything new arrived during sleep
      const depth = await this._stateAdapter.queueDepth(lockKey);
      if (depth > 0) {
        // Newer message superseded this one — loop again
        skipped.push(latest.message);
        this.logger.info("message-superseded", {
          threadId: latest.message.threadId,
          lockKey,
          droppedId: latest.message.id,
        });
        continue;
      }

      // Nothing new — this is the final message in the burst
      const messageThreadId = latest.message.threadId;
      const messageSkipped = skipped.filter(
        (message) => message.threadId === messageThreadId
      );
      this.logger.info("message-dequeued", {
        threadId: messageThreadId,
        lockKey,
        messageId: latest.message.id,
      });
      await runInConversation(messageThreadId, () =>
        dispatch(messageThreadId, latest.message, {
          skipped: messageSkipped,
          totalSinceLastHandler: messageSkipped.length + 1,
        })
      );
      skipped.length = 0;
      // Loop again: a message enqueued while the handler ran must be
      // debounced and processed, not stranded until the next webhook.
    }
  }

  /**
   * Drain queue: collect all pending messages, dispatch the latest with
   * skipped context, then check for more.
   */
  private async drainQueue(
    heartbeat: LockHeartbeat,
    adapter: Adapter,
    lockKey: string,
    dispatch: QueueDispatch
  ): Promise<void> {
    while (true) {
      if (heartbeat.isOwnershipLost()) {
        // Another instance may hold the lock now — leave the queue to it.
        this.logger.warn("Stopping queue drain after lock ownership was lost", {
          lockKey,
        });
        return;
      }

      // Collect all pending messages, rehydrating after JSON roundtrip
      const pending: Array<{ message: Message; expiresAt: number }> = [];
      while (true) {
        const entry = await this._stateAdapter.dequeue(lockKey);
        if (!entry) {
          break;
        }
        const msg = this.rehydrateMessage(entry.message, adapter);
        if (Date.now() <= entry.expiresAt) {
          pending.push({ message: msg, expiresAt: entry.expiresAt });
        } else {
          this.logger.info("message-expired", {
            threadId: msg.threadId,
            lockKey,
            messageId: msg.id,
          });
        }
      }

      if (pending.length === 0) {
        return;
      }

      // Latest message is the one we process
      const latest = pending.at(-1);
      if (!latest) {
        return;
      }
      const messageThreadId = latest.message.threadId;
      const skipped = pending
        .slice(0, -1)
        .map((entry) => entry.message)
        .filter((message) => message.threadId === messageThreadId);

      this.logger.info("message-dequeued", {
        threadId: messageThreadId,
        lockKey,
        messageId: latest.message.id,
        skippedCount: skipped.length,
        totalSinceLastHandler: skipped.length + 1,
      });

      const context: MessageContext = {
        skipped,
        totalSinceLastHandler: skipped.length + 1,
      };

      await runInConversation(messageThreadId, () =>
        dispatch(messageThreadId, latest.message, context)
      );

      // After processing, check if MORE messages arrived during this handler
      // (loop continues)
    }
  }

  /**
   * Concurrent strategy: no locking, process immediately — but cap
   * simultaneous handlers per thread at `maxConcurrent` (default Infinity).
   */
  private async handleConcurrent(
    adapter: Adapter,
    threadId: string,
    message: Message,
    scope: string | undefined
  ): Promise<void> {
    const { maxConcurrent } = this._concurrencyConfig;

    if (!Number.isFinite(maxConcurrent)) {
      await this.dispatchToHandlers(adapter, threadId, message, scope);
      return;
    }

    const key = this.concurrencyKey(adapter, threadId, scope);
    await this.acquireConcurrentSlot(key, maxConcurrent);
    try {
      await this.dispatchToHandlers(adapter, threadId, message, scope);
    } finally {
      this.releaseConcurrentSlot(key);
    }
  }

  private acquireConcurrentSlot(
    threadId: string,
    maxConcurrent: number
  ): Promise<void> {
    let slot = this._concurrentSlots.get(threadId);
    if (!slot) {
      slot = { inFlight: 0, waiters: [] };
      this._concurrentSlots.set(threadId, slot);
    }
    if (slot.inFlight < maxConcurrent) {
      slot.inFlight++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      slot.waiters.push(resolve);
    });
  }

  private releaseConcurrentSlot(threadId: string): void {
    const slot = this._concurrentSlots.get(threadId);
    if (!slot) {
      return;
    }
    const next = slot.waiters.shift();
    if (next) {
      // Hand the slot directly to the next waiter; inFlight stays the same.
      next();
      return;
    }
    slot.inFlight--;
    if (slot.inFlight === 0 && slot.waiters.length === 0) {
      this._concurrentSlots.delete(threadId);
    }
  }

  /**
   * Dispatch a message to the appropriate handler chain based on
   * subscription status, mention detection, and pattern matching.
   */
  private async dispatchToHandlers(
    adapter: Adapter,
    threadId: string,
    message: Message,
    scope: string | undefined,
    context?: MessageContext,
    failure?: HandlerFailure
  ): Promise<void> {
    const turnId = randomUUID();
    const controller = new AbortController();
    const messageSignal = adapter.getMessageSignal?.(message);
    const stop = () => controller.abort(messageSignal?.reason);
    const key = this.concurrencyKey(adapter, threadId, scope);
    let controllers = this.activeTurnControllers.get(key);
    if (!controllers) {
      controllers = new Map();
      this.activeTurnControllers.set(key, controllers);
    }
    controllers.set(turnId, controller);

    if (adapter.supportsTurnCancellation) {
      try {
        await this._stateAdapter.set(
          this.activeTurnKey(key),
          turnId,
          ACTIVE_TURN_TTL_MS
        );
      } catch (error) {
        this.logger.warn("Could not publish active turn for cancellation", {
          error,
          threadId,
        });
      }
    }

    const monitorStop = new AbortController();
    const monitor = adapter.supportsTurnCancellation
      ? this.monitorTurnAbort(
          threadId,
          key,
          turnId,
          controller,
          monitorStop.signal
        )
      : Promise.resolve();
    let matched = false;
    let failed = true;
    try {
      if (messageSignal?.aborted) {
        stop();
      } else {
        messageSignal?.addEventListener("abort", stop, { once: true });
      }
      matched = await this.cancellationScopes.run(
        adapter,
        scope,
        controller,
        () =>
          this.dispatchToHandlersWithSignal(
            adapter,
            threadId,
            message,
            controller.signal,
            context,
            failure
          )
      );
      failed = false;
    } finally {
      messageSignal?.removeEventListener("abort", stop);
      if (failed || matched) {
        this.record({
          type: "message.processed",
          platform: adapter.name,
          strategy: this.resolveConcurrencyStrategy(adapter),
          outcome: failed ? "error" : "success",
        });
      }
      monitorStop.abort();
      await monitor;
      controllers.delete(turnId);
      if (controllers.size === 0) {
        this.activeTurnControllers.delete(key);
      }
      if (adapter.supportsTurnCancellation) {
        await this.clearTurnMarkers(threadId, key, turnId);
      }
    }
  }

  private activeTurnKey(threadId: string): string {
    return `active-turn:${threadId}`;
  }

  private abortTurnKey(threadId: string): string {
    return `abort-turn:${threadId}`;
  }

  private async monitorTurnAbort(
    threadId: string,
    turnKey: string,
    turnId: string,
    controller: AbortController,
    stopSignal: AbortSignal
  ): Promise<void> {
    while (!(stopSignal.aborted || controller.signal.aborted)) {
      try {
        const abortedTurnId = await this._stateAdapter.get<string>(
          this.abortTurnKey(turnKey)
        );
        if (abortedTurnId === turnId) {
          controller.abort(turnAbortReason({ type: "turn" }));
          return;
        }
      } catch (error) {
        this.logger.warn("Could not poll turn cancellation state", {
          error,
          threadId,
        });
      }
      if (!stopSignal.aborted) {
        try {
          await this.cancellationScopes.poll(controller);
        } catch (error) {
          this.logger.warn("Could not poll cancellation scopes", {
            error,
            threadId,
          });
        }
        await sleepUntilAbort(ABORT_POLL_INTERVAL_MS, stopSignal);
      }
    }
  }

  private async clearTurnMarkers(
    threadId: string,
    turnKey: string,
    turnId: string
  ): Promise<void> {
    try {
      const activeTurnId = await this._stateAdapter.get<string>(
        this.activeTurnKey(turnKey)
      );
      if (activeTurnId === turnId) {
        await this._stateAdapter.delete(this.activeTurnKey(turnKey));
      }
      const abortedTurnId = await this._stateAdapter.get<string>(
        this.abortTurnKey(turnKey)
      );
      if (abortedTurnId === turnId) {
        await this._stateAdapter.delete(this.abortTurnKey(turnKey));
      }
    } catch (error) {
      this.logger.warn("Could not clear turn cancellation state", {
        error,
        threadId,
      });
    }
  }

  private async dispatchToHandlersWithSignal(
    adapter: Adapter,
    threadId: string,
    message: Message,
    signal: AbortSignal,
    context?: MessageContext,
    failure?: HandlerFailure
  ): Promise<boolean> {
    const hasMention = this.setMentionFlags(adapter, message, context);

    // Check subscription status (needed for createThread optimization)
    const isSubscribed = await this._stateAdapter.isSubscribed(threadId);
    this.logger.debug("Subscription check", {
      threadId,
      isSubscribed,
      subscribedHandlerCount: this.subscribedMessageHandlers.length,
    });

    // Create thread object (with subscription context for optimization)
    const thread = await this.createThread(
      adapter,
      threadId,
      message,
      isSubscribed,
      signal
    );

    await this.resolveMessageIdentity(adapter, threadId, message);

    const dispatch = () =>
      this.runMessageHandlers(
        thread,
        message,
        hasMention,
        isSubscribed,
        context,
        failure
      );
    return adapter.runMessageTurn
      ? adapter.runMessageTurn(thread, message, hasMention, dispatch)
      : dispatch();
  }

  private async runMessageHandlers(
    thread: Thread<TState>,
    message: Message,
    hasMention: boolean,
    isSubscribed: boolean,
    context?: MessageContext,
    failure?: HandlerFailure
  ): Promise<boolean> {
    const { adapter, id: threadId } = thread;
    // Check for DM first - always route to direct message handlers
    const isDM = adapter.isDM?.(threadId) ?? false;
    if (isDM && this.directMessageHandlers.length > 0) {
      this.logger.debug("Direct message received - calling handlers", {
        threadId,
        handlerCount: this.directMessageHandlers.length,
      });
      return this.runHandlers(
        "onDirectMessage",
        this.directMessageHandlers,
        thread,
        message,
        context,
        failure
      );
    }

    // Backward compat: treat DMs as mentions when no DM handlers registered.
    // This is a routing rule, not a detection result, so it deliberately
    // overrides an adapter's `false`: every DM is addressed to the bot.
    if (isDM) {
      message.isMention = true;
    }

    // Check subscription (non-DM threads only)
    if (isSubscribed) {
      this.logger.debug("Message in subscribed thread - calling handlers", {
        threadId,
        handlerCount: this.subscribedMessageHandlers.length,
      });
      return this.runHandlers(
        "onSubscribedMessage",
        this.subscribedMessageHandlers,
        thread,
        message,
        context,
        failure
      );
    }

    // Check for @-mention of bot
    if (message.isMention || (hasMention && this.mentionHandlers.length > 0)) {
      this.logger.debug("Bot mentioned", {
        threadId,
        text: message.text.slice(0, 100),
      });
      return this.runHandlers(
        "onNewMention",
        this.mentionHandlers,
        thread,
        message,
        context,
        failure
      );
    }

    // Check message patterns
    this.logger.debug("Checking message patterns", {
      patternCount: this.messagePatterns.length,
      patterns: this.messagePatterns.map(patternLabel),
      messageText: message.text,
    });
    const matched = await this.runHandlers(
      "onNewMessage",
      this.messagePatterns,
      thread,
      message,
      context,
      failure
    );
    if (!matched) {
      this.logger.debug("No handlers matched message", {
        threadId,
        text: message.text.slice(0, 100),
      });
    }
    return matched;
  }

  private setMentionFlags(
    adapter: Adapter,
    message: Message,
    context?: MessageContext
  ): boolean {
    // An adapter that reads the platform's own mention metadata reports a
    // definitive boolean. Fall back to text detection only when it reports
    // nothing, so a known non-mention is not re-derived from flattened text
    // (where code samples and quoted text can look like a mention).
    message.isMention =
      message.isMention ?? this.detectMention(adapter, message);

    let hasMention = message.isMention === true;
    for (const skipped of context?.skipped ?? []) {
      skipped.isMention =
        skipped.isMention ?? this.detectMention(adapter, skipped);
      hasMention = hasMention || skipped.isMention === true;
    }

    return hasMention;
  }

  private async resolveMessageIdentity(
    adapter: Adapter,
    threadId: string,
    message: Message
  ): Promise<void> {
    // Resolve cross-platform user key (Transcripts API). Cached on the Message
    // instance so handlers and the Transcripts API see the same value without
    // re-invoking the resolver.
    if (!this._identity || message.userKey !== undefined) {
      return;
    }

    try {
      const resolved = await this._identity({
        adapter: adapter.name,
        author: message.author,
        message,
      });
      if (resolved) {
        message.userKey = resolved;
      }
    } catch (err) {
      this.logger.warn("Identity resolver threw; skipping userKey", {
        error: err,
        adapter: adapter.name,
        threadId,
        authorUserId: message.author.userId,
      });
    }
  }

  private createThread(
    adapter: Adapter,
    threadId: string,
    initialMessage: Message | undefined,
    isSubscribedContext = false,
    signal?: AbortSignal,
    currentMessage = initialMessage
  ): Thread<TState> {
    // Parse thread ID to get channel ID with adapter
    const channelId = adapter.channelIdFromThreadId(threadId);

    // Check if this is a DM
    const isDM = adapter.isDM?.(threadId) ?? false;

    // Get channel visibility
    const channelVisibility =
      adapter.getChannelVisibility?.(threadId) ?? "unknown";

    return new ThreadImpl<TState>({
      telemetry: this.telemetry,
      id: threadId,
      adapter,
      channelId,
      stateAdapter: this._stateAdapter,
      initialMessage,
      isSubscribedContext,
      isDM,
      channelVisibility,
      currentMessage,
      signal,
      logger: this.logger,
      streamingUpdateIntervalMs: this._streamingUpdateIntervalMs,
      fallbackStreamingPlaceholderText: this._fallbackStreamingPlaceholderText,
      threadHistory: persistsHistory(adapter) ? this._threadHistory : undefined,
    });
  }

  private detectMention(adapter: Adapter, message: Message): boolean {
    return textMentionsBot(
      message.text,
      adapter.userName || this.userName,
      adapter.botUserId
    );
  }

  /**
   * Reconstruct a proper Message instance from a dequeued entry.
   * After JSON roundtrip through the state adapter, the message is a plain
   * object (not a Message instance). This restores class invariants like
   * `links` defaulting to `[]` and `metadata.dateSent` being a Date.
   */
  private rehydrateMessage(
    raw: Message | Record<string, unknown>,
    adapter?: Adapter
  ): Message {
    let msg: Message;
    if (raw instanceof Message) {
      msg = raw;
    } else {
      // After JSON roundtrip, Message.toJSON() was called during stringify,
      // so the shape matches SerializedMessage
      const obj = raw as Record<string, unknown>;
      if (obj._type === "chat:Message") {
        msg = Message.fromJSON(obj as unknown as SerializedMessage);
      } else {
        // Fallback: plain object that wasn't serialized via toJSON (e.g., in-memory state)
        // Reconstruct with defensive defaults
        const metadata = obj.metadata as Record<string, unknown>;
        const dateSent = metadata.dateSent;
        const editedAt = metadata.editedAt;
        msg = new Message({
          id: obj.id as string,
          threadId: obj.threadId as string,
          text: obj.text as string,
          formatted: obj.formatted as FormattedContent,
          raw: obj.raw,
          author: obj.author as Author,
          metadata: {
            dateSent:
              dateSent instanceof Date
                ? dateSent
                : new Date(dateSent as string),
            edited: metadata.edited as boolean,
            editedAt: editedAt
              ? new Date(
                  editedAt instanceof Date
                    ? editedAt.toISOString()
                    : (editedAt as string)
                )
              : undefined,
          },
          attachments: (obj.attachments as Attachment[]) ?? [],
          replyTo: obj.replyTo as Message | undefined,
          isMention: obj.isMention as boolean | undefined,
          links: (obj.links as LinkPreview[] | undefined) ?? [],
        });
      }
    }

    const rehydrate = adapter?.rehydrateAttachment?.bind(adapter);
    if (rehydrate && msg.attachments.length > 0) {
      msg.attachments = msg.attachments.map((att, index) =>
        att.fetchData ? att : rehydrate(att, { raw: msg.raw, index })
      );
    }

    if (msg.replyTo) {
      msg.replyTo = this.rehydrateMessage(msg.replyTo, adapter);
    }

    if (adapter) {
      setMessageAdapter(msg, adapter);
    }

    return msg;
  }

  private traceHandler<T>(
    name: string,
    adapter: Adapter,
    handler: () => T | Promise<T>
  ) {
    if (!this.telemetry) {
      return handler();
    }
    return traceOperation(
      this.telemetry,
      `chat.${name}`,
      { "chat.platform": adapter.name },
      async () => await handler()
    );
  }

  private async runHandlers(
    name:
      | "onDirectMessage"
      | "onSubscribedMessage"
      | "onNewMention"
      | "onNewMessage",
    handlers: MessageRegistration<TState>[],
    thread: Thread<TState>,
    message: Message,
    context?: MessageContext,
    failure?: HandlerFailure
  ): Promise<boolean> {
    let matched = false;
    for (const registration of handlers) {
      const { filter, handler, pattern } = registration;
      if (pattern?.global || pattern?.sticky) {
        pattern.lastIndex = 0;
      }
      const matches = filter
        ? await filter(thread, message, context)
        : !pattern || pattern.test(message.text);
      if (name === "onNewMessage") {
        this.logger.debug("Pattern test", {
          pattern: patternLabel(registration),
          text: message.text,
          matches,
        });
      }
      if (!matches) {
        continue;
      }
      matched = true;
      await this.traceHandler(name, thread.adapter, async () => {
        try {
          await handler(thread, message, context);
        } catch (error) {
          if (failure) {
            failure.error = error;
          }
          throw error;
        }
      });
    }
    return matched;
  }
}
