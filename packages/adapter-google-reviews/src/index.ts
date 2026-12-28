import {
  extractCard,
  extractFiles,
  extractPostableAttachments,
  PlainTextFormatConverter,
  paginateMessages,
  ResourceNotFoundError,
  toPlainTextWithLinks,
  ValidationError,
} from "@chat-adapter/shared";
import {
  type Adapter,
  type AdapterPostableMessage,
  type ChatInstance,
  ConsoleLogger,
  type FetchOptions,
  type FormattedContent,
  Message,
  NotImplementedError,
  type RawMessage,
  type StreamChunk,
  type StreamOptions,
  type ThreadInfo,
  type WebhookOptions,
} from "chat";
import { z } from "zod";
import { ReviewsClient } from "./api";
import { deliverReview } from "./delivery";
import { decode, encode, parseName, parseNotification } from "./resources";
import type {
  GoogleReview,
  GoogleReviewsAdapterConfig,
  GoogleReviewsRawMessage,
  GoogleReviewsThreadId,
} from "./types";
import { PushError, verifyPush } from "./webhook";

export type {
  GoogleReview,
  GoogleReviewReply,
  GoogleReviewsAdapterConfig,
  GoogleReviewsRawMessage,
  GoogleReviewsThreadId,
} from "./types";

const paragraphBreak = /(?:\r?\n){2,}/;

export class GoogleReviewsFormatConverter extends PlainTextFormatConverter {
  toAst(value: string) {
    return this.parsePlainTextBlocks(value.split(paragraphBreak));
  }

  fromAst(ast: FormattedContent) {
    return toPlainTextWithLinks(ast);
  }
}

const settings = z.object({
  accountId: z.string().regex(/^\d+$/),
  subscription: z.string().regex(/^projects\/[^/\s]+\/subscriptions\/[^/\s]+$/),
  audience: z.string().trim().min(1),
  serviceAccountEmail: z.email(),
});
const ratings = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const maxBytes = 4096;

function reviewText({ comment, starRating }: GoogleReview) {
  if (comment) {
    return comment;
  }
  if (!starRating || starRating === "STAR_RATING_UNSPECIFIED") {
    return "Review";
  }
  return `${ratings[starRating]}/5 stars`;
}

