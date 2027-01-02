import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from "@workflow/serde";
import { type CallbackOptions, processCardCallbackUrls } from "./callback-url";
import { cardToFallbackText } from "./cards";
import { ChatBinding, type ChatSingleton } from "./chat-singleton";
import { normalizeStream } from "./from-full-stream";
import { hasNextPage } from "./history/pagination";
import { type ChatElement, isJSX, toCardElement } from "./jsx-runtime";
import {
  paragraph,
  parseMarkdown,
  root,
  text as textNode,
  toPlainText,
} from "./markdown";
import { Message, sentMessageMetadata } from "./message";
import { isPostableObject, postPostableObject } from "./postable-object";
import type { StreamingPlanData } from "./streaming-plan";
import { type ChatTelemetry, traceOperation } from "./telemetry";
import type { ThreadHistoryCache } from "./thread-history";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  Author,
  Channel,
  ChannelInfo,
  ChannelVisibility,
  EphemeralMessage,
  MessageMetadata,
  PostableMarkdown,
  PostableMessage,
  PostableObject,
  PostEphemeralOptions,
  ScheduledMessage,
  SentMessage,
  StateAdapter,
  ThreadSummary,
} from "./types";
import { NotImplementedError, THREAD_STATE_TTL_MS } from "./types";

/** State key prefix for channel state */
const CHANNEL_STATE_KEY_PREFIX = "channel-state:";

/**
 * Serialized channel data for passing to external systems (e.g., workflow engines).
 */
export interface SerializedChannel {
  _type: "chat:Channel";
  adapterName: string;
  channelVisibility?: ChannelVisibility;
  id: string;
  isDM: boolean;
}

/**
 * Config for creating a ChannelImpl with explicit adapter/state instances.
 */
interface ChannelImplConfigWithAdapter {
  adapter: Adapter;
  channelVisibility?: ChannelVisibility;
  id: string;
  isDM?: boolean;
  stateAdapter: StateAdapter;
  telemetry?: ChatTelemetry | undefined;
  threadHistory?: ThreadHistoryCache;
}

/**
 * Config for creating a ChannelImpl with lazy adapter resolution.
 */
interface ChannelImplConfigLazy {
  adapterName: string;
  channelVisibility?: ChannelVisibility;
  chat?: ChatSingleton;
  id: string;
  isDM?: boolean;
}

type ChannelImplConfig = ChannelImplConfigWithAdapter | ChannelImplConfigLazy;

function isLazyConfig(
  config: ChannelImplConfig
): config is ChannelImplConfigLazy {
  return "adapterName" in config && !("adapter" in config);
}

/**
 * Check if a value is an AsyncIterable (like AI SDK's textStream).
 */
function isAsyncIterable(value: unknown): value is AsyncIterable<string> {
  return (
    value !== null && typeof value === "object" && Symbol.asyncIterator in value
  );
}

async function accumulateStream(
  source: AsyncIterable<unknown>,
  collect?: boolean
): Promise<PostableMarkdown> {
  const { stream, getStreamMetadata } = normalizeStream(source, collect);
  let accumulated = "";
  for await (const chunk of stream) {
    if (typeof chunk === "string") {
      accumulated += chunk;
    } else if (chunk.type === "markdown_text") {
      accumulated += chunk.text;
    }
  }
  return {
    markdown: accumulated,
    ...(getStreamMetadata
      ? { streamMetadata: { usage: getStreamMetadata() } }
      : {}),
  };
}

