import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { ValidationError } from "@chat-adapter/shared";
import type {
  ActionEvent,
  Adapter,
  ChatInstance,
  Logger,
  Message,
  Thread,
  TurnAbortSource,
} from "chat";
import { createCodeViews } from "./code-views";
import { isRecord, type SlackEvent } from "./event";
import type { SlackAdapter } from "./index";
import type {
  SlackCode,
  SlackCodeActionOptions,
  SlackCodeCreateOptions,
  SlackCodeSession,
  SlackCodeViews,
} from "./types";

interface CodeHost {
  /** Return a session to active without the checks that block handler output. */
  activate(channel: string, threadTs: string): Promise<void>;
  adapter: SlackAdapter;
  call(
    method: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown>;
  chat(): ChatInstance;
  info(channel: string): Promise<unknown>;
  logger: Logger;
}

interface CodeTurn {
  adapter: Adapter;
  channel?: string;
  message: Message;
  /** Thread sessions outside the code channel that this turn marked as processing. */
  processing: Map<string, [channel: string, threadTs: string]>;
  replyThread?: string;
  signal: AbortSignal;
  /** Set when Slack reports the user's Stop before the stop event aborts the signal. */
  stop: { reason?: DOMException };
}

const LOOKUP_RETRY_MS = 60 * 1000;

function scope(channel: string, threadTs?: string): string {
  return threadTs ? `code:${channel}:${threadTs}` : `code:${channel}`;
}

/** What stopped the signal, when Chat recorded it on the abort reason. */
export function abortSource(
  signal: AbortSignal | undefined
): TurnAbortSource | undefined {
  const reason: unknown = signal?.reason;
  const source = isRecord(reason) ? reason.turnAbort : undefined;
  if (!isRecord(source)) {
    return;
  }
  if (source.type === "turn") {
    return { type: "turn" };
  }
  if (source.type === "scope" && typeof source.id === "string") {
    return { type: "scope", id: source.id };
  }
}

/** A channel is one session, even when the reply belongs under a specific message. */
export class SlackCodeChannels implements SlackCode {
  private readonly turn = new AsyncLocalStorage<CodeTurn>();
  private readonly host: CodeHost;
  private readonly arrivals = new Map<
    string,
    { promise: Promise<void>; resolve: () => void }
  >();

  constructor(host: CodeHost) {
    this.host = host;
  }

  threadId(channel: string): string {
    const installation = this.host.adapter.getConcurrencyScope();
    // Chat scopes its locks by installation, but subscriptions and thread state
    // use the thread ID itself. Keep the raw channel at its usual position.
    const suffix = installation
      ? `:code-${createHash("sha256").update(installation).digest("hex")}`
      : "";
    return `slack:${channel}:${suffix}`;
  }

  private cacheKey(channel: string): string {
    return `slack:code:${this.threadId(channel)}`;
  }

  /**
   * Whether the channel is a code channel. Without `discover` only the cache is
   * read. A failed lookup is not repeated for a minute unless `retry` is set,
   * and reads as false in the meantime.
   */
  async identify(
    channel: string,
    discover: boolean,
    retry = false
  ): Promise<boolean> {
    if (channel.startsWith("D")) {
      return false;
    }
    const state = this.host.chat().getState();
    const key = this.cacheKey(channel);
    const cached = await state.get<boolean>(key);
    if (cached !== null || !discover) {
      return cached === true;
    }
    const failedKey = `${key}:lookup-failed`;
    if (!retry && (await state.get<boolean>(failedKey))) {
      this.host.logger.debug(
        "Slack Code channel lookup skipped after a recent failure",
        { channel }
      );
      return false;
    }
    let info: unknown;
    try {
      info = await this.host.info(channel);
    } catch (error) {
      await state.set(failedKey, true, LOOKUP_RETRY_MS);
      throw error;
    }
    if (!isRecord(info)) {
      throw new ValidationError(
        "slack",
        "Missing channel in conversations.info response"
      );
    }
    const properties = info.properties;
    const code =
      isRecord(properties) &&
      isRecord(properties.record_channel) &&
      properties.record_channel.record_type === "agent_channel";
    // Slack's record type is permanent. Avoid repeated lookups in busy regular channels.
    await state.set(key, code, code ? undefined : 5 * 60 * 1000);
    return code;
  }