export class GoogleReviewsAdapter
  implements Adapter<GoogleReviewsThreadId, GoogleReviewsRawMessage>
{
  readonly name = "google-reviews";
  readonly lockScope = "thread";
  // A Pub/Sub acknowledgment must wait for the handler, not just enqueue it.
  readonly supportsQueuedMessages = false;
  readonly userName: string;
  private readonly client: ReviewsClient;
  private readonly config;
  private readonly logger;
  private readonly formatter = new GoogleReviewsFormatConverter();
  private chat?: ChatInstance;

  constructor(config: GoogleReviewsAdapterConfig = {}) {
    const parsed = settings.safeParse({
      accountId: config.accountId ?? process.env.GOOGLE_REVIEWS_ACCOUNT_ID,
      subscription:
        config.subscription ?? process.env.GOOGLE_REVIEWS_SUBSCRIPTION,
      audience:
        config.pubsubAudience ?? process.env.GOOGLE_REVIEWS_PUBSUB_AUDIENCE,
      serviceAccountEmail:
        config.pubsubServiceAccountEmail ??
        process.env.GOOGLE_REVIEWS_PUBSUB_SERVICE_ACCOUNT_EMAIL,
    });
    if (!parsed.success) {
      throw new ValidationError(
        this.name,
        "Provide a numeric accountId, full subscription, pubsubAudience and pubsubServiceAccountEmail"
      );
    }
    this.config = parsed.data;
    this.client = new ReviewsClient(config);
    this.userName = config.userName ?? "Owner";
    this.logger = config.logger ?? new ConsoleLogger("info").child(this.name);
  }

  initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    return Promise.resolve();
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    try {
      const event = parseNotification(
        await verifyPush(request, this.config),
        this.config.accountId
      );
      if (event) {
        const review = await this.client
          .get(event.name)
          .catch((error: unknown) => {
            // A customer can remove a review before Pub/Sub delivers it.
            if (error instanceof ResourceNotFoundError) {
              return null;
            }
            throw error;
          });
        if (review) {
          await this.deliver(review, event.updated, options);
        }
      }
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof PushError) {
        return new Response(error.message, { status: error.status });
      }
      this.logger.error("Google Reviews delivery failed", {
        error: error instanceof Error ? error.name : "Unknown error",
      });
      return new Response("Review delivery unavailable", { status: 503 });
    }
  }

  private async deliver(
    review: GoogleReview,
    updated: boolean,
    options?: WebhookOptions
  ) {
    const chat = this.chat;
    if (!chat) {
      throw new ValidationError(
        this.name,
        "Initialize Chat before receiving reviews"
      );
    }
    const message = this.parseMessage({ kind: "review", review });
    const { threadId } = message;
    const version = updated ? review.updateTime : "new";
    await deliverReview(
      chat.getState(),
      threadId,
      options?.deduplicate === false ? undefined : version,
      () =>
        updated
          ? chat.processMessageUpdated({ adapter: this, threadId, message })
          : chat.processMessage(this, threadId, message, { deduplicate: false })
    );
  }

  encodeThreadId(ids: GoogleReviewsThreadId) {
    return encode(ids, this.config.accountId);
  }

  decodeThreadId(id: string) {
    return decode(id, this.config.accountId);
  }

  channelIdFromThreadId(id: string) {
    const { accountId, locationId } = this.decodeThreadId(id);
    return `${this.name}:${accountId}:${locationId}`;
  }

  getChannelVisibility() {
    return "external" as const;
  }

  private reviewName(threadId: string) {
    const { accountId, locationId, reviewId } = this.decodeThreadId(threadId);
    return `accounts/${accountId}/locations/${locationId}/reviews/${reviewId}`;
  }

  parseMessage(raw: GoogleReviewsRawMessage): Message<GoogleReviewsRawMessage> {
    const owner = raw.kind === "reply";
    const name = owner ? raw.reviewName : raw.review.name;
    const threadId = this.encodeThreadId(parseName(name));
    const reviewer = owner ? undefined : raw.review.reviewer;
    const author = owner
      ? this.userName
      : (!reviewer?.isAnonymous && reviewer?.displayName) || "Anonymous";
    const text = owner ? raw.reply.comment : reviewText(raw.review);
    const dateSent = new Date(
      owner ? raw.reply.updateTime : raw.review.createTime
    );
    const editedAt = owner ? undefined : new Date(raw.review.updateTime);
    return new Message({
      id: owner ? `${name}/reply` : name,
      threadId,
      text,
      formatted: this.formatter.toAst(text),
      raw,
      author: {
        userId: owner
          ? `accounts/${this.config.accountId}`
          : `reviewer:${name}`,
        userName: author,
        fullName: author,
        isMe: owner,
        isBot: owner,
      },
      metadata:
        editedAt && editedAt > dateSent
          ? { dateSent, edited: true, editedAt }
          : { dateSent, edited: false },
      isMention: false,
      attachments: [],
    });
  }

  renderFormatted(content: FormattedContent) {
    return this.formatter.fromAst(content);
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const ids = this.decodeThreadId(threadId);
    const review = await this.client.get(this.reviewName(threadId));
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      channelVisibility: "external",
      isDM: false,
      metadata: { ...ids, starRating: review.starRating },
    };
  }

  async fetchMessages(threadId: string, options: FetchOptions = {}) {
    const review = await this.client.get(this.reviewName(threadId));
    const messages = [this.parseMessage({ kind: "review", review })];
    if (review.reviewReply) {
      messages.push(
        this.parseMessage({
          kind: "reply",
          reviewName: review.name,
          reply: review.reviewReply,
        })
      );
    }
    return paginateMessages(messages, options);
  }

  async fetchMessage(threadId: string, messageId: string) {
    try {
      const { messages } = await this.fetchMessages(threadId);
      return messages.find((message) => message.id === messageId) ?? null;
    } catch (error) {
      if (error instanceof ResourceNotFoundError) {
        return null;
      }
      throw error;
    }
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<GoogleReviewsRawMessage>> {
    const reviewName = this.reviewName(threadId);
    if (
      extractFiles(message).length ||
      extractPostableAttachments(message).length ||
      extractCard(message)
    ) {
      throw new ValidationError(
        this.name,
        "Google review replies support text only"
      );
    }
    const comment = this.formatter.renderPostable(message);
    if (!comment.trim() || Buffer.byteLength(comment) > maxBytes) {
      throw new ValidationError(
        this.name,
        "Reply must contain text and fit in 4096 UTF-8 bytes"
      );
    }
    const reply = await this.client.updateReply(reviewName, comment);
    return {
      id: `${reviewName}/reply`,
      threadId,
      raw: { kind: "reply", reviewName, reply },
    };
  }

  async reply(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ) {
    if (messageId !== this.reviewName(threadId)) {
      throw new ValidationError(
        this.name,
        "Only the customer review can receive a reply"
      );
    }
    return await this.postMessage(threadId, message);
  }

  private requireReply(threadId: string, messageId: string) {
    const name = this.reviewName(threadId);
    if (messageId !== `${name}/reply`) {
      throw new ValidationError(
        this.name,
        "Only this review's owner reply can be edited or deleted"
      );
    }
    return name;
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ) {
    this.requireReply(threadId, messageId);
    return await this.postMessage(threadId, message);
  }

  async deleteMessage(threadId: string, messageId: string) {
    await this.client.deleteReply(this.requireReply(threadId, messageId));
  }

  // Publish only the completed reply, never partial text or a placeholder.
  async stream(
    threadId: string,
    chunks: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ) {
    options?.signal?.throwIfAborted();
    this.decodeThreadId(threadId);
    let markdown = "";
    for await (const chunk of chunks) {
      options?.signal?.throwIfAborted();
      if (typeof chunk === "string") {
        markdown += chunk;
      } else if (chunk.type === "markdown_text") {
        markdown += chunk.text;
      }
      if (markdown.length > 65_536) {
        throw new ValidationError(
          this.name,
          "Streamed reply exceeds the input limit"
        );
      }
    }
    options?.signal?.throwIfAborted();
    return await this.postMessage(threadId, { markdown });
  }

  addReaction(): Promise<void> {
    return Promise.reject(
      new NotImplementedError(
        "Google Reviews does not support reactions",
        "reactions"
      )
    );
  }

  removeReaction(): Promise<void> {
    return this.addReaction();
  }

  startTyping(): Promise<void> {
    return Promise.resolve();
  }
}

export function createGoogleReviewsAdapter(
  config?: GoogleReviewsAdapterConfig
): GoogleReviewsAdapter {
  return new GoogleReviewsAdapter(config);
}
