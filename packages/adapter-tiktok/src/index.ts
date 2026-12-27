import {
  collectStreamText,
  extractFiles,
  extractPostableAttachments,
  ValidationError,
} from "@chat-adapter/shared";
import {
  type Adapter,
  type AdapterPostableMessage,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  Message,
  NotImplementedError,
  type RawMessage,
  type StreamChunk,
  type StreamOptions,
  type ThreadInfo,
  type TypingOptions,
  type WebhookOptions,
} from "chat";
import { TikTokApi, type TikTokComment } from "./api";
import { TikTokFormatConverter } from "./markdown";
import type { TikTokAdapterConfig, TikTokThreadId } from "./types";
import { parseWebhook, TIKTOK_ID, verifySignature } from "./webhook";

export type { TikTokComment } from "./api";
export type {
  TikTokAccessToken,
  TikTokAdapterConfig,
  TikTokThreadId,
} from "./types";

const MAX_HISTORY_PAGES = 20;
const MAX_PARENT_LOOKUPS = 8;
const LEADING_AT = /^@/;

function required(value: string | undefined, env: string): string {
  const resolved = value?.trim();
  if (!resolved) {
    throw new ValidationError("tiktok", `Missing ${env}`);
  }
  return resolved;
}

export class TikTokAdapter implements Adapter<TikTokThreadId, TikTokComment> {
  readonly name = "tiktok";
  readonly botUserId: string;
  private readonly api: TikTokApi;
  private readonly businessId: string;
  readonly #appSecret: string;
  private readonly converter = new TikTokFormatConverter();
  private readonly handle?: string;
  private chat?: ChatInstance;

