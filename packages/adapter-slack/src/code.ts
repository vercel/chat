import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { ValidationError } from "@chat-adapter/shared";
import {
  type ActionEvent,
  type Adapter,
  type ChatInstance,
  type Message,
  type Thread,
  ThreadImpl,
} from "chat";
import { isRecord, type SlackEvent } from "./event";
import type { SlackAdapter } from "./index";
import type {
  SlackCode,
  SlackCodeActionOptions,
  SlackCodeCreateOptions,
  SlackCodeSession,
} from "./types";

interface CodeHost {
  adapter: SlackAdapter;
  call(
    method: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown>;
  chat(): ChatInstance;
  info(channel: string): Promise<unknown>;
}

interface CodeTurn {
  adapter: Adapter;
  channel?: string;
  message: Message;
  replyThread?: string;
  signal: AbortSignal;
}

function scope(channel: string, threadTs?: string): string {
  return threadTs ? `code:${channel}:${threadTs}` : `code:${channel}`;
}

/** A channel is one session, even when the reply belongs under a specific message. */
export class SlackCodeChannels implements SlackCode {
  private readonly turn = new AsyncLocalStorage<CodeTurn>();
  private readonly host: CodeHost;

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

  async identify(channel: string, discover: boolean): Promise<boolean> {
    if (channel.startsWith("D")) {
      return false;
    }
    const state = this.host.chat().getState();
    const key = this.cacheKey(channel);
    const cached = await state.get<boolean>(key);
    if (cached !== null || !discover) {
      return cached === true;
    }
    const info = await this.host.info(channel);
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

  signal(channel: string): AbortSignal | undefined {
    return this.isActive(channel) ? this.turn.getStore()?.signal : undefined;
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
      signal: thread.signal,
    };
    const { channel, threadTs } = this.host.adapter.decodeThreadId(thread.id);
    try {
      if (!(threadTs || thread.isDM) && thread.id === this.threadId(channel)) {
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
      return await this.turn.run(context, dispatch);
    } catch (error) {
      // A stopped stream is a handled turn. Let Chat drain later queued messages.
      if (
        context.channel &&
        thread.signal.aborted &&
        (error === thread.signal.reason ||
          (error instanceof Error && error.name === "AbortError"))
      ) {
        return true;
      }
      throw error;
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
    const channelId = await this.open(origin.threadId, origin.id, turn.signal, {
      name,
      sessionId,
    });
    await this.bind(turn, channelId);
    const chat = this.host.chat();
    const thread = new ThreadImpl<Record<string, unknown>>({
      adapter: turn.adapter,
      id: this.threadId(channelId),
      channelId: `slack:${channelId}`,
      stateAdapter: chat.getState(),
      currentMessage: origin,
      signal: turn.signal,
      logger: chat.getLogger("slack"),
    });
    return this.session(thread, channelId);
  }

  async openFromAction(
    event: ActionEvent,
    { originMessageId, ...options }: SlackCodeActionOptions
  ): Promise<string> {
    if (
      !(event.thread && "code" in event.adapter) ||
      event.adapter.code !== this ||
      !originMessageId
    ) {
      throw new ValidationError(
        "slack",
        "Expected a Slack message action and its origin message ID"
      );
    }
    // A click has no active message turn. Register the channel for future
    // messages without attaching a cancellation scope to the button handler.
    return this.open(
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
    if (await this.identify(channel, true)) {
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

  private session<TState>(
    thread: Thread<TState>,
    channelId: string
  ): SlackCodeSession<TState> {
    const call = async (method: string, args: Record<string, unknown>) => {
      thread.signal.throwIfAborted();
      await this.host.call(
        method,
        { channel_id: channelId, ...args },
        thread.signal
      );
    };
    return {
      channelId,
      thread,
      post: thread.post.bind(thread),
      setStatus: (status) => call("agents.sessions.setStatus", { status }),
      rename: (title) => call("agents.sessions.rename", { title }),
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