  isActive(channel: string): boolean {
    return this.turn.getStore()?.channel === channel;
  }

  /**
   * Resolves once the turn for this message has subscribed and bound its
   * scopes, so the next message in the channel is routed against that state.
   * Call `arrived` when the message turns out not to start a turn.
   */
  arrival(threadId: string, messageId: string): Promise<void> {
    const key = `${threadId} ${messageId}`;
    let entry = this.arrivals.get(key);
    if (!entry) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      entry = { promise, resolve };
      this.arrivals.set(key, entry);
    }
    return entry.promise;
  }

  arrived(threadId: string, messageId: string): void {
    const key = `${threadId} ${messageId}`;
    this.arrivals.get(key)?.resolve();
    this.arrivals.delete(key);
  }

  /**
   * Whether a thread ID addresses the channel's session. Inside a bound turn
   * every thread in the channel does, including a reply under a message.
   */
  async isSession(channel: string, threadTs: string): Promise<boolean> {
    return (
      this.isActive(channel) ||
      (!threadTs && (await this.identify(channel, false)))
    );
  }

  /** Remember a thread session this turn set to processing, or forget it once reset. */
  trackProcessing(channel: string, threadTs: string, processing: boolean) {
    const turn = this.turn.getStore();
    if (!turn || turn.channel === channel) {
      return;
    }
    const key = `${channel}:${threadTs}`;
    if (processing) {
      turn.processing.set(key, [channel, threadTs]);
    } else {
      turn.processing.delete(key);
    }
  }

  signal(channel: string): AbortSignal | undefined {
    return this.isActive(channel) ? this.turn.getStore()?.signal : undefined;
  }

  /** Whether the turn bound to this channel has been stopped. */
  isStopped(channel: string): boolean {
    const turn = this.turn.getStore();
    return (
      turn?.channel === channel &&
      (turn.signal.aborted || turn.stop.reason !== undefined)
    );
  }

  /** Throw the stop reason once the turn bound to this channel has been stopped. */
  assertRunning(channel: string): void {
    const turn = this.turn.getStore();
    if (turn?.channel !== channel) {
      return;
    }
    if (turn.stop.reason) {
      throw turn.stop.reason;
    }
    turn.signal.throwIfAborted();
  }

  /**
   * Record that Slack reported the user's Stop to a call in this turn, and
   * return the reason to throw. The stop event may not have arrived yet.
   */
  userStopped(channel: string): DOMException | undefined {
    const turn = this.turn.getStore();
    if (turn?.channel !== channel) {
      return;
    }
    turn.stop.reason ??= new DOMException(
      "The user stopped this Slack session",
      "AbortError"
    );
    return turn.stop.reason;
  }

  replyThread(channel: string): string | undefined {
    return this.isActive(channel)
      ? this.turn.getStore()?.replyThread
      : undefined;
  }

  atRoot<T>(post: () => Promise<T>): Promise<T> {
    const turn = this.turn.getStore();
    return turn?.replyThread
      ? this.turn.run({ ...turn, replyThread: undefined }, post)
      : post();
  }