  constructor(config: TikTokAdapterConfig = {}) {
    this.businessId = required(
      config.businessId ?? process.env.TIKTOK_BUSINESS_ID,
      "TIKTOK_BUSINESS_ID"
    );
    if (this.businessId.includes(":")) {
      throw new ValidationError("tiktok", "Invalid business ID");
    }
    this.#appSecret = required(
      config.appSecret ?? process.env.TIKTOK_APP_SECRET,
      "TIKTOK_APP_SECRET"
    );
    this.botUserId = required(
      config.uniqueIdentifier ?? process.env.TIKTOK_UNIQUE_IDENTIFIER,
      "TIKTOK_UNIQUE_IDENTIFIER"
    );
    this.api = new TikTokApi(
      this.businessId,
      typeof config.accessToken === "function"
        ? config.accessToken
        : required(
            config.accessToken ?? process.env.TIKTOK_ACCESS_TOKEN,
            "TIKTOK_ACCESS_TOKEN"
          )
    );
    this.handle = config.userName;
  }

  get userName(): string {
    return (this.handle ?? this.chat?.getUserName() ?? "bot").replace(
      LEADING_AT,
      ""
    );
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }
    const body = new Uint8Array(await request.arrayBuffer());
    if (
      !verifySignature(
        request.headers.get("TikTok-Signature"),
        body,
        this.#appSecret
      )
    ) {
      this.chat
        ?.getLogger(this.name)
        .warn("Rejected TikTok webhook signature", {
          logId: request.headers.get("x-tt-logid"),
        });
      return new Response("Invalid signature", { status: 401 });
    }
    let raw: TikTokComment | null;
    try {
      raw = parseWebhook(body, this.businessId);
    } catch {
      return new Response("Invalid webhook", { status: 400 });
    }
    if (raw && raw.unique_identifier !== this.botUserId) {
      if (!this.chat) {
        return new Response("Adapter not initialized", { status: 503 });
      }
      if (raw.parent_comment_id) {
        // Acknowledge immediately, and track parent resolution and handler work as one task.
        const { waitUntil, ...dispatchOptions } = options ?? {};
        const task = this.dispatchReply(this.chat, raw, dispatchOptions);
        const tracked = task.catch((error) =>
          this.chat
            ?.getLogger(this.name)
            .error("TikTok reply processing failed", { error })
        );
        waitUntil?.(options?.propagateHandlerErrors ? task : tracked);
      } else {
        const message = this.parseMessage(raw);
        this.chat.processMessage(this, message.threadId, message, options);
      }
    }
    return new Response("OK");
  }

  private async dispatchReply(
    chat: ChatInstance,
    raw: TikTokComment,
    options?: WebhookOptions
  ): Promise<void> {
    // A reply can target another reply. Resolve the public root before Chat takes a thread lock.
    const seen = new Set([raw.comment_id]);
    let parentId = raw.parent_comment_id;
    while (parentId) {
      if (seen.has(parentId) || seen.size > MAX_PARENT_LOOKUPS) {
        throw new ValidationError(this.name, "Invalid TikTok comment ancestry");
      }
      seen.add(parentId);
      const parent = await this.api.comment(raw.video_id, parentId);
      if (!parent) {
        return;
      }
      if (!parent.parent_comment_id) {
        const message = this.parseMessage(raw, parent.comment_id);
        await chat.processMessage(this, message.threadId, message, options);
        return;
      }
      parentId = parent.parent_comment_id;
    }
  }

  encodeThreadId({
    businessId,
    videoId,
    rootCommentId,
  }: TikTokThreadId): string {
    if (
      businessId !== this.businessId ||
      !TIKTOK_ID.test(videoId) ||
      !TIKTOK_ID.test(rootCommentId)
    ) {
      throw new ValidationError("tiktok", "Invalid TikTok thread ID");
    }
    return `tiktok:${businessId}:${videoId}:${rootCommentId}`;
  }

  decodeThreadId(threadId: string): TikTokThreadId {
    const [, businessId, videoId, rootCommentId] = threadId.split(":");
    if (
      threadId === `tiktok:${this.businessId}:${videoId}` &&
      TIKTOK_ID.test(videoId)
    ) {
      throw new NotImplementedError(
        "TikTok only supports posting and reading within comment threads"
      );
    }
    const parts = { businessId, videoId, rootCommentId };
    if (this.encodeThreadId(parts) !== threadId) {
      throw new ValidationError("tiktok", "Invalid TikTok thread ID");
    }
    return parts;
  }

  channelIdFromThreadId(threadId: string): string {
    const { businessId, videoId } = this.decodeThreadId(threadId);
    return `tiktok:${businessId}:${videoId}`;
  }

  getChannelVisibility(_threadId: string) {
    return "external" as const;
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      channelVisibility: this.getChannelVisibility(threadId),
      isDM: false,
      metadata: { ...this.decodeThreadId(threadId) },
    };
  }

  parseMessage(
    raw: TikTokComment,
    rootCommentId = raw.parent_comment_id || raw.comment_id
  ): Message<TikTokComment> {
    const threadId = this.encodeThreadId({
      businessId: this.businessId,
      videoId: raw.video_id,
      rootCommentId,
    });
    const text = raw.text ?? "";
    const isMe = raw.owner === true || raw.unique_identifier === this.botUserId;
    const name = isMe
      ? this.userName
      : raw.username || raw.display_name || raw.unique_identifier;
    return new Message({
      id: raw.comment_id,
      threadId,
      raw,
      text,
      formatted: this.converter.toAst(text),
      author: {
        userId: raw.unique_identifier,
        userName: name,
        fullName: raw.display_name || name,
        isMe,
        isBot: isMe ? true : "unknown",
      },
      metadata: {
        dateSent: new Date(Math.round(Number(raw.create_time) * 1000)),
        edited: false,
      },
      attachments: raw.image_url ? [{ type: "image", url: raw.image_url }] : [],
    });
  }

  renderFormatted(content: FormattedContent): string {
    return this.converter.fromAst(content);
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TikTokComment>> {
    const { videoId, rootCommentId } = this.decodeThreadId(threadId);
    if (
      extractFiles(message).length ||
      extractPostableAttachments(message).length
    ) {
      throw new NotImplementedError("TikTok replies support text only");
    }
    const text = this.converter.renderPostable(message);
    const raw = await this.api.reply(videoId, rootCommentId, text);
    return { id: raw.comment_id, threadId, raw };
  }

  async stream(
    threadId: string,
    chunks: AsyncIterable<string | StreamChunk>,
    _options?: StreamOptions
  ): Promise<RawMessage<TikTokComment>> {
    return this.postMessage(threadId, {
      markdown: await collectStreamText(chunks),
    });
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<TikTokComment>> {
    const { videoId, rootCommentId } = this.decodeThreadId(threadId);
    const { direction = "backward", limit = 30 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new ValidationError("tiktok", "Expected a positive message limit");
    }
    const messages: Message<TikTokComment>[] = [];
    const addRoot = async () => {
      const root = await this.api.root(videoId, rootCommentId);
      if (root) {
        messages.unshift(this.parseMessage(root));
      }
    };
    // The root lives on a different endpoint. Reserve one slot at the oldest edge.
    if (direction === "forward" && !options.cursor) {
      await addRoot();
      if (messages.length === limit) {
        return { messages, nextCursor: "0" };
      }
    }
    if (options.cursor === "root") {
      await addRoot();
      return { messages };
    }
    let cursor = options.cursor;
    const seen = new Set<string>();
    while (seen.size < MAX_HISTORY_PAGES) {
      const page = await this.api.replies(videoId, rootCommentId, {
        cursor,
        direction,
        limit: Math.min(limit - messages.length, 30),
      });
      for (const comment of page.comments) {
        messages.push(this.parseMessage(comment, rootCommentId));
      }
      if (direction === "backward") {
        messages.reverse();
      }
      if (!page.nextCursor) {
        if (direction === "backward") {
          if (
            messages.length === limit ||
            (options.singleNativePage && messages.length)
          ) {
            return { messages, nextCursor: "root" };
          }
          await addRoot();
        }
        return { messages };
      }
      // A filtered page can be empty even though there are more replies.
      if (messages.length || options.singleNativePage) {
        return { messages, nextCursor: page.nextCursor };
      }
      if (seen.has(page.nextCursor) || page.nextCursor === cursor) {
        throw new ValidationError(
          "tiktok",
          "TikTok returned a repeated cursor"
        );
      }
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new ValidationError(this.name, "Too many empty TikTok reply pages");
  }

  async startTyping(
    _threadId: string,
    _status?: string,
    _options?: TypingOptions
  ): Promise<void> {
    /* TikTok has no typing indicator. */
  }

  async editMessage(
    _threadId: string,
    _messageId: string,
    _message: AdapterPostableMessage
  ): Promise<never> {
    throw new NotImplementedError("TikTok comment editing is not supported");
  }

  async deleteMessage(_threadId: string, _messageId: string): Promise<never> {
    throw new NotImplementedError("TikTok comment deletion is not supported");
  }

  async addReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<never> {
    throw new NotImplementedError("TikTok comment reactions are not supported");
  }

  async removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<never> {
    throw new NotImplementedError("TikTok comment reactions are not supported");
  }
}

export function createTikTokAdapter(
  config: TikTokAdapterConfig = {}
): TikTokAdapter {
  return new TikTokAdapter(config);
}