export class ChannelImpl<TState = Record<string, unknown>>
  implements Channel<TState>
{
  readonly id: string;
  readonly isDM: boolean;
  readonly channelVisibility: ChannelVisibility;

  private _adapter?: Adapter;
  /** Chat ownership for restored channels */
  private readonly _binding?: ChatBinding;
  private readonly _adapterName?: string;
  private _stateAdapterInstance?: StateAdapter;
  private _name: string | null = null;
  private readonly _threadHistory?: ThreadHistoryCache;
  private readonly _telemetry?: ChatTelemetry;

  constructor(config: ChannelImplConfig) {
    this.id = config.id;
    this.isDM = config.isDM ?? false;
    this.channelVisibility = config.channelVisibility ?? "unknown";

    if (isLazyConfig(config)) {
      this._adapterName = config.adapterName;
      this._binding = new ChatBinding(config.chat);
    } else {
      this._adapter = config.adapter;
      this._stateAdapterInstance = config.stateAdapter;
      this._threadHistory = config.threadHistory;
      this._telemetry = config.telemetry;
    }
  }

  get adapter(): Adapter {
    if (this._adapter) {
      this._binding?.resolveOwner(this._adapter);
      return this._adapter;
    }

    if (!(this._adapterName && this._binding)) {
      throw new Error("Channel has no adapter configured");
    }

    this._adapter = this._binding.resolveAdapter(this._adapterName);
    return this._adapter;
  }

  private get _stateAdapter(): StateAdapter {
    if (this._stateAdapterInstance) {
      return this._stateAdapterInstance;
    }

    if (!this._binding) {
      throw new Error("Channel has no state adapter configured");
    }

    const { owned, state } = this._binding.resolveState(this.adapter);
    if (owned) {
      this._stateAdapterInstance = state;
    }
    return state;
  }

  get name(): string | null {
    return this._name;
  }

  get state(): Promise<TState | null> {
    return this._stateAdapter.get<TState>(
      `${CHANNEL_STATE_KEY_PREFIX}${this.id}`
    );
  }

  async setState(
    newState: Partial<TState>,
    options?: { replace?: boolean }
  ): Promise<void> {
    const key = `${CHANNEL_STATE_KEY_PREFIX}${this.id}`;

    if (options?.replace) {
      await this._stateAdapter.set(key, newState, THREAD_STATE_TTL_MS);
    } else {
      const existing = await this._stateAdapter.get<TState>(key);
      const merged = { ...existing, ...newState };
      await this._stateAdapter.set(key, merged, THREAD_STATE_TTL_MS);
    }
  }

  /**
   * Iterate messages newest first (backward from most recent).
   * Uses adapter.fetchChannelMessages if available, otherwise falls back
   * to adapter.fetchMessages with the channel ID.
   */
  get messages(): AsyncIterable<Message> {
    const adapter = this.adapter;
    const channelId = this.id;
    const threadHistory = this._threadHistory;

    return {
      async *[Symbol.asyncIterator]() {
        let cursor: string | undefined;
        let yieldedAny = false;

        while (true) {
          const fetchOptions = { cursor, direction: "backward" as const };
          const result = adapter.fetchChannelMessages
            ? await adapter.fetchChannelMessages(channelId, fetchOptions)
            : await adapter.fetchMessages(channelId, fetchOptions);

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
          const cached = await threadHistory.getMessages(channelId);
          // Yield newest first
          for (let i = cached.length - 1; i >= 0; i--) {
            yield cached[i];
          }
        }
      },
    };
  }

  /**
   * Iterate threads in this channel, most recently active first.
   */
  threads(): AsyncIterable<ThreadSummary> {
    const adapter = this.adapter;
    const channelId = this.id;

    return {
      async *[Symbol.asyncIterator]() {
        if (!adapter.listThreads) {
          // Platform doesn't support threading — return empty
          return;
        }

        let cursor: string | undefined;

        while (true) {
          const result = await adapter.listThreads(channelId, {
            cursor,
          });

          for (const thread of result.threads) {
            yield thread;
          }

          // A history page can contain messages but no thread parents.
          if (!result.nextCursor || result.nextCursor === cursor) {
            break;
          }

          cursor = result.nextCursor;
        }
      },
    };
  }

  async fetchMetadata(): Promise<ChannelInfo> {
    if (this.adapter.fetchChannelInfo) {
      const info = await this.adapter.fetchChannelInfo(this.id);
      this._name = info.name ?? null;
      return info;
    }

    // Fallback: return basic info
    return {
      id: this.id,
      isDM: this.isDM,
      metadata: {},
    };
  }

  private resolveTelemetry(): ChatTelemetry | undefined {
    return (
      this._telemetry ?? this._binding?.resolveOwner(this.adapter)?.telemetry
    );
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
      "chat.channel.post",
      { "chat.platform": this.adapter.name },
      () => this.postMessage(message)
    );
  }

  private async postMessage(
    message: string | PostableMessage | ChatElement
  ): Promise<SentMessage | PostableObject> {
    if (isPostableObject(message)) {
      // Channels have no native streaming: accumulate and post as single message
      if (message.kind === "stream") {
        const { stream, options } = message.getPostData() as StreamingPlanData;
        await this.postSingleMessage({
          ...(await accumulateStream(
            stream,
            this.adapter.supportsStreamMetadata
          )),
          ...(options.aiGenerated ? { aiGenerated: true } : {}),
          ...(options.feedbackButtons ? { feedbackButtons: true } : {}),
        });
        return message;
      }
      await this.handlePostableObject(message);
      return message;
    }

    // Handle AsyncIterable (streaming) — accumulate and post as single message
    if (isAsyncIterable(message)) {
      return this.postSingleMessage(
        await accumulateStream(message, this.adapter.supportsStreamMetadata)
      );
    }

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

    return this.postSingleMessage(postable);
  }

  private async handlePostableObject(obj: PostableObject): Promise<void> {
    await postPostableObject(obj, this.adapter, this.id, (threadId, message) =>
      this.adapter.postChannelMessage
        ? this.adapter.postChannelMessage(threadId, message)
        : this.adapter.postMessage(threadId, message)
    );
  }

  private async postSingleMessage(
    postable: AdapterPostableMessage
  ): Promise<SentMessage> {
    const rawMessage = this.adapter.postChannelMessage
      ? await this.adapter.postChannelMessage(this.id, postable)
      : await this.adapter.postMessage(this.id, postable);

    const sent = this.createSentMessage(
      rawMessage.id,
      postable,
      rawMessage.threadId,
      undefined,
      rawMessage.attachments
    );

    if (this._threadHistory) {
      await this._threadHistory.append(this.id, new Message(sent));
    }

    return sent;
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
      "chat.channel.postEphemeral",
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

    if (
      this.adapter.postEphemeral &&
      this.adapter.canPostEphemeralInPlace?.(this.id, userId, options) !== false
    ) {
      postable = await this.processCallbackUrls(postable);
      return this.adapter.postEphemeral(this.id, userId, postable, options);
    }

    if (!fallbackToDM) {
      return null;
    }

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

    return null;
  }

  async schedule(
    message: AdapterPostableMessage | ChatElement,
    options: { postAt: Date }
  ): Promise<ScheduledMessage> {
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
      type: "channel",
      postAt: options.postAt,
    });
    return this.adapter.scheduleMessage(this.id, postable, options);
  }

  private async processCallbackUrls(
    postable: string | AdapterPostableMessage,
    options: CallbackOptions = {
      id: this.id,
      type: "channel",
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

  async startTyping(status?: string): Promise<void> {
    await this.adapter.startTyping(this.id, status);
  }

  mentionUser(userId: string): string {
    return `<@${userId}>`;
  }

  toJSON(): SerializedChannel {
    return {
      _type: "chat:Channel",
      id: this.id,
      adapterName: this._adapterName ?? this.adapter.name,
      channelVisibility: this.channelVisibility,
      isDM: this.isDM,
    };
  }

  static fromJSON<TState = Record<string, unknown>>(
    json: SerializedChannel,
    adapter?: Adapter,
    chat?: ChatSingleton
  ): ChannelImpl<TState> {
    const channel = new ChannelImpl<TState>({
      id: json.id,
      adapterName: json.adapterName,
      chat,
      channelVisibility: json.channelVisibility,
      isDM: json.isDM,
    });
    if (adapter) {
      channel._adapter = adapter;
    }
    return channel;
  }

  static [WORKFLOW_SERIALIZE](instance: ChannelImpl): SerializedChannel {
    return instance.toJSON();
  }

  static [WORKFLOW_DESERIALIZE](data: SerializedChannel): ChannelImpl {
    return ChannelImpl.fromJSON(data);
  }

  private createSentMessage(
    messageId: string,
    postable: AdapterPostableMessage,
    threadIdOverride?: string,
    previousMetadata?: MessageMetadata,
    stored?: Attachment[]
  ): SentMessage {
    const adapter = this.adapter;
    const threadId = threadIdOverride || this.id;
    const self = this;

    const { plainText, formatted, ...content } =
      extractMessageContent(postable);
    const attachments = stored?.length ? stored : content.attachments;

    const sentMessage: SentMessage = {
      id: messageId,
      threadId,
      text: plainText,
      formatted,
      raw: null,
      author: {
        userId: "self",
        userName: adapter.userName,
        fullName: adapter.userName,
        isBot: true,
        isMe: true,
      },
      metadata: sentMessageMetadata(previousMetadata),
      attachments,
      links: [],

      toMarkdown: Message.prototype.toMarkdown,

      toJSON() {
        return new Message(this).toJSON();
      },

      async edit(
        newContent: string | PostableMessage | ChatElement
      ): Promise<SentMessage> {
        let editPostable: string | AdapterPostableMessage = newContent as
          | string
          | AdapterPostableMessage;
        if (isJSX(newContent)) {
          const card = toCardElement(newContent);
          if (!card) {
            throw new Error("Invalid JSX element: must be a Card element");
          }
          editPostable = card;
        }
        editPostable = await self.processCallbackUrls(editPostable, {
          id: threadId,
          type: "thread",
        });
        const edited = await adapter.editMessage(
          threadId,
          messageId,
          editPostable
        );
        return self.createSentMessage(
          messageId,
          editPostable,
          threadId,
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
}

/**
 * Derive the channel ID from a thread ID.
 */
export function deriveChannelId(adapter: Adapter, threadId: string): string {
  return adapter.channelIdFromThreadId(threadId);
}

/**
 * Extract plain text, AST, and attachments from a message.
 */
function extractMessageContent(message: AdapterPostableMessage): {
  plainText: string;
  formatted: import("mdast").Root;
  attachments: import("./types").Attachment[];
} {
  if (typeof message === "string") {
    return {
      plainText: message,
      formatted: root([paragraph([textNode(message)])]),
      attachments: [],
    };
  }

  if ("raw" in message) {
    return {
      plainText: message.raw,
      formatted: root([paragraph([textNode(message.raw)])]),
      attachments: message.attachments || [],
    };
  }

  if ("markdown" in message) {
    const ast = parseMarkdown(message.markdown);
    return {
      plainText: toPlainText(ast),
      formatted: ast,
      attachments: message.attachments || [],
    };
  }

  if ("ast" in message) {
    return {
      plainText: toPlainText(message.ast),
      formatted: message.ast,
      attachments: message.attachments || [],
    };
  }

  if ("card" in message) {
    const fallbackText =
      message.fallbackText || cardToFallbackText(message.card);
    return {
      plainText: fallbackText,
      formatted: root([paragraph([textNode(fallbackText)])]),
      attachments: [],
    };
  }

  if ("type" in message && message.type === "card") {
    const fallbackText = cardToFallbackText(message);
    return {
      plainText: fallbackText,
      formatted: root([paragraph([textNode(fallbackText)])]),
      attachments: [],
    };
  }

  throw new Error("Invalid PostableMessage format");
}