  async run(
    thread: Thread<unknown>,
    message: Message,
    hasMention: boolean,
    dispatch: () => Promise<boolean>
  ): Promise<boolean> {
    const context: CodeTurn = {
      adapter: thread.adapter,
      message,
      processing: new Map(),
      signal: thread.signal,
      stop: {},
    };
    const { channel, threadTs } = this.host.adapter.decodeThreadId(thread.id);
    let started = false;
    try {
      try {
        if (
          !(threadTs || thread.isDM) &&
          thread.id === this.threadId(channel)
        ) {
          const event = message.raw as SlackEvent;
          context.replyThread =
            event.thread_ts !== event.ts ? event.thread_ts : undefined;
          // The subscription snapshot for this delivery is already fixed. The first
          // mention (including a debounced one) still reaches onNewMention.
          if (hasMention && !(await thread.isSubscribed())) {
            await thread.subscribe();
          }
          await this.bind(context, channel);
        }
      } finally {
        this.arrived(thread.id, message.id);
      }
      return await this.turn.run(context, () => {
        started = true;
        return dispatch();
      });
    } catch (error) {
      // A stopped stream is a handled turn. Let Chat drain later queued messages.
      if (
        context.channel &&
        (thread.signal.aborted || context.stop.reason) &&
        (error === thread.signal.reason ||
          (error instanceof Error && error.name === "AbortError"))
      ) {
        if (!started) {
          // Stop cancels every message sent before it, including queued ones.
          this.host.logger.info(
            "Slack Code message skipped because Stop was pressed after it was sent",
            { channel: context.channel, messageId: message.id }
          );
        }
        return true;
      }
      throw error;
    } finally {
      await this.settle(context);
    }
  }

  /**
   * Slack resets a code channel that it stopped, and nothing else. Reset the
   * sessions on the other side of the stop so they do not stay on processing.
   */
  private async settle(turn: CodeTurn): Promise<void> {
    if (!(turn.channel && (turn.signal.aborted || turn.stop.reason))) {
      return;
    }
    const source: TurnAbortSource | undefined = turn.stop.reason
      ? { type: "scope", id: scope(turn.channel) }
      : abortSource(turn.signal);
    let sessions: [channel: string, threadTs: string][] = [];
    if (source?.type === "scope") {
      sessions = [...turn.processing.values()];
    } else if (source?.type === "turn") {
      sessions = [[turn.channel, ""]];
    }
    for (const [channel, threadTs] of sessions) {
      try {
        await this.host.activate(channel, threadTs);
      } catch (error) {
        this.host.logger.warn("Failed to reset a stopped Slack session", {
          channel,
          error,
        });
      }
    }
  }

  private async bind(turn: CodeTurn, channel: string): Promise<void> {
    const chat = this.host.chat();
    if (!chat.addCancellationScope) {
      throw new ValidationError(
        "slack",
        "Slack Code requires Chat SDK cancellation scopes"
      );
    }
    const startedAt = Number(turn.message.id);
    await chat.addCancellationScope(turn.adapter, scope(channel), startedAt);
    if (turn.replyThread) {
      await chat.addCancellationScope(
        turn.adapter,
        scope(channel, turn.replyThread),
        startedAt
      );
    }
    turn.channel = channel;
    turn.signal.throwIfAborted();
  }

  async stop(
    channel: string,
    threadTs: string | undefined,
    eventTs: string
  ): Promise<void> {
    const chat = this.host.chat();
    if (!chat.abortScope) {
      throw new ValidationError(
        "slack",
        "Slack Code requires Chat SDK cancellation scopes"
      );
    }
    await chat.abortScope(
      this.host.adapter,
      scope(channel, threadTs),
      Number(eventTs)
    );
  }

  async create({
    origin,
    name,
    sessionId,
  }: SlackCodeCreateOptions): Promise<SlackCodeSession> {
    const turn = this.turn.getStore();
    if (!turn || turn.message !== origin) {
      throw new ValidationError(
        "slack",
        "Use the current Slack message as the code channel origin"
      );
    }
    if (turn.channel) {
      throw new ValidationError(
        "slack",
        "Already in a code channel. Use slack.code.from(thread) instead."
      );
    }
    const chat = this.host.chat();
    if (!chat.createTurnThread) {
      throw new ValidationError(
        "slack",
        "Slack Code requires a Chat SDK version that creates turn threads"
      );
    }
    const channelId = await this.open(origin.threadId, origin.id, turn.signal, {
      name,
      sessionId,
    });
    await this.bind(turn, channelId);
    const thread = chat.createTurnThread(
      turn.adapter,
      this.threadId(channelId),
      origin,
      turn.signal
    ) as Thread<Record<string, unknown>>;
    return this.session(thread, channelId);
  }

  async openFromAction(
    event: ActionEvent,
    { originMessageId, ...options }: SlackCodeActionOptions
  ): Promise<string> {
    if (
      !event.thread ||
      event.adapter !== this.host.adapter ||
      !originMessageId
    ) {
      throw new ValidationError(
        "slack",
        "Expected a Slack message action and its origin message ID"
      );
    }
    // A click has no active message turn. Register the channel for future
    // messages without attaching a cancellation scope to the button handler.
    return await this.open(
      event.thread.id,
      originMessageId,
      event.thread.signal,
      options
    );
  }

  private async open(
    threadId: string,
    originMessageId: string,
    signal: AbortSignal,
    { name, sessionId }: Omit<SlackCodeCreateOptions, "origin">
  ): Promise<string> {
    const { adapter, chat, call } = this.host;
    const state = chat().getState();
    if (!(state.setMax && chat().addCancellationScope)) {
      throw new ValidationError(
        "slack",
        "Slack Code requires cancellation scopes and a state adapter with setMax"
      );
    }
    const { channel } = adapter.decodeThreadId(threadId);
    if (await this.identify(channel, true, true)) {
      throw new ValidationError(
        "slack",
        "Already in a code channel. Use slack.code.from(thread) instead."
      );
    }
    const id =
      sessionId ??
      createHash("sha256")
        .update(
          JSON.stringify([
            adapter.getConcurrencyScope(),
            channel,
            originMessageId,
          ])
        )
        .digest("hex");
    const result = await call(
      "agents.conversations.create",
      {
        ...(name !== undefined ? { name } : {}),
        session_id: id,
        origin_channel_id: channel,
        origin_message_ts: originMessageId,
      },
      signal
    );
    if (
      !isRecord(result) ||
      typeof result.channel_id !== "string" ||
      !result.channel_id
    ) {
      throw new ValidationError(
        "slack",
        "Missing channel_id in agents.conversations.create response"
      );
    }
    const channelId = result.channel_id;
    // Store routing before binding. Stop may already have arrived during creation.
    await state.subscribe(this.threadId(channelId));
    await state.set(this.cacheKey(channelId), true);
    return channelId;
  }

  async from<TState>(
    thread: Thread<TState>
  ): Promise<SlackCodeSession<TState> | null> {
    const turn = this.turn.getStore();
    if (
      !turn?.channel ||
      thread.signal !== turn.signal ||
      thread.adapter !== turn.adapter ||
      thread.id !== this.threadId(turn.channel)
    ) {
      return null;
    }
    return this.session(thread, turn.channel);
  }

  async viewsFromAction(event: ActionEvent): Promise<SlackCodeViews | null> {
    const { thread, adapter } = event;
    if (!thread || adapter !== this.host.adapter) {
      return null;
    }
    const { channel } = this.host.adapter.decodeThreadId(thread.id);
    if (
      thread.id !== this.threadId(channel) ||
      !(await this.identify(channel, false))
    ) {
      return null;
    }
    return createCodeViews(this.channelCall(channel, thread.signal));
  }

  private channelCall(channelId: string, signal: AbortSignal) {
    return async (method: string, args: Record<string, unknown>) => {
      this.assertRunning(channelId);
      signal.throwIfAborted();
      return await this.host.call(
        method,
        { channel_id: channelId, ...args },
        signal
      );
    };
  }

  private session<TState>(
    thread: Thread<TState>,
    channelId: string
  ): SlackCodeSession<TState> {
    const call = this.channelCall(channelId, thread.signal);
    return {
      ...createCodeViews(call),
      channelId,
      thread,
      post: thread.post.bind(thread),
      setStatus: async (status) => {
        await call("agents.sessions.setStatus", { status });
      },
      rename: async (title) => {
        await call("agents.sessions.rename", { title });
      },
      archive: async (options) => {
        await call(
          "agents.conversations.archive",
          options?.summaryMessageId
            ? { summary_message_ts: options.summaryMessageId }
            : {}
        );
        await thread.unsubscribe();
        await this.host.chat().getState().delete(this.cacheKey(channelId));
      },
    };
  }
}
