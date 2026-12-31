import { createHash, timingSafeEqual } from "node:crypto";
import {
  AdapterRateLimitError,
  AuthenticationError,
  cardToFallbackText,
  compareMessagesByTime,
  messageSequence as defaultMessageSequence,
  extractCard,
  extractFiles,
  extractPostableAttachments,
  MessageStore,
  NetworkError,
  PermissionError,
  paginateMessages as paginateCachedMessages,
  ResourceNotFoundError,
  toBuffer,
  toPlainTextWithLinks,
  truncateTextWithLinks,
  ValidationError,
} from "@chat-adapter/shared";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChannelInfo,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FileUpload,
  FormattedContent,
  Logger,
  RawMessage,
  Root,
  StateAdapter,
  StreamChunk,
  StreamOptions,
  ThreadInfo,
  UserInfo,
  WebhookOptions,
} from "chat";
import {
  ConsoleLogger,
  convertEmojiPlaceholders,
  defaultEmojiResolver,
  getEmoji,
  LockError,
  Message,
  NotImplementedError,
  StreamingMarkdownRenderer,
  stringifyMarkdown,
  toPlainText,
} from "chat";
import {
  cardToTelegramInlineKeyboard,
  decodeTelegramCallbackData,
  emptyTelegramInlineKeyboard,
} from "./cards";
import {
  TELEGRAM_CAPTION_LIMIT,
  TELEGRAM_MESSAGE_LIMIT,
  TelegramFormatConverter,
  type TelegramParseMode,
  toBotApiParseMode,
  truncateForTelegram,
} from "./markdown";
import {
  fitsRichMessage,
  richMessageMedia,
  richMessageToMarkdown,
  richMessageToText,
  truncateRichMarkdown,
} from "./rich";
import { splitMarkdownAst, splitText } from "./split";
import type {
  TelegramAdapterConfig,
  TelegramAdapterMode,
  TelegramApiResponse,
  TelegramBusinessConnection,
  TelegramCallbackQuery,
  TelegramChat,
  TelegramFile,
  TelegramInlineKeyboardMarkup,
  TelegramLongMessageMode,
  TelegramLongPollingConfig,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramMessageReactionUpdated,
  TelegramRawMessage,
  TelegramReactionType,
  TelegramThreadId,
  TelegramUpdate,
  TelegramUser,
  TelegramWebhookInfo,
} from "./types";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_FILE_LIMIT = 25 * 1024 * 1024;
const TELEGRAM_FILE_TIMEOUT_MS = 30_000;

// Web-API only (no Node Buffer or streams) so file downloads keep working in
// runtimes like Cloudflare Workers.
async function readTelegramFile(
  response: Response,
  fileId: string
): Promise<ArrayBuffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > TELEGRAM_FILE_LIMIT) {
    await response.body?.cancel();
    throw new NetworkError(
      "telegram",
      `Telegram file ${fileId} exceeds the download limit`
    );
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return await response.arrayBuffer();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.length;
    if (size > TELEGRAM_FILE_LIMIT) {
      await reader.cancel();
      throw new NetworkError(
        "telegram",
        `Telegram file ${fileId} exceeds the download limit`
      );
    }
    chunks.push(value);
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data.buffer;
}
const TELEGRAM_SECRET_TOKEN_HEADER = "x-telegram-bot-api-secret-token";
const TELEGRAM_WEBHOOK_VERIFICATION_ERROR =
  "secretToken is required in webhook mode. Set TELEGRAM_WEBHOOK_SECRET_TOKEN or provide secretToken. To accept unverified webhooks, set allowUnverifiedWebhooks: true or TELEGRAM_ALLOW_UNVERIFIED_WEBHOOKS=true.";
const MESSAGE_ID_PATTERN = /^([^:]+):(\d+)$/;
const BARE_MESSAGE_ID_PATTERN = /^\d+$/;

interface TelegramReplyParameters {
  allow_sending_without_reply: boolean;
  message_id: number;
}

/**
 * Progress of one `postMessage` call in split mode, shared by every message
 * the post is sent as.
 */
interface TelegramSplitSendState {
  /** Messages delivered so far. */
  delivered: number;
  /** When the last message was delivered, for pacing the next one. */
  lastDeliveredAt: number;
  /** Total time spent waiting out rate limits. */
  retryWaitMs: number;
}

interface TelegramMessageBodies {
  plainText: string;
  text: string;
}
const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") {
    end--;
  }
  return url.slice(0, end);
};
const ATTACHMENT_UPLOADS = {
  audio: { field: "audio", method: "sendAudio" },
  file: { field: "document", method: "sendDocument" },
  image: { field: "photo", method: "sendPhoto" },
  video: { field: "video", method: "sendVideo" },
} as const satisfies Record<
  Attachment["type"],
  { field: string; method: string }
>;
const ATTACHMENT_MEDIA_GROUP_TYPES = {
  audio: "audio",
  file: "document",
  image: "photo",
  video: "video",
} as const satisfies Record<
  Attachment["type"],
  "photo" | "video" | "audio" | "document"
>;
const LEADING_AT_PATTERN = /^@+/;
const EMOJI_PLACEHOLDER_PATTERN = /^\{\{emoji:([a-z0-9_]+)\}\}$/i;
const EMOJI_NAME_PATTERN = /^[a-z0-9_+-]+$/i;
const TELEGRAM_DEFAULT_POLLING_TIMEOUT_SECONDS = 30;
const TELEGRAM_DEFAULT_POLLING_LIMIT = 100;
const TELEGRAM_DEFAULT_POLLING_RETRY_DELAY_MS = 1000;
const TELEGRAM_POLLING_DEADLINE_GRACE_MS = 30_000;
const TELEGRAM_POLLING_MAX_ATTEMPTS = 10;
const TELEGRAM_POLLING_MAX_ENTRY_AGE_MS = 60 * 60 * 1000;
const TELEGRAM_POLLING_MAX_PENDING = 1000;
const TELEGRAM_POLLING_DRAIN_BATCH = 100;
const TELEGRAM_SETUP_REQUEST_TIMEOUT_MS = 30_000;
const TELEGRAM_DEFAULT_STREAM_UPDATE_INTERVAL_MS = 250;
const TELEGRAM_DEFAULT_PRIVATE_STREAMING_EDIT_INTERVAL_MS = 1100;
const TELEGRAM_DEFAULT_NON_PRIVATE_STREAMING_EDIT_INTERVAL_MS = 3100;
const TELEGRAM_STREAM_FINAL_EDIT_RETRY_CAP_MS = 5000;
// Once part of a split long message is delivered, a rate-limited later part
// waits out `retry_after` and is sent again, so the post isn't left half
// delivered. A wait over the per-wait cap, more attempts than the maximum, or
// waits adding up past the per-post budget give up and rethrow.
const TELEGRAM_SPLIT_PART_RETRY_CAP_MS = 30_000;
const TELEGRAM_SPLIT_PART_MAX_ATTEMPTS = 3;
const TELEGRAM_SPLIT_RETRY_BUDGET_MS = 60_000;
const TELEGRAM_STREAM_PLACEHOLDER_TEXT = "...";
const TELEGRAM_INCOMING_MEDIA_GROUP_BUFFER_TTL_MS = 30_000;
const TELEGRAM_INCOMING_MEDIA_GROUP_LOCK_TTL_MS = 5_000;
const TELEGRAM_INCOMING_MEDIA_GROUP_RETRY_MS = 50;
const TELEGRAM_INCOMING_MEDIA_GROUP_SETTLE_MS = 1_000;
const TELEGRAM_WEBHOOK_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;
const TELEGRAM_MEDIA_GROUP_MIN = 2;
const TELEGRAM_MEDIA_GROUP_MAX = 10;
const TELEGRAM_MARKDOWN_PARSE_ERROR_PATTERN =
  /can't parse (?:caption )?entities/i;
const TELEGRAM_MAX_POLLING_LIMIT = 100;
const TELEGRAM_MIN_POLLING_LIMIT = 1;
const TELEGRAM_MIN_POLLING_TIMEOUT_SECONDS = 0;
const TELEGRAM_MAX_POLLING_TIMEOUT_SECONDS = 300;
const TELEGRAM_BUSINESS_ALLOWED_UPDATES = [
  "business_connection",
  "business_message",
  "edited_business_message",
] as const;
/**
 * Update types the adapter routes that Telegram also delivers by default.
 * `message_reaction` is deliberately absent: Telegram excludes it unless a
 * caller opts in, and Business mode should not change that.
 */
const TELEGRAM_DEFAULT_ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "callback_query",
] as const;
/**
 * How long a `BusinessConnection` stays cached in shared state. Telegram
 * pushes a `business_connection` update whenever rights change, which
 * overwrites the entry; the TTL only bounds staleness if that update is lost.
 */
const TELEGRAM_BUSINESS_CONNECTION_TTL_MS = 60 * 60 * 1000;

function normalizeBotTokenProvider(
  botToken: string | (() => string | Promise<string>)
): () => Promise<string> {
  if (typeof botToken === "function") {
    return async () => await botToken();
  }
  return () => Promise.resolve(botToken);
}

interface TelegramMessageAuthor {
  fullName: string;
  isBot: boolean | "unknown";
  isMe: boolean;
  userId: string;
  userName: string;
}

interface ResolvedTelegramLongPollingConfig {
  allowedUpdates?: string[];
  deleteWebhook: boolean;
  dropPendingUpdates: boolean;
  limit: number;
  retryDelayMs: number;
  timeout: number;
}

type TelegramInputMediaType =
  (typeof ATTACHMENT_MEDIA_GROUP_TYPES)[Attachment["type"]];

interface TelegramMediaGroupPart {
  buffer?: Buffer;
  filename?: string;
  height?: number;
  media: string;
  mimeType?: string;
  type: TelegramInputMediaType;
  width?: number;
}

interface TelegramIncomingMediaGroupEntry {
  message: TelegramMessage;
  receivedAt: number;
}

interface TelegramPollingEntry {
  attempts?: number;
  receivedAt: number;
  retryAt?: number;
  update: TelegramUpdate;
}

interface TelegramPollingCheckpoint {
  offset?: number;
  pending: TelegramPollingEntry[];
}

type TelegramPollingResult =
  | { update: TelegramUpdate }
  | { update: TelegramUpdate; error: unknown };

type TelegramRuntimeMode = "webhook" | "polling";

function pollingChatKey(update: TelegramUpdate): string {
  const chat = (
    update.message ??
    update.edited_message ??
    update.channel_post ??
    update.edited_channel_post ??
    update.business_message ??
    update.edited_business_message ??
    update.callback_query?.message ??
    update.message_reaction
  )?.chat;
  return chat ? `chat:${chat.id}` : `update:${update.update_id}`;
}

function comparePollingGroupAge(
  left: TelegramPollingEntry[],
  right: TelegramPollingEntry[]
): number {
  return (
    Math.min(...left.map((entry) => entry.receivedAt)) -
      Math.min(...right.map((entry) => entry.receivedAt)) ||
    Math.min(...left.map((entry) => entry.update.update_id)) -
      Math.min(...right.map((entry) => entry.update.update_id))
  );
}

/**
 * Escape standard-markdown special characters inside inbound entity text.
 *
 * Used only by `applyTelegramEntities` below (inbound path). Outbound
 * MarkdownV2 escaping lives in `markdown.ts` (`escapeMarkdownV2`).
 */
const escapeMarkdownInEntity = (text: string): string =>
  text.replace(/([[\]()\\])/g, "\\$1");

/**
 * Convert Telegram message entities (inbound) to standard markdown.
 *
 * Telegram delivers formatting as separate entity objects alongside plain text.
 * This function reconstructs **standard** markdown (`**bold**`, `~~strike~~`,
 * etc.) so the result can be fed into the SDK's `parseMarkdown` — which is
 * the canonical AST producer. The outbound direction (AST → MarkdownV2) is
 * handled separately by `TelegramFormatConverter.fromAst`.
 *
 * Entities use UTF-16 offsets, which match JavaScript's native string indexing.
 */
export function applyTelegramEntities(
  text: string,
  entities: TelegramMessageEntity[]
): string {
  if (entities.length === 0) {
    return text;
  }

  // Sort entities by offset descending so replacements don't shift later offsets
  const sorted = [...entities].sort((a, b) => {
    const offsetDiff = b.offset - a.offset;
    // For entities at the same offset, apply the shorter (inner) one first
    if (offsetDiff !== 0) {
      return offsetDiff;
    }
    return a.length - b.length;
  });

  let result = text;

  for (const entity of sorted) {
    const start = entity.offset;
    const end = entity.offset + entity.length;
    const entityText = result.slice(start, end);

    let replacement: string | undefined;

    switch (entity.type) {
      case "text_link": {
        if (entity.url) {
          replacement = `[${escapeMarkdownInEntity(entityText)}](${entity.url})`;
        }
        break;
      }
      case "bold": {
        replacement = `**${entityText}**`;
        break;
      }
      case "italic": {
        replacement = `*${entityText}*`;
        break;
      }
      case "code": {
        replacement = `\`${entityText}\``;
        break;
      }
      case "pre": {
        const lang = entity.language ?? "";
        replacement = `\`\`\`${lang}\n${entityText}\n\`\`\``;
        break;
      }
      case "strikethrough": {
        replacement = `~~${entityText}~~`;
        break;
      }
      default:
        // url, mention, bot_command, etc. are already present in the text as-is
        break;
    }

    if (replacement !== undefined) {
      result = result.slice(0, start) + replacement + result.slice(end);
    }
  }

  return result;
}

/**
 * The forum topic a message belongs to, or `undefined` outside topics.
 *
 * Only a topic message (`is_topic_message`) gets its own thread. In a regular
 * supergroup Telegram also sets `message_thread_id` on a reply, which the Bot
 * API describes as the id of "a message thread or forum topic". Outside forums
 * it identifies the reply thread by its root message, so for a reply to a
 * reply it is not the direct parent. That is a reply chain inside the chat,
 * not a topic, so the reply stays in the chat's thread.
 */
function getTopicThreadId(
  message: Pick<TelegramMessage, "is_topic_message" | "message_thread_id">
): number | undefined {
  return message.is_topic_message === true
    ? message.message_thread_id
    : undefined;
}

/**
 * Describe the message kinds Telegram sends with no text and no file:
 * locations, venues, shared contacts, polls and dice.
 *
 * Without this they arrive as an empty message — the content is there in the
 * payload, but a handler reading `text` sees nothing and cannot tell an empty
 * delivery from a shared location. The wording stays short and literal; the
 * structured payload is still on `raw` for anyone who needs the numbers.
 */
function describeNonFileContent(raw: TelegramMessage): string | undefined {
  // Telegram sets `location` alongside `venue` for backward compatibility,
  // so the venue check has to come first or every venue renders as bare
  // coordinates.
  if (raw.venue) {
    return `📍 ${raw.venue.title}, ${raw.venue.address}`;
  }
  if (raw.location) {
    return `📍 ${raw.location.latitude}, ${raw.location.longitude}`;
  }
  if (raw.contact) {
    const name = [raw.contact.first_name, raw.contact.last_name]
      .filter(Boolean)
      .join(" ");
    return `👤 ${name} ${raw.contact.phone_number}`.trim();
  }
  if (raw.poll) {
    return `📊 ${raw.poll.question}`;
  }
  if (raw.dice) {
    return `${raw.dice.emoji} ${raw.dice.value}`;
  }
  if (raw.game) {
    return `🎮 ${raw.game.title}`;
  }
  if (raw.invoice) {
    const amount = formatInvoiceAmount(
      raw.invoice.total_amount,
      raw.invoice.currency
    );
    return `🧾 ${raw.invoice.title} — ${amount} ${raw.invoice.currency}`;
  }
  if (raw.story) {
    return "📖 Story";
  }
  return undefined;
}

// An invoice's total_amount is in the currency's smallest unit, and the
// exponent varies per currency: Telegram's own list
// (https://core.telegram.org/bots/payments/currencies.json) has these seven
// at 0 and three at 3, with everything else at 2. XTR (Telegram Stars) is
// not in that list and counts whole Stars.
const ZERO_EXPONENT_CURRENCIES = new Set([
  "CLP",
  "ISK",
  "JPY",
  "KRW",
  "PYG",
  "UGX",
  "VND",
  "XTR",
]);
const THREE_EXPONENT_CURRENCIES = new Set(["BHD", "IQD", "JOD"]);

function formatInvoiceAmount(totalAmount: number, currency: string): string {
  let exponent = 2;
  if (ZERO_EXPONENT_CURRENCIES.has(currency)) {
    exponent = 0;
  } else if (THREE_EXPONENT_CURRENCIES.has(currency)) {
    exponent = 3;
  }
  return (totalAmount / 10 ** exponent).toFixed(exponent);
}

/**
 * Sticker formats: a still sticker is WebP, a video sticker WebM, and an
 * animated (Lottie) one the TGS container. The attachment type has to follow
 * the real format — a WebM typed "image" gets routed through sendPhoto by
 * type-driven consumers, which Telegram rejects.
 */
function stickerAttachmentFormat(sticker: {
  is_animated?: boolean;
  is_video?: boolean;
}): { type: Attachment["type"]; mimeType: string } {
  if (sticker.is_video) {
    return { type: "video", mimeType: "video/webm" };
  }
  if (sticker.is_animated) {
    return { type: "file", mimeType: "application/x-tgsticker" };
  }
  return { type: "image", mimeType: "image/webp" };
}

export class TelegramAdapter
  implements Adapter<TelegramThreadId, TelegramRawMessage>
{
  readonly name = "telegram";
  readonly lockScope = "channel" as const;
  readonly persistThreadHistory: boolean;

  protected readonly allowedUserIds?: Set<string>;
  protected readonly allowUnverifiedWebhooks: boolean;
  protected readonly botTokenProvider: () => Promise<string>;
  protected readonly staticBotToken?: string;
  protected readonly apiBaseUrl: string;
  protected readonly secretToken?: string;
  protected readonly mentionOnReply: boolean;
  private botIdentityPromise: Promise<void> | null = null;
  private webhookScope?: string;
  private warnedNoVerification = false;
  protected readonly logger: Logger;
  protected readonly formatConverter = new TelegramFormatConverter();
  private readonly messageCache = new MessageStore<TelegramRawMessage>({
    compare: (a, b) => this.compareMessages(a, b),
  });

  protected chat: ChatInstance | null = null;
  protected _botUserId?: string;
  protected _userName: string;
  private _mentionRegexUsername?: string;
  private _mentionRegex?: RegExp;
  protected readonly hasExplicitUserName: boolean;
  protected readonly mode: TelegramAdapterMode;
  protected readonly nativeStreaming: boolean;
  protected readonly streamingEditIntervalMs?: number;
  protected readonly longPolling?: TelegramLongPollingConfig;
  protected readonly longMessages: TelegramLongMessageMode;
  protected readonly businessMode: boolean;
  private _runtimeMode: TelegramRuntimeMode = "webhook";
  private pollingAbortController: AbortController | null = null;
  private pollingTask: Promise<void> | null = null;
  private pollingActive = false;
  private nextDraftId = Math.max(1, Date.now() % 2_147_483_647);
  private richMessagesAvailable = true;

  get botUserId(): string | undefined {
    return this._botUserId;
  }

  get userName(): string {
    return this._userName;
  }

  get isPolling(): boolean {
    return this.pollingActive;
  }

  get runtimeMode(): TelegramRuntimeMode {
    return this._runtimeMode;
  }

  constructor(config: TelegramAdapterConfig = {}) {
    const botToken = config.botToken ?? process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      throw new ValidationError(
        "telegram",
        "botToken is required. Set TELEGRAM_BOT_TOKEN or provide it in config."
      );
    }
    this.botTokenProvider = normalizeBotTokenProvider(botToken);
    this.staticBotToken = typeof botToken === "string" ? botToken : undefined;
    this.apiBaseUrl = trimTrailingSlashes(
      config.apiUrl ??
        config.apiBaseUrl ??
        process.env.TELEGRAM_API_BASE_URL ??
        TELEGRAM_API_BASE
    );
    this.secretToken =
      config.secretToken ?? process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
    this.allowUnverifiedWebhooks =
      config.allowUnverifiedWebhooks ??
      process.env.TELEGRAM_ALLOW_UNVERIFIED_WEBHOOKS === "true";
    this.mentionOnReply =
      config.mentionOnReply ?? process.env.TELEGRAM_MENTION_ON_REPLY === "true";
    const allowedUserIds =
      config.allowedUserIds ??
      process.env.TELEGRAM_ALLOWED_USER_IDS?.split(",");
    const normalizedAllowedUserIds = allowedUserIds
      ?.map((id) => String(id).trim())
      .filter(Boolean);
    this.allowedUserIds = normalizedAllowedUserIds?.length
      ? new Set(normalizedAllowedUserIds)
      : undefined;
    this.logger = config.logger ?? new ConsoleLogger("info").child("telegram");
    const userName = config.userName ?? process.env.TELEGRAM_BOT_USERNAME;
    this._userName = this.normalizeUserName(userName ?? "bot");
    this.hasExplicitUserName = Boolean(userName);
    this.mode = config.mode ?? "auto";
    this.nativeStreaming = config.nativeStreaming ?? false;
    this.persistThreadHistory = config.persistThreadHistory ?? true;
    this.streamingEditIntervalMs =
      typeof config.streamingEditIntervalMs !== "number" ||
      !Number.isFinite(config.streamingEditIntervalMs)
        ? undefined
        : this.clampInteger(
            config.streamingEditIntervalMs,
            0,
            0,
            Number.MAX_SAFE_INTEGER
          );
    this.longPolling = config.longPolling;
    this.longMessages = config.longMessages ?? "truncate";
    this.businessMode = config.businessMode ?? false;

    if (!["auto", "webhook", "polling"].includes(this.mode)) {
      throw new ValidationError(
        "telegram",
        `Invalid mode: ${this.mode}. Expected "auto", "webhook", or "polling".`
      );
    }
    if (!["truncate", "split"].includes(this.longMessages)) {
      throw new ValidationError(
        "telegram",
        `Invalid longMessages: ${this.longMessages}. Expected "truncate" or "split".`
      );
    }
    if (
      this.mode === "webhook" &&
      !(this.secretToken || this.allowUnverifiedWebhooks)
    ) {
      throw new ValidationError(
        "telegram",
        TELEGRAM_WEBHOOK_VERIFICATION_ERROR
      );
    }
  }

  protected async resolveBotToken(): Promise<string> {
    const botToken = await this.botTokenProvider();
    if (!botToken) {
      throw new AuthenticationError(
        "telegram",
        "Telegram bot token resolver returned an empty token. Check TELEGRAM_BOT_TOKEN or the Vercel Connect connector."
      );
    }
    return botToken;
  }

  protected async ensureBotIdentity(): Promise<void> {
    if (this.webhookScope) {
      return;
    }
    if (!this.botIdentityPromise) {
      this.botIdentityPromise = this.telegramFetch<TelegramUser>(
        "getMe",
        undefined,
        { timeoutMs: TELEGRAM_SETUP_REQUEST_TIMEOUT_MS }
      )
        .then((me) => {
          this._botUserId = String(me.id);
          this.webhookScope = createHash("sha256")
            .update(this._botUserId)
            .digest("hex");
          if (!this.hasExplicitUserName && me.username) {
            this._userName = this.normalizeUserName(me.username);
          }
          this.logger.info("Telegram bot identity resolved", {
            botUserId: this._botUserId,
            userName: this._userName,
          });
        })
        .finally(() => {
          this.botIdentityPromise = null;
        });
    }
    await this.botIdentityPromise;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;

    if (!this.hasExplicitUserName) {
      // Runtime JS consumers can omit Chat.userName even though TS marks it required.
      // Keep a safe fallback here and let getMe() refine the username when available.
      const chatUserName = chat.getUserName?.();
      if (typeof chatUserName === "string" && chatUserName.trim()) {
        this._userName = this.normalizeUserName(chatUserName);
      }
    }

    try {
      await this.ensureBotIdentity();
    } catch (error) {
      this.logger.warn("Failed to fetch Telegram bot identity", {
        error: String(error),
      });
    }

    const runtimeMode = await this.resolveRuntimeMode();
    this._runtimeMode = runtimeMode;

    if (
      runtimeMode === "webhook" &&
      !(this.secretToken || this.allowUnverifiedWebhooks)
    ) {
      throw new ValidationError(
        "telegram",
        TELEGRAM_WEBHOOK_VERIFICATION_ERROR
      );
    }

    if (runtimeMode === "polling") {
      const pollingConfig = this.longPolling;

      if (this.mode === "auto") {
        await this.startPolling(
          pollingConfig
            ? { ...pollingConfig, deleteWebhook: false }
            : { deleteWebhook: false }
        );
      } else {
        await this.startPolling(pollingConfig);
      }
    }
  }

  async getUser(userId: string): Promise<UserInfo | null> {
    try {
      const chat = await this.telegramFetch<TelegramChat>("getChat", {
        chat_id: userId,
      });
      // Only private chats represent users — groups/channels are not user lookups
      if (chat.type !== "private") {
        return null;
      }
      const fullName = [chat.first_name, chat.last_name]
        .filter(Boolean)
        .join(" ");
      return {
        email: undefined,
        fullName: fullName || String(chat.id),
        // Telegram's getChat API doesn't expose is_bot (only available on TelegramUser).
        // Always returns false — callers needing bot detection should use message.author.isBot instead.
        isBot: false,
        userId: String(chat.id),
        userName: chat.username || chat.first_name || String(chat.id),
      };
    } catch {
      return null;
    }
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    if (!(this.secretToken || this.allowUnverifiedWebhooks)) {
      this.logger.warn(
        "Telegram webhook rejected because verification is not configured"
      );
      return new Response("Webhook verification required", { status: 401 });
    }
    if (this.secretToken) {
      const headerToken = request.headers.get(TELEGRAM_SECRET_TOKEN_HEADER);
      let valid = false;
      try {
        valid =
          !!headerToken &&
          timingSafeEqual(
            Buffer.from(headerToken),
            Buffer.from(this.secretToken)
          );
      } catch {
        // Length mismatch throws — treat as invalid
      }
      if (!valid) {
        this.logger.warn(
          "Telegram webhook rejected due to invalid secret token"
        );
        return new Response("Invalid secret token", { status: 401 });
      }
    } else if (!this.warnedNoVerification) {
      this.warnedNoVerification = true;
      this.logger.warn("Telegram webhook verification is explicitly disabled");
    }

    let update: TelegramUpdate;
    try {
      update = (await request.json()) as TelegramUpdate;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring Telegram webhook"
      );
      return new Response("OK", { status: 200 });
    }

    if (Number.isInteger(update.update_id)) {
      let webhookScope = this.webhookScope;
      if (!webhookScope) {
        try {
          await this.ensureBotIdentity();
          webhookScope = this.webhookScope;
        } catch (error) {
          this.logger.warn(
            "Telegram webhook update could not resolve bot identity",
            { error: String(error) }
          );
          return new Response("Service unavailable", { status: 503 });
        }
      }
      if (!webhookScope) {
        return new Response("Service unavailable", { status: 503 });
      }
      try {
        const claimed = await this.chat
          .getState()
          .setIfNotExists(
            `${this.name}:webhook-update:${webhookScope}:${update.update_id}`,
            true,
            TELEGRAM_WEBHOOK_UPDATE_TTL_MS
          );
        if (!claimed) {
          this.logger.debug("Ignoring duplicate Telegram webhook update", {
            updateId: update.update_id,
          });
          return new Response("OK", { status: 200 });
        }
      } catch (error) {
        this.logger.warn("Failed to claim Telegram webhook update", {
          error: String(error),
          updateId: update.update_id,
        });
        return new Response("Service unavailable", { status: 503 });
      }
    }

    try {
      this.processUpdate(update, options);
    } catch (error) {
      this.logger.warn("Failed to process Telegram webhook update", {
        error: String(error),
        updateId: update.update_id,
      });
    }

    return new Response("OK", { status: 200 });
  }

  async startPolling(config?: TelegramLongPollingConfig): Promise<void> {
    if (!this.chat) {
      throw new ValidationError(
        "telegram",
        "Cannot start polling before initialize()"
      );
    }

    if (this.pollingActive) {
      this.logger.debug("Telegram polling already active");
      return;
    }

    const resolvedConfig = this.resolvePollingConfig(config);
    const previousRuntimeMode = this._runtimeMode;
    this.pollingActive = true;

    try {
      if (resolvedConfig.deleteWebhook) {
        await this.resetWebhook(resolvedConfig.dropPendingUpdates);
      }

      this._runtimeMode = "polling";
    } catch (error) {
      this.pollingActive = false;
      this._runtimeMode = previousRuntimeMode;
      throw error;
    }

    this.logger.info("Telegram polling started", {
      limit: resolvedConfig.limit,
      timeout: resolvedConfig.timeout,
      allowedUpdates: resolvedConfig.allowedUpdates,
    });

    this.pollingTask = this.pollingLoop(resolvedConfig).finally(() => {
      this.pollingActive = false;
      this.pollingAbortController = null;
      this.pollingTask = null;
    });
  }

  async stopPolling(): Promise<void> {
    if (!this.pollingActive) {
      return;
    }

    this.pollingActive = false;
    this.pollingAbortController?.abort();

    if (this.pollingTask) {
      await this.pollingTask;
    }

    this.logger.info("Telegram polling stopped");
  }

  async disconnect(): Promise<void> {
    await this.stopPolling();
  }

  async resetWebhook(dropPendingUpdates = false): Promise<void> {
    await this.telegramFetch<boolean>(
      "deleteWebhook",
      { drop_pending_updates: dropPendingUpdates },
      { timeoutMs: TELEGRAM_SETUP_REQUEST_TIMEOUT_MS }
    );

    this.logger.info("Telegram webhook reset", {
      dropPendingUpdates,
    });
  }

  protected async resolveRuntimeMode(): Promise<TelegramRuntimeMode> {
    if (this.mode === "webhook") {
      return "webhook";
    }

    if (this.mode === "polling") {
      return "polling";
    }

    const webhookInfo = await this.fetchWebhookInfo();
    if (!webhookInfo) {
      this.logger.warn(
        "Telegram auto mode could not verify webhook status; keeping webhook mode"
      );
      return "webhook";
    }

    if (typeof webhookInfo.url === "string" && webhookInfo.url.trim()) {
      this.logger.debug("Telegram auto mode selected webhook mode", {
        webhookUrl: webhookInfo.url,
      });
      return "webhook";
    }

    if (this.isLikelyServerlessRuntime()) {
      this.logger.warn(
        "Telegram auto mode detected serverless runtime without webhook URL; keeping webhook mode"
      );
      return "webhook";
    }

    this.logger.info("Telegram auto mode selected polling mode");
    return "polling";
  }

  protected async fetchWebhookInfo(): Promise<TelegramWebhookInfo | null> {
    try {
      return await this.telegramFetch<TelegramWebhookInfo>("getWebhookInfo");
    } catch (error) {
      this.logger.warn("Failed to fetch Telegram webhook info", {
        error: String(error),
      });
      return null;
    }
  }

  protected isLikelyServerlessRuntime(): boolean {
    if (typeof process === "undefined" || !process.env) {
      return false;
    }

    return Boolean(
      process.env.VERCEL ||
        process.env.AWS_LAMBDA_FUNCTION_NAME ||
        process.env.AWS_EXECUTION_ENV?.includes("AWS_Lambda") ||
        process.env.FUNCTIONS_WORKER_RUNTIME ||
        process.env.NETLIFY ||
        process.env.K_SERVICE
    );
  }

  protected processUpdate(
    update: TelegramUpdate,
    options?: WebhookOptions,
    pollingEdits?: Set<TelegramMessage>
  ): Promise<void>[] | void {
    return this.collectUpdateTasks(update, options, pollingEdits);
  }

  private collectUpdateTasks(
    update: TelegramUpdate,
    options?: WebhookOptions,
    pollingEdits?: Set<TelegramMessage>
  ): Promise<void>[] {
    const tasks: Promise<void>[] = [];

    // Connection state is recorded before the allowlist gate: a
    // `business_connection` update carries no customer user id, and dropping
    // it would leave a revoked connection looking usable.
    if (this.businessMode && update.business_connection) {
      const connection = update.business_connection;
      const task = this.cacheBusinessConnection(connection);
      const tracked = task.catch((error) => {
        this.logger.warn("Failed to cache Telegram business connection", {
          error: String(error),
          connectionId: connection.id,
        });
      });
      options?.waitUntil?.(tracked);
      tasks.push(task);
    }

    const messageUpdate = update.message ?? update.channel_post;
    const editedMessageUpdate =
      update.edited_message ?? update.edited_channel_post;
    const businessMessageUpdate =
      update.business_message ?? update.edited_business_message;
    const userId =
      update.callback_query?.from.id ??
      update.message_reaction?.user?.id ??
      messageUpdate?.from?.id ??
      editedMessageUpdate?.from?.id ??
      businessMessageUpdate?.from?.id;

    if (
      this.allowedUserIds &&
      (userId === undefined || !this.allowedUserIds.has(String(userId)))
    ) {
      return tasks;
    }

    const handledSlashCommand =
      update.message !== undefined &&
      !update.message.media_group_id &&
      this.handleSlashCommandUpdate(
        update.message,
        this.threadIdForMessage(update.message),
        options
      );

    if (handledSlashCommand && typeof handledSlashCommand !== "boolean") {
      tasks.push(handledSlashCommand);
    }

    if (messageUpdate && !handledSlashCommand) {
      const task = this.handleIncomingMessageUpdate(messageUpdate, options);
      if (task) {
        tasks.push(task);
      }
    }

    if (editedMessageUpdate) {
      const task = this.handleEditedMessageUpdate(
        editedMessageUpdate,
        this.threadIdForMessage(editedMessageUpdate),
        options,
        pollingEdits
      );
      if (task) {
        tasks.push(task);
      }
    }

    if (update.callback_query) {
      const task = this.handleCallbackQuery(update.callback_query, options);
      if (task) {
        tasks.push(task);
      }
    }

    if (update.message_reaction) {
      tasks.push(
        ...(this.handleMessageReactionUpdate(
          update.message_reaction,
          options
        ) ?? [])
      );
    }

    if (this.businessMode && businessMessageUpdate) {
      const task = this.handleBusinessMessageUpdate(
        businessMessageUpdate,
        { isEdit: update.business_message === undefined, pollingEdits },
        options
      );
      const tracked = task.catch((error) => {
        this.logger.warn("Failed to process Telegram business message", {
          error: String(error),
          connectionId: businessMessageUpdate.business_connection_id,
        });
      });
      options?.waitUntil?.(tracked);
      tasks.push(task);
    }

    return tasks;
  }

  protected businessConnectionCacheKey(connectionId: string): string {
    return `${this.name}:business-connection:${connectionId}`;
  }

  /**
   * Business connections live in shared state rather than a per-instance map
   * so a rights change that reaches one serverless instance is visible to all
   * of them on the next message.
   */
  protected async cacheBusinessConnection(
    connection: TelegramBusinessConnection
  ): Promise<void> {
    if (!this.chat) {
      return;
    }
    await this.chat
      .getState()
      .set(
        this.businessConnectionCacheKey(connection.id),
        connection,
        TELEGRAM_BUSINESS_CONNECTION_TTL_MS
      );
  }

  protected async resolveBusinessConnection(
    connectionId: string
  ): Promise<TelegramBusinessConnection> {
    const state = this.chat?.getState();
    const key = this.businessConnectionCacheKey(connectionId);
    const cached = await state?.get<TelegramBusinessConnection>(key);
    if (cached) {
      return cached;
    }

    const connection = await this.telegramFetch<TelegramBusinessConnection>(
      "getBusinessConnection",
      {
        business_connection_id: connectionId,
      }
    );
    await state?.set(key, connection, TELEGRAM_BUSINESS_CONNECTION_TTL_MS);
    return connection;
  }

  protected isBusinessConnectionUsable(
    connection: TelegramBusinessConnection
  ): boolean {
    return connection.is_enabled && (connection.rights?.can_reply ?? false);
  }

  protected async handleBusinessMessageUpdate(
    telegramMessage: TelegramMessage,
    routing: { isEdit: boolean; pollingEdits?: Set<TelegramMessage> },
    options?: WebhookOptions
  ): Promise<void> {
    if (!this.chat) {
      return;
    }

    const connectionId = telegramMessage.business_connection_id;
    if (!connectionId) {
      this.logger.warn("Telegram business message missing connection id", {
        messageId: telegramMessage.message_id,
      });
      return;
    }

    const connection = await this.resolveBusinessConnection(connectionId);
    if (!this.isBusinessConnectionUsable(connection)) {
      this.logger.debug(
        "Ignoring Telegram business message: connection cannot reply",
        {
          connectionId,
          isEnabled: connection.is_enabled,
          canReply: connection.rights?.can_reply ?? false,
        }
      );
      return;
    }

    // Telegram echoes outgoing business messages back as `business_message`:
    // both the ones this bot sent on the account's behalf (`sender_business_bot`)
    // and the ones the owner typed themselves. Neither is customer input.
    if (telegramMessage.sender_business_bot) {
      return;
    }
    if (telegramMessage.from?.id === connection.user.id) {
      this.logger.debug(
        "Ignoring Telegram business message typed by the account owner",
        { connectionId, messageId: telegramMessage.message_id }
      );
      return;
    }

    const threadId = this.encodeThreadId({
      chatId: String(telegramMessage.chat.id),
      businessConnectionId: connectionId,
    });

    if (routing.isEdit) {
      await this.handleEditedMessageUpdate(
        telegramMessage,
        threadId,
        options,
        routing.pollingEdits
      );
      return;
    }

    if (telegramMessage.media_group_id) {
      const task = this.processIncomingMediaGroup(
        telegramMessage,
        threadId,
        options
      );
      const tracked = task.catch((error) => {
        this.logger.warn("Failed to process incoming Telegram media group", {
          error: String(error),
          mediaGroupId: telegramMessage.media_group_id,
          threadId,
        });
      });
      options?.waitUntil?.(tracked);
      await task;
      return;
    }

    const command = this.handleSlashCommandUpdate(
      telegramMessage,
      threadId,
      options
    );
    if (command) {
      await command;
      return;
    }

    this.startTypingForPrivateMessage(telegramMessage, threadId, options);

    const parsedMessage = this.parseTelegramMessage(telegramMessage, threadId);
    this.cacheMessage(parsedMessage);

    await this.chat.processMessage(this, threadId, parsedMessage, options);
  }

  protected handleIncomingMessageUpdate(
    telegramMessage: TelegramMessage,
    options?: WebhookOptions
  ): Promise<void> | undefined {
    if (!this.chat) {
      return;
    }

    const threadId = this.threadIdForMessage(telegramMessage);

    if (telegramMessage.media_group_id) {
      const task = this.processIncomingMediaGroup(
        telegramMessage,
        threadId,
        options
      );
      const tracked = task.catch((error) => {
        this.logger.warn("Failed to process incoming Telegram media group", {
          error: String(error),
          mediaGroupId: telegramMessage.media_group_id,
          threadId,
        });
      });
      options?.waitUntil?.(tracked);
      return task;
    }

    this.startTypingForPrivateMessage(telegramMessage, threadId, options);

    const parsedMessage = this.parseTelegramMessage(telegramMessage, threadId);
    this.cacheMessage(parsedMessage);

    return this.chat.processMessage(this, threadId, parsedMessage, options);
  }

  protected handleEditedMessageUpdate(
    telegramMessage: TelegramMessage,
    threadId: string,
    options?: WebhookOptions,
    pollingEdits?: Set<TelegramMessage>
  ): Promise<void> | undefined {
    if (!this.chat) {
      return;
    }

    const message = this.parseTelegramMessage(telegramMessage, threadId);
    message.metadata.edited = true;
    this.cacheMessage(message);

    if (telegramMessage.media_group_id) {
      if (pollingEdits) {
        pollingEdits.add(telegramMessage);
      } else {
        const refresh = this.processIncomingMediaGroup(
          telegramMessage,
          threadId,
          options,
          "edit"
        ).catch((error) => {
          this.logger.warn("Failed to update pending Telegram album", {
            error: String(error),
          });
        });
        options?.waitUntil?.(refresh);
      }
    }

    return this.chat.processMessageUpdated(
      { adapter: this, message, threadId },
      options
    );
  }

  protected async processIncomingMediaGroup(
    telegramMessage: TelegramMessage,
    threadId: string,
    options?: WebhookOptions,
    mode: "append" | "edit" = "append"
  ): Promise<void> {
    if (!(this.chat && telegramMessage.media_group_id)) {
      return;
    }

    const state = this.chat.getState();
    const mediaGroupKey = `${this.name}:incoming-media-group:${threadId}:${telegramMessage.media_group_id}`;
    const lockKey = `${mediaGroupKey}:lock`;
    let appended = false;

    for (;;) {
      const lock = await state.acquireLock(
        lockKey,
        TELEGRAM_INCOMING_MEDIA_GROUP_LOCK_TTL_MS
      );
      if (!lock) {
        await this.sleep(TELEGRAM_INCOMING_MEDIA_GROUP_RETRY_MS);
        continue;
      }

      let entries: TelegramIncomingMediaGroupEntry[] = [];
      let remainingSettleMs = 0;
      try {
        entries =
          (await state.get<TelegramIncomingMediaGroupEntry[]>(mediaGroupKey)) ??
          [];
        if (mode === "edit") {
          // Only the original delivery owns the settle timer and dispatch.
          const item = entries.find(
            (entry) => entry.message.message_id === telegramMessage.message_id
          );
          if (item) {
            item.message = telegramMessage;
            await state.set(
              mediaGroupKey,
              entries,
              TELEGRAM_INCOMING_MEDIA_GROUP_BUFFER_TTL_MS
            );
          }
          return;
        }
        if (!appended) {
          entries = entries.filter(
            (entry) => entry.message.message_id !== telegramMessage.message_id
          );
          entries.push({ message: telegramMessage, receivedAt: Date.now() });
          await state.set(
            mediaGroupKey,
            entries.slice(-TELEGRAM_MEDIA_GROUP_MAX),
            TELEGRAM_INCOMING_MEDIA_GROUP_BUFFER_TTL_MS
          );
          appended = true;
          remainingSettleMs = TELEGRAM_INCOMING_MEDIA_GROUP_SETTLE_MS;
        } else if (entries.length === 0) {
          return;
        } else {
          const newestReceivedAt = Math.max(
            ...entries.map((entry) => entry.receivedAt)
          );
          remainingSettleMs = Math.max(
            0,
            TELEGRAM_INCOMING_MEDIA_GROUP_SETTLE_MS -
              (Date.now() - newestReceivedAt)
          );
          if (remainingSettleMs === 0) {
            await state.delete(mediaGroupKey);
          }
        }
      } finally {
        await state.releaseLock(lock);
      }

      if (remainingSettleMs > 0) {
        await this.sleep(remainingSettleMs);
        continue;
      }

      const orderedMessages = entries
        .map((entry) => entry.message)
        .sort((left, right) => left.message_id - right.message_id);
      const parsedMessages = orderedMessages.map((message) =>
        this.parseTelegramMessage(message, threadId)
      );
      const latestMessage = parsedMessages.at(-1);
      if (!latestMessage) {
        return;
      }

      const contentMessage =
        parsedMessages.find((message) => message.text.length > 0) ??
        latestMessage;
      const combinedMessage = new Message<TelegramRawMessage>({
        id: latestMessage.id,
        threadId,
        text: contentMessage.text,
        formatted: contentMessage.formatted,
        raw: latestMessage.raw,
        author: latestMessage.author,
        metadata: latestMessage.metadata,
        attachments: parsedMessages.flatMap((message) => message.attachments),
        replyTo: parsedMessages.find((message) => message.replyTo)?.replyTo,
        isMention: parsedMessages.some((message) => message.isMention),
        links: parsedMessages.flatMap((message) => message.links),
      });

      this.startTypingForPrivateMessage(orderedMessages[0], threadId);
      this.cacheMessage(combinedMessage);
      await this.chat.processMessage(this, threadId, combinedMessage, options);
      return;
    }
  }

  protected handleSlashCommandUpdate(
    telegramMessage: TelegramMessage,
    threadId: string,
    options?: WebhookOptions
  ): Promise<void> | boolean {
    if (!this.chat) {
      return false;
    }

    const slashCommand = this.parseSlashCommand(telegramMessage);
    if (!slashCommand) {
      return false;
    }

    this.startTypingForPrivateMessage(telegramMessage, threadId, options);

    const parsedMessage = this.parseTelegramMessage(telegramMessage, threadId);
    this.cacheMessage(parsedMessage);

    return Promise.resolve(
      this.chat.processSlashCommand(
        {
          adapter: this,
          channelId: threadId,
          command: slashCommand.command,
          text: slashCommand.text,
          user: parsedMessage.author,
          raw: telegramMessage,
        },
        options
      )
    );
  }

  protected startTypingForPrivateMessage(
    telegramMessage: TelegramMessage,
    threadId: string,
    options?: WebhookOptions
  ): void {
    if (
      telegramMessage.chat.type !== "private" ||
      telegramMessage.from?.is_bot
    ) {
      return;
    }

    const typingTask = this.startTyping(threadId).catch((error) => {
      this.logger.warn("Failed to send Telegram typing action", {
        error: String(error),
        threadId,
      });
    });

    options?.waitUntil?.(typingTask);
  }

  protected parseSlashCommand(
    telegramMessage: TelegramMessage
  ): { command: string; text: string } | null {
    const hasText = telegramMessage.text !== undefined;
    const text = hasText ? telegramMessage.text : telegramMessage.caption;
    const entities = hasText
      ? (telegramMessage.entities ?? [])
      : (telegramMessage.caption_entities ?? []);

    if (!text) {
      return null;
    }

    const commandEntity = entities.find(
      (entity) => entity.type === "bot_command" && entity.offset === 0
    );

    if (!commandEntity) {
      return null;
    }

    const rawCommand = this.entityText(text, commandEntity);
    if (!rawCommand.startsWith("/")) {
      return null;
    }

    const commandWithoutSlash = rawCommand.slice(1);
    const atIndex = commandWithoutSlash.indexOf("@");
    const commandName =
      atIndex === -1
        ? commandWithoutSlash
        : commandWithoutSlash.slice(0, atIndex);
    const targetBot =
      atIndex === -1 ? undefined : commandWithoutSlash.slice(atIndex + 1);

    if (!commandName) {
      return null;
    }

    if (targetBot && targetBot.toLowerCase() !== this.userName.toLowerCase()) {
      return null;
    }

    return {
      command: `/${commandName}`,
      text: text.slice(commandEntity.offset + commandEntity.length).trimStart(),
    };
  }

  protected handleCallbackQuery(
    callbackQuery: TelegramCallbackQuery,
    options?: WebhookOptions
  ): Promise<void> | void {
    if (!(this.chat && callbackQuery.message)) {
      return;
    }

    const threadId = this.threadIdForMessage(callbackQuery.message, {
      businessConnectionId: callbackQuery.message.business_connection_id,
    });

    const messageId = this.encodeMessageId(
      String(callbackQuery.message.chat.id),
      callbackQuery.message.message_id
    );

    const { actionId, value } = decodeTelegramCallbackData(callbackQuery.data);

    const task = this.chat.processAction(
      {
        adapter: this,
        actionId,
        value,
        messageId,
        threadId,
        user: this.toAuthor(callbackQuery.from),
        raw: callbackQuery,
      },
      options
    );

    const ackTask = this.telegramFetch<boolean>("answerCallbackQuery", {
      callback_query_id: callbackQuery.id,
    }).catch((error) => {
      this.logger.warn("Failed to acknowledge Telegram callback query", {
        callbackQueryId: callbackQuery.id,
        error: String(error),
      });
    });

    if (options?.waitUntil) {
      options.waitUntil(ackTask);
    }
    return task;
  }

  protected handleMessageReactionUpdate(
    reactionUpdate: TelegramMessageReactionUpdated,
    options?: WebhookOptions
  ): Promise<void>[] | void {
    const tasks: Promise<void>[] = [];
    if (!this.chat) {
      return tasks;
    }

    // A reaction update does not say whether its message is in a topic, so it
    // always resolves to the chat's thread.
    const threadId = this.encodeThreadId({
      chatId: String(reactionUpdate.chat.id),
    });

    const messageId = this.encodeMessageId(
      String(reactionUpdate.chat.id),
      reactionUpdate.message_id
    );

    const oldReactions = new Set(
      reactionUpdate.old_reaction.map((reaction) => this.reactionKey(reaction))
    );
    const newReactions = new Set(
      reactionUpdate.new_reaction.map((reaction) => this.reactionKey(reaction))
    );

    const actor = reactionUpdate.user
      ? this.toAuthor(reactionUpdate.user)
      : this.toReactionActorAuthor(reactionUpdate.chat);

    for (const reaction of reactionUpdate.new_reaction) {
      const key = this.reactionKey(reaction);
      if (!oldReactions.has(key)) {
        const task = this.chat.processReaction(
          {
            adapter: this,
            threadId,
            messageId,
            emoji: this.reactionToEmojiValue(reaction),
            rawEmoji: key,
            added: true,
            user: actor,
            raw: reactionUpdate,
          },
          options
        );
        if (task) {
          tasks.push(task);
        }
      }
    }

    for (const reaction of reactionUpdate.old_reaction) {
      const key = this.reactionKey(reaction);
      if (!newReactions.has(key)) {
        const task = this.chat.processReaction(
          {
            adapter: this,
            threadId,
            messageId,
            emoji: this.reactionToEmojiValue(reaction),
            rawEmoji: key,
            added: false,
            user: actor,
            raw: reactionUpdate,
          },
          options
        );
        if (task) {
          tasks.push(task);
        }
      }
    }
    return tasks;
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
    replyToMessageId?: string
  ): Promise<RawMessage<TelegramRawMessage>> {
    if (this.longMessages !== "split") {
      return await this.sendPostable(threadId, message, replyToMessageId);
    }

    const state: TelegramSplitSendState = {
      delivered: 0,
      lastDeliveredAt: 0,
      retryWaitMs: 0,
    };
    try {
      const parts = this.splitLongMessage(message, this.richMessagesAvailable);
      if (!parts) {
        return await this.sendPostable(
          threadId,
          message,
          replyToMessageId,
          state
        );
      }
      let sent: RawMessage<TelegramRawMessage> | undefined;
      for (const [index, part] of parts.entries()) {
        sent = await this.sendPostable(
          threadId,
          part,
          index === 0 ? replyToMessageId : undefined,
          state
        );
      }
      if (!sent) {
        throw new ValidationError("telegram", "Message text cannot be empty");
      }
      return sent;
    } catch (error) {
      if (state.delivered > 0) {
        this.logger.warn("Telegram split message only partly sent", {
          deliveredMessages: state.delivered,
          error: String(error),
          threadId,
        });
      }
      throw error;
    }
  }

  /**
   * Send one postable message. `splitState` is set in split mode: a text
   * message that doesn't fit a regular message after a rich fallback is
   * split again, and every text send is paced and retried through
   * `sendSplitPart`.
   */
  protected async sendPostable(
    threadId: string,
    message: AdapterPostableMessage,
    replyToMessageId?: string,
    splitState?: TelegramSplitSendState
  ): Promise<RawMessage<TelegramRawMessage>> {
    const parsedThread = this.resolveThreadId(threadId);
    // Resolve the reply target once so a malformed id fails before any
    // rendering or attachment downloads, and every send path threads it.
    const replyParameters = this.buildReplyParameters(
      replyToMessageId,
      parsedThread.chatId
    );

    const card = extractCard(message);
    const replyMarkup = card ? cardToTelegramInlineKeyboard(card) : undefined;
    const parseMode = this.resolveParseMode(message, card);
    const bodies = this.renderUntruncatedBodies(message, card);
    const files = extractFiles(message);
    const attachments = extractPostableAttachments(message);
    const { text, plainText } = this.truncateMessageBodies(
      bodies,
      parseMode,
      files.length > 0 || attachments.length > 0
        ? TELEGRAM_CAPTION_LIMIT
        : TELEGRAM_MESSAGE_LIMIT
    );

    if (files.length > 0 && attachments.length > 0) {
      throw new ValidationError(
        "telegram",
        "Telegram adapter does not support mixing file uploads and attachments in one message"
      );
    }

    const rich = this.resolveRichMessage(
      message,
      card,
      files.length,
      attachments.length
    );
    let rawMessages: TelegramMessage[];

    if (files.length > 0) {
      const [file] = files;
      if (!file) {
        throw new ValidationError("telegram", "File upload payload is empty");
      }

      rawMessages =
        files.length === 1
          ? [
              await this.sendDocument(
                parsedThread,
                file,
                text,
                plainText,
                replyMarkup,
                parseMode,
                replyParameters
              ),
            ]
          : await this.sendDocumentMediaGroup(
              parsedThread,
              files,
              text,
              plainText,
              replyMarkup,
              parseMode,
              replyParameters
            );
    } else if (attachments.length > 0) {
      const [attachment] = attachments;
      if (!attachment) {
        throw new ValidationError(
          "telegram",
          "Attachment upload payload is empty"
        );
      }

      rawMessages =
        attachments.length === 1
          ? [
              await this.sendAttachment(
                parsedThread,
                attachment,
                text,
                plainText,
                replyMarkup,
                parseMode,
                replyParameters
              ),
            ]
          : await this.sendAttachmentMediaGroup(
              parsedThread,
              attachments,
              text,
              plainText,
              replyMarkup,
              parseMode,
              replyParameters
            );
    } else {
      if (!text.trim()) {
        throw new ValidationError("telegram", "Message text cannot be empty");
      }

      const send = <T>(operation: () => Promise<T>): Promise<T> =>
        splitState
          ? this.sendSplitPart(operation, threadId, splitState)
          : operation();

      const sendRegular = async (): Promise<TelegramMessage[]> => {
        // In split mode, a message sized for a rich message, or sent after
        // rich messages became unavailable, can exceed the regular limit, so
        // it is split again instead of truncated.
        const parts =
          splitState && !this.fitsRegularMessage(bodies)
            ? this.splitLongMessage(message, false)
            : null;
        if (!parts) {
          return [
            await send(() =>
              this.sendRegularMessage(
                parsedThread,
                text,
                plainText,
                parseMode,
                replyMarkup,
                threadId,
                replyParameters
              )
            ),
          ];
        }

        const sent: TelegramMessage[] = [];
        for (const [index, part] of parts.entries()) {
          const partParseMode = this.resolveParseMode(part, null);
          const partBodies = this.renderMessageBodies(
            part,
            null,
            partParseMode
          );
          sent.push(
            await send(() =>
              this.sendRegularMessage(
                parsedThread,
                partBodies.text,
                partBodies.plainText,
                partParseMode,
                undefined,
                threadId,
                index === 0 ? replyParameters : undefined
              )
            )
          );
        }
        return sent;
      };

      rawMessages = rich
        ? await this.withTelegramRichFallback(
            async () => [
              await send(() =>
                this.telegramFetch<TelegramMessage>("sendRichMessage", {
                  ...this.buildChatTargetParams(parsedThread),
                  rich_message: { markdown: rich.markdown },
                  reply_markup: replyMarkup,
                  reply_parameters: replyParameters,
                })
              ),
            ],
            sendRegular,
            {
              method: "sendRichMessage",
              threadId,
            }
          )
        : await sendRegular();
    }

    const parsedMessages = rawMessages.map((rawMessage) =>
      this.parseTelegramMessage(
        rawMessage,
        this.threadIdForMessage(rawMessage, parsedThread),
        // The whole message's content only describes a single sent message.
        rich && rawMessages.length === 1
          ? {
              formatted: rich.formatted,
              text: rich.text,
            }
          : undefined
      )
    );

    for (const parsedMessage of parsedMessages) {
      this.cacheMessage(parsedMessage);
    }

    const sentMessage = parsedMessages.at(-1);
    if (!sentMessage) {
      throw new NetworkError(
        "telegram",
        "Telegram postMessage did not return any sent messages"
      );
    }

    return {
      id: sentMessage.id,
      threadId: sentMessage.threadId,
      raw: sentMessage.raw,
    };
  }

  async postChannelMessage(
    channelId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TelegramRawMessage>> {
    return this.postMessage(channelId, message);
  }

  /**
   * Send one message of a split-mode post through `send`. After the first
   * delivered message, the send waits until the per-chat pacing interval has
   * passed, and a rate-limited send waits out `retry_after` and tries again,
   * since earlier messages are already delivered and failing would leave the
   * post half sent. Before anything is delivered, a rate limit fails the post
   * like any other send.
   */
  protected async sendSplitPart<T>(
    send: () => Promise<T>,
    threadId: string,
    state: TelegramSplitSendState
  ): Promise<T> {
    if (state.delivered > 0) {
      const pacingMs =
        this.splitPartIntervalMs(threadId) -
        (Date.now() - state.lastDeliveredAt);
      if (pacingMs > 0) {
        await this.sleep(pacingMs);
      }
    }

    let attempt = 1;
    while (true) {
      try {
        const result = await send();
        state.delivered += 1;
        state.lastDeliveredAt = Date.now();
        return result;
      } catch (error) {
        if (
          !(error instanceof AdapterRateLimitError) ||
          state.delivered === 0 ||
          attempt >= TELEGRAM_SPLIT_PART_MAX_ATTEMPTS
        ) {
          throw error;
        }
        const retryAfterMs = (error.retryAfter ?? 1) * 1000;
        if (
          retryAfterMs > TELEGRAM_SPLIT_PART_RETRY_CAP_MS ||
          state.retryWaitMs + retryAfterMs > TELEGRAM_SPLIT_RETRY_BUDGET_MS
        ) {
          throw error;
        }
        this.logger.warn("Telegram rate limited a split message part", {
          attempt,
          retryAfterMs,
          threadId,
        });
        await this.sleep(retryAfterMs);
        state.retryWaitMs += retryAfterMs;
        attempt += 1;
      }
    }
  }

  /**
   * Minimum gap between the messages of a split long message, matching
   * Telegram's per-chat limits of about one message per second in private
   * chats and 20 messages per minute in groups.
   */
  protected splitPartIntervalMs(threadId: string): number {
    return this.isDM(threadId)
      ? TELEGRAM_DEFAULT_PRIVATE_STREAMING_EDIT_INTERVAL_MS
      : TELEGRAM_DEFAULT_NON_PRIVATE_STREAMING_EDIT_INTERVAL_MS;
  }

  /**
   * Post a message as a native Telegram reply to `messageId`.
   *
   * Telegram threads the answer to its question with `reply_parameters`, which
   * is what `Thread.reply()` expects an adapter to provide. Every Telegram
   * send is a single API call (text is truncated, media groups are one
   * request), so the reference always rides on that one call. With
   * `longMessages: "split"`, the reference rides on the first part.
   */
  async reply(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TelegramRawMessage>> {
    return this.postMessage(threadId, message, messageId);
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TelegramRawMessage>> {
    const parsedThread = this.resolveThreadId(threadId);
    const { messageId: telegramMessageId, compositeId } =
      this.decodeCompositeMessageId(messageId, parsedThread.chatId);

    const card = extractCard(message);
    const replyMarkup = card ? cardToTelegramInlineKeyboard(card) : undefined;
    const parseMode = this.resolveParseMode(message, card);
    const { text, plainText } = this.renderMessageBodies(
      message,
      card,
      parseMode
    );
    const rich = this.resolveRichMessage(message, card, 0, 0);

    if (!text.trim()) {
      throw new ValidationError("telegram", "Message text cannot be empty");
    }

    const editRegular = () =>
      this.withTelegramMarkdownFallback(
        parseMode,
        (resolvedParseMode, resolvedText) =>
          this.telegramFetch<TelegramMessage | true>("editMessageText", {
            ...this.buildChatTargetParams(parsedThread),
            message_id: telegramMessageId,
            text: resolvedText,
            reply_markup: replyMarkup ?? emptyTelegramInlineKeyboard(),
            parse_mode: toBotApiParseMode(resolvedParseMode),
          }),
        {
          initialText: text,
          fallbackText: plainText,
          messageId,
          method: "editMessageText",
          threadId,
        }
      );

    const result = rich
      ? await this.withTelegramRichFallback(
          () =>
            this.telegramFetch<TelegramMessage | true>("editMessageText", {
              ...this.buildChatTargetParams(parsedThread),
              message_id: telegramMessageId,
              rich_message: {
                markdown: rich.markdown,
              },
              reply_markup: replyMarkup ?? emptyTelegramInlineKeyboard(),
            }),
          editRegular,
          {
            messageId,
            method: "editMessageText",
            threadId,
          }
        )
      : await editRegular();

    if (result === true) {
      const existing = this.findCachedMessage(compositeId);
      if (!existing) {
        throw new NotImplementedError(
          "Telegram returned a non-message edit result and no cached message was found",
          "editMessage"
        );
      }

      const updated = new Message<TelegramRawMessage>({
        ...existing,
        text: rich?.text ?? text,
        formatted: rich?.formatted ?? this.formatConverter.toAst(text),
        metadata: {
          ...existing.metadata,
          edited: true,
          editedAt: new Date(),
        },
      });

      this.cacheMessage(updated);

      return {
        id: updated.id,
        threadId: updated.threadId,
        raw: updated.raw,
      };
    }

    const resultingThreadId = this.threadIdForMessage(result, parsedThread);

    const parsedMessage = this.parseTelegramMessage(
      result,
      resultingThreadId,
      rich
        ? {
            formatted: rich.formatted,
            text: rich.text,
          }
        : undefined
    );
    this.cacheMessage(parsedMessage);

    return {
      id: parsedMessage.id,
      threadId: parsedMessage.threadId,
      raw: result,
    };
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const parsedThread = this.resolveThreadId(threadId);
    const { messageId: telegramMessageId, compositeId } =
      this.decodeCompositeMessageId(messageId, parsedThread.chatId);

    if (parsedThread.businessConnectionId) {
      // The bot is not a participant in the owner <-> customer chat, so the
      // bot-scoped `deleteMessage` cannot address it. Requires the
      // `can_delete_sent_messages` (or `can_delete_all_messages`) right.
      await this.telegramFetch<boolean>("deleteBusinessMessages", {
        business_connection_id: parsedThread.businessConnectionId,
        message_ids: [telegramMessageId],
      });
    } else {
      await this.telegramFetch<boolean>("deleteMessage", {
        chat_id: parsedThread.chatId,
        message_id: telegramMessageId,
      });
    }

    this.deleteCachedMessage(compositeId);
  }

  async addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    const parsedThread = this.resolveThreadId(threadId);
    this.assertReactionsSupported(parsedThread, "addReaction");
    const { messageId: telegramMessageId } = this.decodeCompositeMessageId(
      messageId,
      parsedThread.chatId
    );

    await this.telegramFetch<boolean>("setMessageReaction", {
      chat_id: parsedThread.chatId,
      message_id: telegramMessageId,
      reaction: [this.toTelegramReaction(emoji)],
    });
  }

  async removeReaction(
    threadId: string,
    messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    const parsedThread = this.resolveThreadId(threadId);
    this.assertReactionsSupported(parsedThread, "removeReaction");
    const { messageId: telegramMessageId } = this.decodeCompositeMessageId(
      messageId,
      parsedThread.chatId
    );

    await this.telegramFetch<boolean>("setMessageReaction", {
      chat_id: parsedThread.chatId,
      message_id: telegramMessageId,
      reaction: [],
    });
  }

  /**
   * `setMessageReaction` has no `business_connection_id` parameter, and the
   * bot cannot address a business chat by `chat_id` alone, so reactions on
   * business threads fail with an opaque Telegram error. Surface that up
   * front instead.
   */
  protected assertReactionsSupported(
    thread: TelegramThreadId,
    method: string
  ): void {
    if (thread.businessConnectionId) {
      throw new NotImplementedError(
        "Telegram Bot API does not support reactions on behalf of a business account",
        method
      );
    }
  }

  async startTyping(threadId: string): Promise<void> {
    const parsedThread = this.resolveThreadId(threadId);
    await this.telegramFetch<boolean>("sendChatAction", {
      ...this.buildChatTargetParams(parsedThread),
      action: "typing",
    });
  }

  async stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<RawMessage<TelegramRawMessage> | null> {
    if (this.nativeStreaming && this.isDM(threadId)) {
      return await this.nativeDraftStream(threadId, textStream, options);
    }

    return await this.postAndEditStream(threadId, textStream, options);
  }

  /**
   * Post a placeholder message and edit it as chunks arrive.
   *
   * The adapter owns this loop rather than deferring to the chat core's
   * fallback so edits can be throttled to Telegram's per-chat rate limit,
   * which the core interval (500ms by default) sits under.
   */
  private async postAndEditStream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<RawMessage<TelegramRawMessage>> {
    const defaultIntervalMs = this.isDM(threadId)
      ? TELEGRAM_DEFAULT_PRIVATE_STREAMING_EDIT_INTERVAL_MS
      : TELEGRAM_DEFAULT_NON_PRIVATE_STREAMING_EDIT_INTERVAL_MS;
    const intervalMs = Math.max(
      this.clampInteger(
        options?.updateIntervalMs,
        0,
        0,
        Number.MAX_SAFE_INTEGER
      ),
      this.streamingEditIntervalMs ?? defaultIntervalMs
    );
    const placeholderText =
      options?.fallbackStreamingPlaceholderText === undefined
        ? TELEGRAM_STREAM_PLACEHOLDER_TEXT
        : options.fallbackStreamingPlaceholderText;

    const renderer = new StreamingMarkdownRenderer();
    let accumulated = "";
    let posted: RawMessage<TelegramRawMessage> | null = null;
    let editThreadId = threadId;
    let lastEditContent = "";
    let lastEditAt = 0;
    let blockedUntil = 0;
    let rateLimitError: AdapterRateLimitError | null = null;

    if (placeholderText !== null) {
      posted = await this.postMessage(threadId, placeholderText);
      editThreadId = posted.threadId || threadId;
      lastEditContent = placeholderText;
      lastEditAt = Date.now();
    }

    const applyEdit = async (content: string): Promise<void> => {
      if (!posted) {
        return;
      }

      posted = await this.editMessage(editThreadId, posted.id, {
        markdown: content,
      });
      editThreadId = posted.threadId || editThreadId;
      lastEditContent = content;
      lastEditAt = Date.now();
      blockedUntil = 0;
      rateLimitError = null;
    };

    const rememberRateLimit = (error: AdapterRateLimitError): void => {
      const retryAfterMs = Math.max(0, error.retryAfter ?? 1) * 1000;
      blockedUntil = Math.max(blockedUntil, Date.now() + retryAfterMs);
      rateLimitError = error;
    };

    const shouldEdit = (content: string): boolean =>
      Boolean(posted) &&
      content.trim().length > 0 &&
      content !== lastEditContent;

    const flushEdit = async (content: string): Promise<void> => {
      if (!shouldEdit(content)) {
        return;
      }

      try {
        await applyEdit(content);
      } catch (error) {
        if (error instanceof AdapterRateLimitError) {
          rememberRateLimit(error);
        }
        this.logger.warn("Telegram stream edit failed", {
          error: String(error),
          threadId,
        });
      }
    };

    const flushFinalEdit = async (content: string): Promise<void> => {
      if (!shouldEdit(content)) {
        return;
      }

      const blockedMs = Math.max(0, blockedUntil - Date.now());
      const pacingMs = Math.max(0, intervalMs - (Date.now() - lastEditAt));
      if (
        blockedMs > TELEGRAM_STREAM_FINAL_EDIT_RETRY_CAP_MS &&
        rateLimitError
      ) {
        throw rateLimitError;
      }
      await this.sleep(Math.max(blockedMs, pacingMs));

      try {
        await applyEdit(content);
        return;
      } catch (error) {
        if (!(error instanceof AdapterRateLimitError)) {
          throw error;
        }

        rememberRateLimit(error);
        const retryAfterMs = (error.retryAfter ?? 1) * 1000;
        if (retryAfterMs > TELEGRAM_STREAM_FINAL_EDIT_RETRY_CAP_MS) {
          throw error;
        }

        await this.sleep(retryAfterMs);
      }

      await applyEdit(content);
    };

    for await (const chunk of textStream) {
      let text: string | null = null;
      if (typeof chunk === "string") {
        text = chunk;
      } else if (chunk.type === "markdown_text") {
        text = chunk.text;
      }

      if (text === null) {
        continue;
      }

      accumulated += text;
      renderer.push(text);

      if (posted) {
        if (
          Date.now() >= blockedUntil &&
          Date.now() - lastEditAt >= intervalMs
        ) {
          await flushEdit(renderer.render());
        }
        continue;
      }

      const initial = renderer.render();
      if (initial.trim()) {
        posted = await this.postMessage(threadId, { markdown: initial });
        editThreadId = posted.threadId || threadId;
        lastEditContent = initial;
        lastEditAt = Date.now();
      }
    }

    const finalContent = renderer.finish();

    if (posted) {
      await flushFinalEdit(finalContent);
      return posted;
    }

    // Nothing was posted: the caller suppressed the placeholder and the stream
    // produced no renderable text.
    if (!accumulated.trim()) {
      throw new ValidationError(
        "telegram",
        "Telegram streaming requires text content"
      );
    }

    return await this.postMessage(threadId, { markdown: accumulated });
  }

  private async nativeDraftStream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<RawMessage<TelegramRawMessage>> {
    const parsedThread = this.resolveThreadId(threadId);
    const updateIntervalMs = this.clampInteger(
      options?.updateIntervalMs,
      TELEGRAM_DEFAULT_STREAM_UPDATE_INTERVAL_MS,
      0,
      Number.MAX_SAFE_INTEGER
    );

    const renderer = new StreamingMarkdownRenderer();
    const draftId = this.createDraftId();
    let accumulated = "";
    let lastDraftText: string | null = null;
    let lastFlushAt = 0;
    let draftStreamingEnabled = true;
    let streamUsesMarkdown = true;
    let streamUsesRich = this.richMessagesAvailable;

    const renderMarkdownForTelegram = (text: string): string =>
      convertEmojiPlaceholders(
        this.formatConverter.fromMarkdown(text),
        "gchat"
      );

    const renderMarkdownText = (text: string): string =>
      truncateForTelegram(
        renderMarkdownForTelegram(text),
        TELEGRAM_MESSAGE_LIMIT,
        "MarkdownV2"
      );

    const renderPlainText = (text: string): string =>
      truncateTextWithLinks(
        this.renderPlainTextMessage({ markdown: text }, null),
        TELEGRAM_MESSAGE_LIMIT,
        "..."
      );

    const sendDraft = async (
      text: string,
      useMarkdown: boolean
    ): Promise<void> => {
      if (!draftStreamingEnabled || text === lastDraftText) {
        return;
      }

      let draftText = text;
      if (streamUsesRich) {
        try {
          await this.telegramFetch<boolean>("sendRichMessageDraft", {
            ...this.buildChatTargetParams(parsedThread),
            draft_id: draftId,
            rich_message: {
              markdown: text,
            },
          });
          lastDraftText = text;
          lastFlushAt = Date.now();
          return;
        } catch (error) {
          if (!this.canFallbackFromRichMessage(error, "sendRichMessageDraft")) {
            draftStreamingEnabled = false;
            this.logger.warn("Telegram rich draft streaming update failed", {
              error: String(error),
              threadId,
            });
            return;
          }

          this.rememberRichMessageFailure(error, "sendRichMessageDraft");
          this.logger.warn(
            "Telegram rich draft failed; retrying with a regular draft",
            {
              error: String(error),
              threadId,
            }
          );
          streamUsesRich = false;
          draftText = useMarkdown
            ? renderMarkdownText(renderer.render())
            : renderPlainText(accumulated);
        }
      }

      try {
        if (useMarkdown) {
          await this.telegramFetch<boolean>("sendMessageDraft", {
            ...this.buildChatTargetParams(parsedThread),
            draft_id: draftId,
            text: draftText,
            parse_mode: toBotApiParseMode("MarkdownV2"),
          });
        } else {
          await this.telegramFetch<boolean>("sendMessageDraft", {
            ...this.buildChatTargetParams(parsedThread),
            draft_id: draftId,
            text: draftText,
          });
        }
        lastDraftText = draftText;
        lastFlushAt = Date.now();
      } catch (error) {
        if (useMarkdown && this.isTelegramMarkdownParseError(error)) {
          streamUsesMarkdown = false;

          const plainDraftText = renderPlainText(accumulated);

          try {
            await this.telegramFetch<boolean>("sendMessageDraft", {
              ...this.buildChatTargetParams(parsedThread),
              draft_id: draftId,
              text: plainDraftText,
            });
            lastDraftText = plainDraftText;
            lastFlushAt = Date.now();
          } catch (retryError) {
            draftStreamingEnabled = false;
            this.logger.warn("Telegram draft streaming update failed", {
              error: String(retryError),
              threadId,
            });
          }
          return;
        }

        draftStreamingEnabled = false;
        this.logger.warn("Telegram draft streaming update failed", {
          error: String(error),
          threadId,
        });
      }
    };

    const flushDraft = async (): Promise<void> => {
      if (!draftStreamingEnabled) {
        return;
      }

      let draftText: string;
      if (streamUsesRich) {
        draftText = truncateRichMarkdown(renderer.render());
      } else if (streamUsesMarkdown) {
        draftText = renderMarkdownText(renderer.render());
      } else {
        draftText = renderPlainText(accumulated);
      }
      await sendDraft(draftText, streamUsesMarkdown);
    };

    for await (const chunk of textStream) {
      let text: string | null = null;
      if (typeof chunk === "string") {
        text = chunk;
      } else if (chunk.type === "markdown_text") {
        text = chunk.text;
      }

      if (text === null) {
        continue;
      }

      accumulated += text;
      renderer.push(text);

      if (Date.now() - lastFlushAt >= updateIntervalMs) {
        await flushDraft();
      }
    }

    if (!accumulated.trim()) {
      throw new ValidationError(
        "telegram",
        "Telegram streaming requires text content"
      );
    }

    const finalMarkdown = renderer.finish();
    await flushDraft();

    if (streamUsesRich) {
      const markdown = truncateRichMarkdown(finalMarkdown);
      try {
        const raw = await this.telegramFetch<TelegramMessage>(
          "sendRichMessage",
          {
            ...this.buildChatTargetParams(parsedThread),
            rich_message: {
              markdown,
            },
          }
        );
        const resultingThreadId = this.threadIdForMessage(raw, parsedThread);
        const formatted = this.formatConverter.toAst(accumulated);
        const message = this.parseTelegramMessage(raw, resultingThreadId, {
          formatted,
          text: toPlainText(formatted),
        });
        this.cacheMessage(message);
        return {
          id: message.id,
          threadId: message.threadId,
          raw,
        };
      } catch (error) {
        if (!this.canFallbackFromRichMessage(error, "sendRichMessage")) {
          throw error;
        }
        this.rememberRichMessageFailure(error, "sendRichMessage");
      }
    }

    const plainText = renderPlainText(accumulated);
    const regularText = streamUsesMarkdown
      ? renderMarkdownText(finalMarkdown)
      : plainText;
    const raw = await this.sendRegularMessage(
      parsedThread,
      regularText,
      plainText,
      streamUsesMarkdown ? "MarkdownV2" : "plain",
      undefined,
      threadId
    );
    const resultingThreadId = this.threadIdForMessage(raw, parsedThread);
    const message = this.parseTelegramMessage(raw, resultingThreadId);
    this.cacheMessage(message);
    return {
      id: message.id,
      threadId: message.threadId,
      raw,
    };
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<TelegramRawMessage>> {
    return this.paginateMessages(this.messageCache.messages(threadId), options);
  }

  async fetchChannelMessages(
    channelId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<TelegramRawMessage>> {
    const byId = new Map<string, Message<TelegramRawMessage>>();

    for (const [threadId, messages] of this.messageCache.threads()) {
      let decoded: TelegramThreadId;
      try {
        decoded = this.decodeThreadId(threadId);
      } catch {
        continue;
      }

      if (decoded.chatId !== channelId) {
        continue;
      }

      for (const message of messages) {
        byId.set(message.id, message);
      }
    }

    const allMessages = [...byId.values()].sort((a, b) =>
      this.compareMessages(a, b)
    );
    return this.paginateMessages(allMessages, options);
  }

  async fetchMessage(
    _threadId: string,
    messageId: string
  ): Promise<Message<TelegramRawMessage> | null> {
    return this.findCachedMessage(messageId) ?? null;
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const parsedThread = this.resolveThreadId(threadId);
    const encodedThreadId = this.encodeThreadId(parsedThread);

    if (parsedThread.businessConnectionId) {
      // `getChat` has no business context and only resolves private chats
      // the bot has met directly, so a business customer may be unknown to
      // it. Fall back to the chat object from messages already seen.
      const chat = await this.fetchBusinessChat(parsedThread, encodedThreadId);
      return {
        id: encodedThreadId,
        channelId: parsedThread.chatId,
        channelName: chat ? this.chatDisplayName(chat) : undefined,
        isDM: true,
        metadata: {
          chat,
          businessConnectionId: parsedThread.businessConnectionId,
        },
      };
    }

    const chat = await this.telegramFetch<TelegramChat>("getChat", {
      chat_id: parsedThread.chatId,
    });

    return {
      id: encodedThreadId,
      channelId: String(chat.id),
      channelName: this.chatDisplayName(chat),
      isDM: chat.type === "private",
      metadata: {
        chat,
        messageThreadId: parsedThread.messageThreadId,
      },
    };
  }

  protected async fetchBusinessChat(
    thread: TelegramThreadId,
    threadId: string
  ): Promise<TelegramChat | undefined> {
    const cachedChat = this.messageCache.latest(threadId)?.raw.chat;
    try {
      return await this.telegramFetch<TelegramChat>("getChat", {
        chat_id: thread.chatId,
      });
    } catch (error) {
      if (!cachedChat) {
        throw error;
      }
      this.logger.debug(
        "Telegram getChat failed for business thread, using cached chat",
        { error: String(error), threadId }
      );
      return cachedChat;
    }
  }

  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const chat = await this.telegramFetch<TelegramChat>("getChat", {
      chat_id: channelId,
    });

    let memberCount: number | undefined;
    try {
      memberCount = await this.telegramFetch<number>("getChatMemberCount", {
        chat_id: channelId,
      });
    } catch {
      // Some chats disallow member count queries for bot scopes.
      memberCount = undefined;
    }

    return {
      id: String(chat.id),
      name: this.chatDisplayName(chat),
      isDM: chat.type === "private",
      memberCount,
      metadata: {
        chat,
      },
    };
  }

  channelIdFromThreadId(threadId: string): string {
    const { chatId, businessConnectionId } = this.resolveThreadId(threadId);
    // A business conversation is its own channel. Collapsing it to
    // `telegram:{chatId}` would post channel-level messages without
    // `business_connection_id` and share lock/history keys with the
    // customer's direct chat with the bot, which Telegram keeps separate.
    if (businessConnectionId) {
      return this.encodeThreadId({ chatId, businessConnectionId });
    }
    return `telegram:${chatId}`;
  }

  async openDM(userId: string): Promise<string> {
    return this.encodeThreadId({ chatId: userId });
  }

  isDM(threadId: string): boolean {
    const { chatId } = this.resolveThreadId(threadId);
    return !chatId.startsWith("-");
  }

  encodeThreadId(platformData: TelegramThreadId): string {
    if (platformData.businessConnectionId) {
      return `telegram:biz:${platformData.businessConnectionId}:${platformData.chatId}`;
    }

    if (typeof platformData.messageThreadId === "number") {
      return `telegram:${platformData.chatId}:${platformData.messageThreadId}`;
    }

    return `telegram:${platformData.chatId}`;
  }

  decodeThreadId(threadId: string): TelegramThreadId {
    const parts = threadId.split(":");
    if (parts[0] !== "telegram") {
      throw new ValidationError(
        "telegram",
        `Invalid Telegram thread ID: ${threadId}`
      );
    }

    if (parts[1] === "biz") {
      if (parts.length !== 4) {
        throw new ValidationError(
          "telegram",
          `Invalid Telegram business thread ID: ${threadId}`
        );
      }

      const businessConnectionId = parts[2];
      const chatId = parts[3];
      if (!(businessConnectionId && chatId)) {
        throw new ValidationError(
          "telegram",
          `Invalid Telegram business thread ID: ${threadId}`
        );
      }

      return {
        chatId,
        businessConnectionId,
      };
    }

    if (parts.length < 2 || parts.length > 3) {
      throw new ValidationError(
        "telegram",
        `Invalid Telegram thread ID: ${threadId}`
      );
    }

    const chatId = parts[1];
    if (!chatId) {
      throw new ValidationError(
        "telegram",
        `Invalid Telegram thread ID: ${threadId}`
      );
    }

    const messageThreadPart = parts[2];
    if (!messageThreadPart) {
      return { chatId };
    }

    const messageThreadId = Number.parseInt(messageThreadPart, 10);
    if (!Number.isFinite(messageThreadId)) {
      throw new ValidationError(
        "telegram",
        `Invalid Telegram thread topic ID in thread ID: ${threadId}`
      );
    }

    return {
      chatId,
      messageThreadId,
    };
  }

  /**
   * The thread a Telegram message belongs to. `target` is the thread a sent
   * message was posted to: it supplies the business connection, and the topic
   * when the Bot API response does not identify one.
   */
  private threadIdForMessage(
    message: Pick<
      TelegramMessage,
      "chat" | "is_topic_message" | "message_thread_id"
    >,
    target?: Pick<TelegramThreadId, "businessConnectionId" | "messageThreadId">
  ): string {
    return this.encodeThreadId({
      chatId: String(message.chat.id),
      messageThreadId: getTopicThreadId(message) ?? target?.messageThreadId,
      businessConnectionId: target?.businessConnectionId,
    });
  }

  parseMessage(raw: TelegramRawMessage): Message<TelegramRawMessage> {
    const threadId = this.threadIdForMessage(raw);

    const message = this.parseTelegramMessage(raw, threadId);
    this.cacheMessage(message);
    return message;
  }

  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  protected parseTelegramMessage(
    raw: TelegramMessage,
    threadId: string,
    content?: {
      formatted: FormattedContent;
      text: string;
    }
  ): Message<TelegramRawMessage> {
    const richMarkdown = raw.rich_message
      ? richMessageToMarkdown(raw.rich_message)
      : "";
    const plainText =
      content?.text ??
      raw.text ??
      raw.caption ??
      // A sticker carries no text, only the emoji it stands for. Without this
      // a sticker reaches the handler as an empty message and looks like a
      // delivery that lost its body. The emoji itself is optional, so fall
      // back to the sticker set's name, then to a plain label — never empty.
      (raw.sticker
        ? (raw.sticker.emoji ?? raw.sticker.set_name ?? "sticker")
        : undefined) ??
      describeNonFileContent(raw) ??
      (raw.rich_message ? richMessageToText(raw.rich_message) : "");
    const entities = raw.entities ?? raw.caption_entities ?? [];
    const text = content?.text
      ? content.text
      : applyTelegramEntities(plainText, entities);
    let author: TelegramMessageAuthor;

    if (raw.sender_business_bot) {
      // Outgoing business messages carry the owner in `from`; the bot that
      // actually sent them is `sender_business_bot`, so `isMe` follows it.
      author = this.toAuthor(raw.sender_business_bot);
    } else if (raw.from) {
      author = this.toAuthor(raw.from);
    } else if (raw.sender_chat) {
      author = this.toReactionActorAuthor(raw.sender_chat);
    } else {
      const fallbackName =
        this.chatDisplayName(raw.chat) ?? String(raw.chat.id);
      author = {
        userId: String(raw.chat.id),
        userName: fallbackName,
        fullName: fallbackName,
        isBot: "unknown" as const,
        isMe: false,
      };
    }

    const message = new Message<TelegramRawMessage>({
      id: this.encodeMessageId(String(raw.chat.id), raw.message_id),
      threadId,
      text,
      formatted:
        content?.formatted ??
        this.formatConverter.parseIncoming(richMarkdown || text).formatted,
      raw,
      author,
      metadata: {
        dateSent: new Date(raw.date * 1000),
        edited: raw.edit_date !== undefined,
        editedAt:
          raw.edit_date !== undefined
            ? new Date(raw.edit_date * 1000)
            : undefined,
      },
      attachments: this.extractAttachments(raw),
      replyTo: raw.reply_to_message
        ? this.parseTelegramMessage(raw.reply_to_message, threadId)
        : undefined,
      isMention: this.isBotMentioned(raw, plainText),
    });

    return message;
  }

  protected extractAttachments(raw: TelegramMessage): Attachment[] {
    const attachments: Attachment[] = [];

    const photo = raw.photo?.at(-1);
    if (photo) {
      attachments.push(
        this.createAttachment("image", photo.file_id, {
          size: photo.file_size,
          width: photo.width,
          height: photo.height,
          fileUniqueId: photo.file_unique_id,
          mimeType: "image/jpeg",
        })
      );
    }

    if (raw.video) {
      attachments.push(
        this.createAttachment("video", raw.video.file_id, {
          size: raw.video.file_size,
          width: raw.video.width,
          height: raw.video.height,
          name: raw.video.file_name,
          mimeType: raw.video.mime_type,
          fileUniqueId: raw.video.file_unique_id,
        })
      );
    }

    if (raw.audio) {
      attachments.push(
        this.createAttachment("audio", raw.audio.file_id, {
          size: raw.audio.file_size,
          name: raw.audio.file_name,
          mimeType: raw.audio.mime_type,
          fileUniqueId: raw.audio.file_unique_id,
        })
      );
    }

    if (raw.voice) {
      attachments.push(
        this.createAttachment("audio", raw.voice.file_id, {
          size: raw.voice.file_size,
          mimeType: raw.voice.mime_type,
          fileUniqueId: raw.voice.file_unique_id,
        })
      );
    }

    // When a message carries an animation, Telegram also sets `document` for
    // backward compatibility — it's the same file, so don't report it twice.
    if (raw.document && !raw.animation) {
      attachments.push(
        this.createAttachment("file", raw.document.file_id, {
          size: raw.document.file_size,
          name: raw.document.file_name,
          mimeType: raw.document.mime_type,
          fileUniqueId: raw.document.file_unique_id,
        })
      );
    }

    if (raw.video_note) {
      attachments.push(
        this.createAttachment("video", raw.video_note.file_id, {
          size: raw.video_note.file_size,
          width: raw.video_note.length,
          height: raw.video_note.length,
          fileUniqueId: raw.video_note.file_unique_id,
        })
      );
    }

    // An animation is Telegram's GIF: an MP4 without sound.
    if (raw.animation) {
      attachments.push(
        this.createAttachment("video", raw.animation.file_id, {
          size: raw.animation.file_size,
          width: raw.animation.width,
          height: raw.animation.height,
          name: raw.animation.file_name,
          mimeType: raw.animation.mime_type,
          fileUniqueId: raw.animation.file_unique_id,
        })
      );
    }

    // A still sticker is a WebP image; a video sticker is WebM and a Lottie
    // one the TGS container, neither of which renders as an image.
    if (raw.sticker) {
      const format = stickerAttachmentFormat(raw.sticker);
      attachments.push(
        this.createAttachment(format.type, raw.sticker.file_id, {
          size: raw.sticker.file_size,
          width: raw.sticker.width,
          height: raw.sticker.height,
          mimeType: format.mimeType,
          fileUniqueId: raw.sticker.file_unique_id,
        })
      );
    }

    if (raw.rich_message) {
      for (const media of richMessageMedia(raw.rich_message)) {
        attachments.push(
          this.createAttachment(media.type, media.file.file_id, {
            size: media.file.file_size,
            width: media.width,
            height: media.height,
            name: media.name,
            mimeType: media.mimeType,
            fileUniqueId: media.file.file_unique_id,
          })
        );
      }
    }

    return attachments;
  }

  protected createAttachment(
    type: Attachment["type"],
    fileId: string,
    metadata?: {
      size?: number;
      width?: number;
      height?: number;
      name?: string;
      mimeType?: string;
      fileUniqueId?: string;
    }
  ): Attachment {
    return {
      type,
      size: metadata?.size,
      width: metadata?.width,
      height: metadata?.height,
      name: metadata?.name,
      mimeType: metadata?.mimeType,
      fetchMetadata: {
        fileId,
        ...(metadata?.fileUniqueId
          ? { fileUniqueId: metadata.fileUniqueId }
          : {}),
      },
      fetchData: async () => this.downloadFile(fileId),
    };
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const fileId = attachment.fetchMetadata?.fileId;
    if (!fileId) {
      return attachment;
    }
    return {
      ...attachment,
      fetchData: async () => this.downloadFile(fileId),
    };
  }

  protected async downloadFile(fileId: string): Promise<Buffer | ArrayBuffer> {
    const file = await this.telegramFetch<TelegramFile>("getFile", {
      file_id: fileId,
    });

    if (!file.file_path) {
      throw new ResourceNotFoundError("telegram", "file", fileId);
    }

    const botToken = this.staticBotToken ?? (await this.resolveBotToken());
    const fileUrl = `${this.apiBaseUrl}/file/bot${botToken}/${file.file_path}`;

    // Downloads stay on the Web Fetch API so the adapter keeps working in
    // runtimes without Node networking (e.g. Cloudflare Workers). The host
    // is operator-configured and the path comes from Telegram's getFile, so
    // the guard here is the size cap and timeout.
    let response: Response;
    try {
      response = await fetch(fileUrl, {
        signal: AbortSignal.timeout(TELEGRAM_FILE_TIMEOUT_MS),
      });
    } catch (error) {
      throw new NetworkError(
        "telegram",
        `Failed to download Telegram file ${fileId}`,
        error instanceof Error ? error : undefined
      );
    }

    if (!response.ok) {
      throw new NetworkError(
        "telegram",
        `Failed to download Telegram file ${fileId}: ${response.status}`
      );
    }

    try {
      return await readTelegramFile(response, fileId);
    } catch (error) {
      if (error instanceof NetworkError) {
        throw error;
      }
      throw new NetworkError(
        "telegram",
        `Failed to download Telegram file ${fileId}`,
        error instanceof Error ? error : undefined
      );
    }
  }

  protected async sendDocument(
    thread: TelegramThreadId,
    file: {
      filename: string;
      data: Buffer | Blob | ArrayBuffer;
      mimeType?: string;
    },
    text: string,
    plainText: string,
    replyMarkup?: TelegramInlineKeyboardMarkup,
    parseMode: TelegramParseMode = "plain",
    replyParameters?: TelegramReplyParameters
  ): Promise<TelegramMessage> {
    const buffer = await this.toTelegramBuffer(file.data);

    return this.withTelegramMarkdownFallback(
      parseMode,
      (resolvedParseMode, resolvedText) =>
        this.telegramFetch<TelegramMessage>(
          "sendDocument",
          this.createTelegramDocumentFormData(
            thread,
            file,
            buffer,
            resolvedText,
            replyMarkup,
            resolvedParseMode,
            replyParameters
          )
        ),
      {
        initialText: text,
        fallbackText: plainText,
        method: "sendDocument",
        threadId: this.encodeThreadId(thread),
      }
    );
  }

  private createTelegramDocumentFormData(
    thread: TelegramThreadId,
    file: {
      filename: string;
      mimeType?: string;
    },
    buffer: Buffer,
    text: string,
    replyMarkup?: TelegramInlineKeyboardMarkup,
    parseMode: TelegramParseMode = "plain",
    replyParameters?: TelegramReplyParameters
  ): FormData {
    const formData = new FormData();
    this.appendChatTargetToFormData(formData, thread);
    this.appendReplyParameters(formData, replyParameters);

    if (text.trim()) {
      formData.append(
        "caption",
        truncateForTelegram(text, TELEGRAM_CAPTION_LIMIT, parseMode)
      );
      const botApiParseMode = toBotApiParseMode(parseMode);
      if (botApiParseMode) {
        formData.append("parse_mode", botApiParseMode);
      }
    }

    const blob = new Blob([new Uint8Array(buffer)], {
      type: file.mimeType ?? "application/octet-stream",
    });
    formData.append("document", blob, file.filename);
    if (replyMarkup) {
      formData.append("reply_markup", JSON.stringify(replyMarkup));
    }

    return formData;
  }

  protected async sendAttachment(
    thread: TelegramThreadId,
    attachment: Attachment,
    text: string,
    plainText: string,
    replyMarkup?: TelegramInlineKeyboardMarkup,
    parseMode: TelegramParseMode = "plain",
    replyParameters?: TelegramReplyParameters
  ): Promise<TelegramMessage> {
    const upload = ATTACHMENT_UPLOADS[attachment.type];
    const data =
      attachment.data ??
      (attachment.fetchData ? await attachment.fetchData() : undefined);

    if (!(data || attachment.url)) {
      throw new ValidationError(
        "telegram",
        `Attachment data or URL required for ${attachment.type}`
      );
    }

    const buffer = data ? await this.toTelegramBuffer(data) : undefined;

    return this.withTelegramMarkdownFallback(
      parseMode,
      (resolvedParseMode, resolvedText) => {
        if (!buffer) {
          const payload: Record<string, unknown> = {
            ...this.buildChatTargetParams(thread),
            [upload.field]: attachment.url,
            reply_parameters: replyParameters,
          };

          if (resolvedText.trim()) {
            payload.caption = truncateForTelegram(
              resolvedText,
              TELEGRAM_CAPTION_LIMIT,
              resolvedParseMode
            );
            const botApiParseMode = toBotApiParseMode(resolvedParseMode);
            if (botApiParseMode) {
              payload.parse_mode = botApiParseMode;
            }
          }

          if (attachment.type === "video") {
            if (Number.isInteger(attachment.width)) {
              payload.width = attachment.width;
            }
            if (Number.isInteger(attachment.height)) {
              payload.height = attachment.height;
            }
          }

          if (replyMarkup) {
            payload.reply_markup = replyMarkup;
          }

          return this.telegramFetch<TelegramMessage>(upload.method, payload);
        }

        const formData = new FormData();

        this.appendChatTargetToFormData(formData, thread);

        if (resolvedText.trim()) {
          formData.append(
            "caption",
            truncateForTelegram(
              resolvedText,
              TELEGRAM_CAPTION_LIMIT,
              resolvedParseMode
            )
          );
          const botApiParseMode = toBotApiParseMode(resolvedParseMode);
          if (botApiParseMode) {
            formData.append("parse_mode", botApiParseMode);
          }
        }

        if (attachment.type === "video") {
          if (Number.isInteger(attachment.width)) {
            formData.append("width", String(attachment.width));
          }
          if (Number.isInteger(attachment.height)) {
            formData.append("height", String(attachment.height));
          }
        }

        const blob = new Blob([new Uint8Array(buffer)], {
          type: attachment.mimeType ?? "application/octet-stream",
        });
        formData.append(upload.field, blob, attachment.name ?? "attachment");
        if (replyMarkup) {
          formData.append("reply_markup", JSON.stringify(replyMarkup));
        }
        this.appendReplyParameters(formData, replyParameters);

        return this.telegramFetch<TelegramMessage>(upload.method, formData);
      },
      {
        initialText: text,
        fallbackText: plainText,
        method: upload.method,
        threadId: this.encodeThreadId(thread),
      }
    );
  }

  protected async sendDocumentMediaGroup(
    thread: TelegramThreadId,
    files: FileUpload[],
    text: string,
    plainText: string,
    replyMarkup?: TelegramInlineKeyboardMarkup,
    parseMode: TelegramParseMode = "plain",
    replyParameters?: TelegramReplyParameters
  ): Promise<TelegramMessage[]> {
    this.validateMediaGroupLength(files.length);

    if (replyMarkup) {
      throw new ValidationError(
        "telegram",
        "Telegram media groups do not support inline keyboards"
      );
    }

    const parts: TelegramMediaGroupPart[] = [];
    for (const [index, file] of files.entries()) {
      parts.push({
        buffer: await this.toTelegramBuffer(file.data),
        filename: file.filename,
        media: `attach://media${index}`,
        mimeType: file.mimeType,
        type: "document",
      });
    }

    return this.withTelegramMarkdownFallback(
      parseMode,
      (resolvedParseMode, resolvedText) =>
        this.telegramFetch<TelegramMessage[]>(
          "sendMediaGroup",
          this.createTelegramMediaGroupFormData(
            thread,
            parts,
            resolvedText,
            resolvedParseMode,
            replyParameters
          )
        ),
      {
        initialText: text,
        fallbackText: plainText,
        method: "sendMediaGroup",
        threadId: this.encodeThreadId(thread),
      }
    );
  }

  protected async sendAttachmentMediaGroup(
    thread: TelegramThreadId,
    attachments: Attachment[],
    text: string,
    plainText: string,
    replyMarkup?: TelegramInlineKeyboardMarkup,
    parseMode: TelegramParseMode = "plain",
    replyParameters?: TelegramReplyParameters
  ): Promise<TelegramMessage[]> {
    this.validateMediaGroupLength(attachments.length);
    this.validateAttachmentMediaGroupTypes(attachments);

    if (replyMarkup) {
      throw new ValidationError(
        "telegram",
        "Telegram media groups do not support inline keyboards"
      );
    }

    const parts: TelegramMediaGroupPart[] = [];
    for (const [index, attachment] of attachments.entries()) {
      const data =
        attachment.data ??
        (attachment.fetchData ? await attachment.fetchData() : undefined);

      if (!(data || attachment.url)) {
        throw new ValidationError(
          "telegram",
          `Attachment data or URL required for ${attachment.type}`
        );
      }

      const buffer = data ? await this.toTelegramBuffer(data) : undefined;
      const media = buffer ? `attach://media${index}` : attachment.url;
      if (!media) {
        throw new ValidationError(
          "telegram",
          `Attachment data or URL required for ${attachment.type}`
        );
      }

      parts.push({
        buffer,
        filename: attachment.name ?? `attachment-${index}`,
        height: attachment.height,
        media,
        mimeType: attachment.mimeType,
        type: ATTACHMENT_MEDIA_GROUP_TYPES[attachment.type],
        width: attachment.width,
      });
    }

    return this.withTelegramMarkdownFallback(
      parseMode,
      (resolvedParseMode, resolvedText) =>
        this.telegramFetch<TelegramMessage[]>(
          "sendMediaGroup",
          this.createTelegramMediaGroupFormData(
            thread,
            parts,
            resolvedText,
            resolvedParseMode,
            replyParameters
          )
        ),
      {
        initialText: text,
        fallbackText: plainText,
        method: "sendMediaGroup",
        threadId: this.encodeThreadId(thread),
      }
    );
  }

  private createTelegramMediaGroupFormData(
    thread: TelegramThreadId,
    parts: TelegramMediaGroupPart[],
    text: string,
    parseMode: TelegramParseMode,
    replyParameters?: TelegramReplyParameters
  ): FormData {
    const formData = new FormData();
    this.appendChatTargetToFormData(formData, thread);
    this.appendReplyParameters(formData, replyParameters);

    // Telegram shows an album's caption from the first item that carries one;
    // on a later item it renders under that media instead of the whole group.
    const captionIndex = 0;
    const botApiParseMode = toBotApiParseMode(parseMode);
    const media = parts.map((part, index): Record<string, unknown> => {
      const item: Record<string, unknown> = {
        media: part.media,
        type: part.type,
      };

      if (index === captionIndex && text.trim()) {
        item.caption = truncateForTelegram(
          text,
          TELEGRAM_CAPTION_LIMIT,
          parseMode
        );
        if (botApiParseMode) {
          item.parse_mode = botApiParseMode;
        }
      }

      if (part.type === "video") {
        if (Number.isInteger(part.width)) {
          item.width = part.width;
        }
        if (Number.isInteger(part.height)) {
          item.height = part.height;
        }
      }

      return item;
    });
    formData.append("media", JSON.stringify(media));

    for (const [index, part] of parts.entries()) {
      if (!part.buffer) {
        continue;
      }

      const blob = new Blob([new Uint8Array(part.buffer)], {
        type: part.mimeType ?? "application/octet-stream",
      });
      formData.append(`media${index}`, blob, part.filename ?? `media-${index}`);
    }

    return formData;
  }

  private validateMediaGroupLength(count: number): void {
    if (count < TELEGRAM_MEDIA_GROUP_MIN || count > TELEGRAM_MEDIA_GROUP_MAX) {
      throw new ValidationError(
        "telegram",
        "Telegram media groups support 2-10 files"
      );
    }
  }

  private validateAttachmentMediaGroupTypes(attachments: Attachment[]): void {
    const categories = new Set(
      attachments.map((attachment) => {
        if (attachment.type === "file") {
          return "document";
        }
        if (attachment.type === "audio") {
          return "audio";
        }
        return "visual";
      })
    );

    if (categories.size > 1) {
      throw new ValidationError(
        "telegram",
        "Telegram media groups can mix photos and videos, but documents and audio files must be grouped only with the same type"
      );
    }
  }

  protected async toTelegramBuffer(
    data: Buffer | Blob | ArrayBuffer
  ): Promise<Buffer> {
    return await toBuffer(data, { platform: "telegram" });
  }

  protected paginateMessages(
    messages: Message<TelegramRawMessage>[],
    options: FetchOptions
  ): FetchResult<TelegramRawMessage> {
    return paginateCachedMessages(messages, options);
  }

  protected cacheMessage(message: Message<TelegramRawMessage>): void {
    this.messageCache.upsert(message);
  }

  protected findCachedMessage(
    messageId: string
  ): Message<TelegramRawMessage> | undefined {
    return this.messageCache.find(messageId);
  }

  protected deleteCachedMessage(messageId: string): void {
    this.messageCache.delete(messageId);
  }

  protected compareMessages(
    a: Message<TelegramRawMessage>,
    b: Message<TelegramRawMessage>
  ): number {
    return compareMessagesByTime(a, b, (id) => this.messageSequence(id));
  }

  protected messageSequence(messageId: string): number {
    return defaultMessageSequence(messageId);
  }

  protected createDraftId(): number {
    this.nextDraftId =
      this.nextDraftId >= 2_147_483_647 ? 1 : this.nextDraftId + 1;
    return this.nextDraftId;
  }

  protected resolveThreadId(value: string): TelegramThreadId {
    if (value.startsWith("telegram:")) {
      return this.decodeThreadId(value);
    }

    return { chatId: value };
  }

  /**
   * Bot API chat-target fields (`chat_id`, `message_thread_id`, and optionally
   * `business_connection_id`) derived from a decoded thread.
   */
  protected buildChatTargetParams(thread: TelegramThreadId): {
    business_connection_id?: string;
    chat_id: string;
    message_thread_id?: number;
  } {
    const params: {
      business_connection_id?: string;
      chat_id: string;
      message_thread_id?: number;
    } = {
      chat_id: thread.chatId,
    };

    if (typeof thread.messageThreadId === "number") {
      params.message_thread_id = thread.messageThreadId;
    }

    if (thread.businessConnectionId) {
      params.business_connection_id = thread.businessConnectionId;
    }

    return params;
  }

  protected appendChatTargetToFormData(
    formData: FormData,
    thread: TelegramThreadId
  ): void {
    formData.append("chat_id", thread.chatId);
    if (typeof thread.messageThreadId === "number") {
      formData.append("message_thread_id", String(thread.messageThreadId));
    }
    if (thread.businessConnectionId) {
      formData.append("business_connection_id", thread.businessConnectionId);
    }
  }

  protected encodeMessageId(chatId: string, messageId: number): string {
    return `${chatId}:${messageId}`;
  }

  /**
   * Build Bot API `reply_parameters` for an optional reply target.
   *
   * `allow_sending_without_reply` keeps delivery working when the target was
   * deleted in the meantime: the message arrives unthreaded instead of the
   * send failing outright. The same applies to a message id that never
   * existed in the chat or lives in another forum topic — only the chat half
   * of a composite target is validated here, so those deliver unthreaded
   * without an error.
   */
  protected buildReplyParameters(
    replyToMessageId: string | undefined,
    expectedChatId: string
  ): TelegramReplyParameters | undefined {
    if (!replyToMessageId) {
      return undefined;
    }

    const { messageId } = this.decodeCompositeMessageId(
      replyToMessageId,
      expectedChatId
    );

    return { message_id: messageId, allow_sending_without_reply: true };
  }

  private appendReplyParameters(
    formData: FormData,
    replyParameters: TelegramReplyParameters | undefined
  ): void {
    if (replyParameters) {
      formData.append("reply_parameters", JSON.stringify(replyParameters));
    }
  }

  protected decodeCompositeMessageId(
    messageId: string,
    expectedChatId?: string
  ): { chatId: string; messageId: number; compositeId: string } {
    const compositeMatch = messageId.match(MESSAGE_ID_PATTERN);

    if (compositeMatch) {
      const [, chatId, rawMessageId] = compositeMatch;
      const parsedMessageId = Number.parseInt(rawMessageId, 10);

      if (expectedChatId && chatId !== expectedChatId) {
        throw new ValidationError(
          "telegram",
          `Message ID chat mismatch: expected ${expectedChatId}, got ${chatId}`
        );
      }

      return {
        chatId,
        messageId: parsedMessageId,
        compositeId: `${chatId}:${parsedMessageId}`,
      };
    }

    if (!expectedChatId) {
      throw new ValidationError(
        "telegram",
        `Telegram message ID must be in <chatId>:<messageId> format, got: ${messageId}`
      );
    }

    if (!BARE_MESSAGE_ID_PATTERN.test(messageId)) {
      throw new ValidationError(
        "telegram",
        `Invalid Telegram message ID: ${messageId}`
      );
    }
    const parsedMessageId = Number.parseInt(messageId, 10);

    return {
      chatId: expectedChatId,
      messageId: parsedMessageId,
      compositeId: `${expectedChatId}:${parsedMessageId}`,
    };
  }

  protected toAuthor(user: TelegramUser): TelegramMessageAuthor {
    const fullName = [user.first_name, user.last_name]
      .filter(Boolean)
      .join(" ")
      .trim();

    return {
      userId: String(user.id),
      userName: user.username ?? user.first_name ?? String(user.id),
      fullName: fullName || user.username || String(user.id),
      isBot: user.is_bot,
      isMe: String(user.id) === this._botUserId,
    };
  }

  protected toReactionActorAuthor(chat: TelegramChat): TelegramMessageAuthor {
    const name = this.chatDisplayName(chat) ?? String(chat.id);
    return {
      userId: `chat:${chat.id}`,
      userName: name,
      fullName: name,
      isBot: "unknown" as const,
      isMe: false,
    };
  }

  protected chatDisplayName(chat: TelegramChat): string | undefined {
    if (chat.title) {
      return chat.title;
    }

    const privateName = [chat.first_name, chat.last_name]
      .filter(Boolean)
      .join(" ")
      .trim();
    if (privateName) {
      return privateName;
    }

    return chat.username;
  }

  protected isBotMentioned(message: TelegramMessage, text: string): boolean {
    // Replying to one of the bot's own messages addresses it as directly as an
    // @mention does — it is how Telegram users continue a conversation without
    // repeating the handle. Opt-in, and checked before the empty-text guard so
    // a reply carrying only a photo or a document still counts.
    //
    // Two payload shapes look like a reply to the bot but are not one:
    // - In forum topics every message carries reply_to_message pointing at the
    //   topic-creation service message (its message_id equals
    //   message_thread_id), authored by whoever created the topic — the bot,
    //   when it did. Only an explicit reply to a different message counts.
    //   This applies to topic messages only: in a regular supergroup a reply
    //   also carries message_thread_id, identifying the reply thread by its
    //   root message, and that reply does address the bot.
    // - The Bot API echoes the bot's own outbound replies back in send
    //   responses; the bot replying to itself is not a user addressing it.
    if (
      this.mentionOnReply &&
      this._botUserId &&
      message.reply_to_message?.from &&
      String(message.reply_to_message.from.id) === this._botUserId &&
      !(
        message.is_topic_message &&
        message.reply_to_message.message_id === message.message_thread_id
      ) &&
      !(message.from && String(message.from.id) === this._botUserId)
    ) {
      return true;
    }

    if (!text) {
      return false;
    }

    const username = this._userName;

    const entities = message.entities ?? message.caption_entities ?? [];
    for (const entity of entities) {
      if (entity.type === "mention") {
        const mentionText = this.entityText(text, entity);
        if (mentionText.toLowerCase() === `@${username.toLowerCase()}`) {
          return true;
        }
      }

      if (
        entity.type === "text_mention" &&
        entity.user &&
        this._botUserId &&
        String(entity.user.id) === this._botUserId
      ) {
        return true;
      }

      if (entity.type === "bot_command") {
        const commandText = this.entityText(text, entity);
        if (commandText.toLowerCase().endsWith(`@${username.toLowerCase()}`)) {
          return true;
        }
      }
    }

    const mentionRegex = this.getMentionRegex(username);
    return mentionRegex.test(text);
  }

  private getMentionRegex(username: string): RegExp {
    if (!this._mentionRegex || this._mentionRegexUsername !== username) {
      this._mentionRegexUsername = username;
      this._mentionRegex = new RegExp(
        `@${this.escapeRegex(username)}(?![\\w-])`,
        "i"
      );
    }

    return this._mentionRegex;
  }

  protected entityText(text: string, entity: TelegramMessageEntity): string {
    return text.slice(entity.offset, entity.offset + entity.length);
  }

  protected escapeRegex(input: string): string {
    return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  protected normalizeUserName(value: unknown): string {
    if (typeof value !== "string") {
      return "bot";
    }

    return value.replace(LEADING_AT_PATTERN, "").trim() || "bot";
  }

  protected resolveParseMode(
    message: AdapterPostableMessage,
    card: ReturnType<typeof extractCard>
  ): TelegramParseMode {
    // Cards and any message routed through the format converter are rendered
    // as MarkdownV2, so Telegram must parse them with MarkdownV2.
    if (card) {
      return "MarkdownV2";
    }
    // Plain strings and raw messages ship verbatim — no markdown parsing.
    if (typeof message === "string") {
      return "plain";
    }
    if (typeof message === "object" && message !== null && "raw" in message) {
      return "plain";
    }
    // Every other shape ({markdown}, {ast}, JSX, etc.) flows through
    // formatConverter.renderPostable, which emits MarkdownV2.
    return "MarkdownV2";
  }

  protected resolveRichMessage(
    message: AdapterPostableMessage,
    card: ReturnType<typeof extractCard>,
    fileCount: number,
    attachmentCount: number
  ): {
    formatted: FormattedContent;
    markdown: string;
    text: string;
  } | null {
    if (
      !this.richMessagesAvailable ||
      card ||
      fileCount > 0 ||
      attachmentCount > 0 ||
      typeof message === "string" ||
      "raw" in message
    ) {
      return null;
    }

    if ("markdown" in message) {
      const formatted = this.formatConverter.toAst(message.markdown);
      return {
        formatted,
        markdown: truncateRichMarkdown(this.renderRichMarkdown(message)),
        text: toPlainText(formatted),
      };
    }

    if ("ast" in message) {
      return {
        formatted: message.ast,
        markdown: truncateRichMarkdown(this.renderRichMarkdown(message)),
        text: toPlainText(message.ast),
      };
    }

    return null;
  }

  /**
   * Render the untruncated rich-message markdown for a `{ markdown }` or
   * `{ ast }` message, with emoji placeholders resolved.
   */
  protected renderRichMarkdown(
    message: { markdown: string } | { ast: Root }
  ): string {
    return convertEmojiPlaceholders(
      "markdown" in message ? message.markdown : stringifyMarkdown(message.ast),
      "gchat"
    );
  }

  protected renderPlainTextMessage(
    message: AdapterPostableMessage,
    card: ReturnType<typeof extractCard>
  ): string {
    if (card) {
      return cardToFallbackText(card);
    }
    if (typeof message === "string") {
      return message;
    }
    if ("raw" in message) {
      return message.raw;
    }
    if ("markdown" in message) {
      return this.resolveTelegramFallbackText(
        message.markdown,
        toPlainTextWithLinks(this.formatConverter.toAst(message.markdown))
      );
    }
    if ("ast" in message) {
      return toPlainTextWithLinks(message.ast);
    }
    return this.formatConverter.renderPostable(message);
  }

  /**
   * Render the regular-message body and its plain-text fallback, both with
   * emoji placeholders resolved and truncated to Telegram's message limit.
   */
  protected renderMessageBodies(
    message: AdapterPostableMessage,
    card: ReturnType<typeof extractCard>,
    parseMode: TelegramParseMode
  ): TelegramMessageBodies {
    return this.truncateMessageBodies(
      this.renderUntruncatedBodies(message, card),
      parseMode
    );
  }

  protected truncateMessageBodies(
    bodies: TelegramMessageBodies,
    parseMode: TelegramParseMode,
    plainTextLimit = TELEGRAM_MESSAGE_LIMIT
  ): TelegramMessageBodies {
    return {
      plainText: truncateTextWithLinks(bodies.plainText, plainTextLimit, "..."),
      text: truncateForTelegram(bodies.text, TELEGRAM_MESSAGE_LIMIT, parseMode),
    };
  }

  protected renderUntruncatedBodies(
    message: AdapterPostableMessage,
    card: ReturnType<typeof extractCard>
  ): TelegramMessageBodies {
    return {
      plainText: convertEmojiPlaceholders(
        this.renderPlainTextMessage(message, card),
        "gchat"
      ),
      text: convertEmojiPlaceholders(
        card
          ? this.formatConverter.fromMarkdown(
              cardToFallbackText(card, { boldFormat: "**" })
            )
          : this.formatConverter.renderPostable(message),
        "gchat"
      ),
    };
  }

  /**
   * Whether a regular message and its plain-text fallback both fit without
   * truncation.
   */
  protected fitsRegularMessage(bodies: TelegramMessageBodies): boolean {
    return (
      bodies.text.length <= TELEGRAM_MESSAGE_LIMIT &&
      bodies.plainText.length <= TELEGRAM_MESSAGE_LIMIT
    );
  }

  /**
   * Split a text-only message that is too long for one Telegram message into
   * ordered parts that each fit. Parts are sized for a rich message when
   * `richLimit` is set, otherwise for a regular message and its plain-text
   * fallback. Returns `null` when the message fits as it would be sent.
   *
   * The fit check measures exactly what `sendPostable` would send for the
   * original message. A rich message whose markdown source is over the limit
   * but fits once re-rendered from its AST comes back as a single `{ ast }`
   * part, so it is sent whole instead of truncated.
   */
  protected splitLongMessage(
    message: AdapterPostableMessage,
    richLimit: boolean
  ): AdapterPostableMessage[] | null {
    if (
      extractCard(message) ||
      extractFiles(message).length > 0 ||
      extractPostableAttachments(message).length > 0
    ) {
      return null;
    }

    if (typeof message === "string" || "raw" in message) {
      // Resolve placeholders first, so a break can't land inside one and
      // each part's length is its length as sent.
      const source = convertEmojiPlaceholders(
        typeof message === "string" ? message : message.raw,
        "gchat"
      );
      if (source.length <= TELEGRAM_MESSAGE_LIMIT) {
        return null;
      }
      // A break can leave a whitespace-only part, which Telegram rejects.
      const parts = splitText(
        source,
        (value) => value.length <= TELEGRAM_MESSAGE_LIMIT
      ).filter((part) => part.trim().length > 0);
      if (parts.length === 0) {
        return null;
      }
      return typeof message === "string"
        ? parts
        : parts.map((raw) => ({ raw }));
    }

    if (!("markdown" in message || "ast" in message)) {
      return null;
    }

    const fitsAsSent = richLimit
      ? fitsRichMessage(this.renderRichMarkdown(message))
      : this.fitsRegularMessage(this.renderUntruncatedBodies(message, null));
    if (fitsAsSent) {
      return null;
    }

    // Resolve placeholders in the source, as a whole rich post does.
    // Re-rendering parts from the AST escapes the underscores in a
    // placeholder such as `{{emoji:thumbs_up}}`, so it would no longer match.
    const ast =
      "markdown" in message
        ? this.formatConverter.toAst(
            convertEmojiPlaceholders(message.markdown, "gchat")
          )
        : message.ast;

    const fits = richLimit
      ? (root: Root) => fitsRichMessage(this.renderRichMarkdown({ ast: root }))
      : (root: Root) =>
          this.fitsRegularMessage(
            this.renderUntruncatedBodies({ ast: root }, null)
          );

    const parts = splitMarkdownAst(ast, fits).filter(
      (part) => this.formatConverter.fromAst(part).trim().length > 0
    );
    // A regular message that still fits in one part only failed the check
    // because of its plain-text fallback, which `sendPostable` builds from
    // the original markdown when the AST has no plain text. Sending it as is
    // keeps that fallback instead of an empty one.
    if (parts.length === 0 || (parts.length === 1 && !richLimit)) {
      return null;
    }
    return parts.map((part) => ({ ast: part }));
  }

  protected resolveTelegramFallbackText(
    originalText: string,
    fallbackText: string
  ): string {
    return fallbackText.trim() ? fallbackText : originalText;
  }

  protected async sendRegularMessage(
    thread: TelegramThreadId,
    text: string,
    plainText: string,
    parseMode: TelegramParseMode,
    replyMarkup: TelegramInlineKeyboardMarkup | undefined,
    threadId: string,
    replyParameters?: TelegramReplyParameters
  ): Promise<TelegramMessage> {
    return this.withTelegramMarkdownFallback(
      parseMode,
      (resolvedParseMode, resolvedText) =>
        this.telegramFetch<TelegramMessage>("sendMessage", {
          ...this.buildChatTargetParams(thread),
          text: resolvedText,
          reply_markup: replyMarkup,
          parse_mode: toBotApiParseMode(resolvedParseMode),
          reply_parameters: replyParameters,
        }),
      {
        initialText: text,
        fallbackText: plainText,
        method: "sendMessage",
        threadId,
      }
    );
  }

  protected canFallbackFromRichMessage(
    error: unknown,
    method: string
  ): boolean {
    const message =
      error instanceof ValidationError ? error.message.toLowerCase() : "";
    const missingMethod =
      message.includes("method") && message.includes("not found");
    const unsupportedRich =
      message.includes("rich message") && message.includes("unsupported");
    // A gateway that predates reply support may reject the extra
    // `reply_parameters` field; degrade to a regular send, which threads it.
    const rejectedReplyParameters = message.includes("reply_parameters");

    return (
      (method.startsWith("sendRichMessage") &&
        error instanceof ResourceNotFoundError) ||
      (error instanceof ValidationError &&
        (message.includes("can't parse") ||
          missingMethod ||
          unsupportedRich ||
          rejectedReplyParameters))
    );
  }

  protected rememberRichMessageFailure(error: unknown, method: string): void {
    const message =
      error instanceof ValidationError ? error.message.toLowerCase() : "";
    const missingMethod =
      message.includes("method") && message.includes("not found");
    const unsupportedRich =
      message.includes("rich message") && message.includes("unsupported");

    if (
      (method.startsWith("sendRichMessage") &&
        error instanceof ResourceNotFoundError) ||
      (error instanceof ValidationError && (missingMethod || unsupportedRich))
    ) {
      this.richMessagesAvailable = false;
    }
  }

  protected toTelegramReaction(
    emoji: EmojiValue | string
  ): TelegramReactionType {
    if (typeof emoji !== "string") {
      return {
        type: "emoji",
        emoji: defaultEmojiResolver.toGChat(emoji.name),
      };
    }

    if (emoji.startsWith("custom:")) {
      return {
        type: "custom_emoji",
        custom_emoji_id: emoji.slice("custom:".length),
      };
    }

    const placeholderMatch = emoji.match(EMOJI_PLACEHOLDER_PATTERN);
    if (placeholderMatch) {
      return {
        type: "emoji",
        emoji: defaultEmojiResolver.toGChat(placeholderMatch[1]),
      };
    }

    if (EMOJI_NAME_PATTERN.test(emoji)) {
      return {
        type: "emoji",
        emoji: defaultEmojiResolver.toGChat(emoji.toLowerCase()),
      };
    }

    return {
      type: "emoji",
      emoji,
    };
  }

  protected reactionKey(reaction: TelegramReactionType): string {
    if (reaction.type === "emoji") {
      return reaction.emoji;
    }

    return `custom:${reaction.custom_emoji_id}`;
  }

  protected reactionToEmojiValue(reaction: TelegramReactionType): EmojiValue {
    if (reaction.type === "emoji") {
      return defaultEmojiResolver.fromGChat(reaction.emoji);
    }

    return getEmoji(`custom:${reaction.custom_emoji_id}`);
  }

  private refreshPendingAlbum(
    pending: Map<number, TelegramPollingEntry>,
    edit: TelegramMessage
  ): void {
    for (const [id, entry] of pending) {
      const { update } = entry;
      for (const field of [
        "message",
        "channel_post",
        "business_message",
      ] as const) {
        const item = update[field];
        if (
          item?.message_id === edit.message_id &&
          item.chat.id === edit.chat.id &&
          item.business_connection_id === edit.business_connection_id &&
          item.media_group_id === edit.media_group_id
        ) {
          pending.set(id, { ...entry, update: { ...update, [field]: edit } });
          return;
        }
      }
    }
  }

  private pollingGroup(update: TelegramUpdate): string | undefined {
    const message =
      update.message ?? update.channel_post ?? update.business_message;
    if (
      this.allowedUserIds &&
      (message?.from === undefined ||
        !this.allowedUserIds.has(String(message.from.id)))
    ) {
      return;
    }
    return message?.media_group_id
      ? JSON.stringify([
          message.chat.id,
          message.message_thread_id,
          message.business_connection_id,
          message.media_group_id,
        ])
      : undefined;
  }

  private async processPollingUpdates(
    updates: TelegramUpdate[],
    completed: Set<number>,
    pollingEdits = new Set<TelegramMessage>()
  ): Promise<TelegramPollingResult[]> {
    const groups = new Map<string, TelegramUpdate[]>();
    for (const update of updates) {
      const key = this.pollingGroup(update) ?? String(update.update_id);
      const group = groups.get(key) ?? [];
      group.push(update);
      groups.set(key, group);
    }
    const pending = [...groups.values()].map(async (group) => {
      const results = await Promise.allSettled(
        group.map(async (update) => {
          if (!completed.has(update.update_id)) {
            const tasks = await Promise.allSettled(
              this.processUpdate(
                update,
                { deduplicate: false },
                pollingEdits
              ) ?? []
            );
            for (const task of tasks) {
              if (task.status === "rejected") {
                throw task.reason;
              }
            }
          }
        })
      );
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : []
      );
      const failures = errors.filter((error) => !(error instanceof LockError));
      if (failures.length > 0) {
        return group.map((update) => ({ error: failures[0], update }));
      }
      // A LockError means the concurrency strategy discarded the message, so
      // the update counts as done. Updates for one chat that arrive in the same
      // batch are dispatched together, so under `drop` one is handled and the
      // rest are discarded here even if they were sent at different times.
      if (errors.length > 0) {
        this.logger.debug(
          "Telegram polling update dropped by the concurrency strategy",
          { error: String(errors[0]), updateId: group[0].update_id }
        );
      }
      return group.map((update) => {
        completed.add(update.update_id);
        return { update };
      });
    });
    return (await Promise.all(pending))
      .flat()
      .sort((left, right) => left.update.update_id - right.update.update_id);
  }

  private groupPollingEntries(
    entries: TelegramPollingEntry[]
  ): TelegramPollingEntry[][] {
    const groups = new Map<string, TelegramPollingEntry[]>();
    for (const entry of entries) {
      const key =
        this.pollingGroup(entry.update) ?? String(entry.update.update_id);
      const group = groups.get(key) ?? [];
      group.push(entry);
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  /**
   * Apply the attempts, age, and size caps to saved polling entries. A media
   * group is kept or discarded as a whole.
   */
  private prunePollingEntries(
    entries: TelegramPollingEntry[]
  ): TelegramPollingEntry[] {
    const now = Date.now();
    const discarded = new Set<TelegramPollingEntry>();
    const kept = this.groupPollingEntries(entries).filter((group) => {
      const attempts = Math.max(...group.map((entry) => entry.attempts ?? 0));
      const receivedAt = Math.min(...group.map((entry) => entry.receivedAt));
      let reason: string | undefined;
      if (attempts >= TELEGRAM_POLLING_MAX_ATTEMPTS) {
        reason = "max attempts reached";
      } else if (now - receivedAt > TELEGRAM_POLLING_MAX_ENTRY_AGE_MS) {
        reason = "max age exceeded";
      }
      if (!reason) {
        return true;
      }
      this.logger.warn("Discarding Telegram polling update", {
        attempts,
        reason,
        updateId: group[0].update.update_id,
      });
      for (const entry of group) {
        discarded.add(entry);
      }
      return false;
    });

    const total = entries.length - discarded.size;
    if (total > TELEGRAM_POLLING_MAX_PENDING) {
      let count = total;
      for (const group of kept.sort(comparePollingGroupAge)) {
        if (count <= TELEGRAM_POLLING_MAX_PENDING) {
          break;
        }
        count -= group.length;
        for (const entry of group) {
          discarded.add(entry);
        }
      }
      this.logger.warn("Discarding oldest Telegram polling updates", {
        discarded: total - count,
        limit: TELEGRAM_POLLING_MAX_PENDING,
      });
    }

    return discarded.size > 0
      ? entries.filter((entry) => !discarded.has(entry))
      : entries;
  }

  /**
   * Apply the caps to a checkpoint and save it when they discard anything.
   * Runs before every pass, not only on load: an entry can pass the age cap
   * while it waits out a retry backoff.
   */
  private async prunePollingCheckpoint(
    state: StateAdapter,
    key: string,
    saved: TelegramPollingCheckpoint
  ): Promise<TelegramPollingCheckpoint> {
    const pending = this.prunePollingEntries(saved.pending);
    if (pending.length === saved.pending.length) {
      return saved;
    }
    const trimmed = { ...saved, pending };
    if (pending.length > 0) {
      await state.set(key, trimmed);
    } else {
      await state.delete(key);
    }
    return trimmed;
  }

  /**
   * Pick the saved groups one drain pass dispatches: oldest first, up to the
   * batch size. A group being retried never shares a pass with another group
   * for its chat, so retries cannot contend for the same thread lock. Media
   * groups awaiting their first delivery may share a chat, as the updates of a
   * fresh batch do.
   */
  private selectPollingDrain(
    ready: TelegramPollingEntry[][]
  ): TelegramPollingEntry[][] {
    const chats = new Map<string, boolean>();
    const selected: TelegramPollingEntry[][] = [];
    for (const group of [...ready].sort(comparePollingGroupAge)) {
      if (selected.length >= TELEGRAM_POLLING_DRAIN_BATCH) {
        break;
      }
      const chat = pollingChatKey(group[0].update);
      const retried = group.some((entry) => entry.attempts !== undefined);
      if (chats.has(chat) && (retried || chats.get(chat))) {
        continue;
      }
      chats.set(chat, retried);
      selected.push(group);
    }
    return selected;
  }

  protected async pollingLoop(
    config: ResolvedTelegramLongPollingConfig
  ): Promise<void> {
    const state = this.chat?.getState();
    if (!state) {
      return;
    }
    let checkpoint: TelegramPollingCheckpoint | undefined;
    let consecutiveFailures = 0;
    let drained = false;
    const MAX_BACKOFF_MS = 30_000;
    const completed = new Set<number>();
    const retry = (entries: TelegramPollingEntry[], error: unknown) => {
      const attempts =
        Math.max(...entries.map((entry) => entry.attempts ?? 0)) + 1;
      const delay = Math.max(
        Math.min(
          Math.max(
            config.retryDelayMs,
            TELEGRAM_DEFAULT_POLLING_RETRY_DELAY_MS
          ) *
            2 ** Math.min(attempts - 1, 30),
          MAX_BACKOFF_MS
        ),
        error instanceof AdapterRateLimitError
          ? (error.retryAfter ?? 0) * 1000
          : 0
      );
      const retryAt = Date.now() + delay;
      if (attempts < TELEGRAM_POLLING_MAX_ATTEMPTS) {
        this.logger.warn("Telegram polling update processing failed", {
          error: String(error),
          updateId: entries[0].update.update_id,
          attempts,
          retryAt,
        });
      }
      return { attempts, retryAt };
    };

    while (this.pollingActive) {
      this.pollingAbortController = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        await this.ensureBotIdentity();
        const key = `${this.name}:polling:${this.webhookScope}`;
        checkpoint = await this.prunePollingCheckpoint(
          state,
          key,
          checkpoint ??
            (await state.get<TelegramPollingCheckpoint>(key)) ?? { pending: [] }
        );

        const eligible = this.groupPollingEntries(checkpoint.pending).filter(
          (entries) =>
            entries.every(
              (entry) => entry.update.update_id < (checkpoint?.offset ?? 0)
            )
        );
        const deadline = (entries: TelegramPollingEntry[]) =>
          Math.max(
            ...entries.map((entry) =>
              Math.max(
                entry.receivedAt +
                  (this.pollingGroup(entry.update)
                    ? TELEGRAM_INCOMING_MEDIA_GROUP_SETTLE_MS
                    : 0),
                entry.retryAt ?? 0
              )
            )
          );
        const ready = eligible.filter(
          (entries) => deadline(entries) <= Date.now()
        );
        if (ready.length > 0 && !drained) {
          const dispatched = this.selectPollingDrain(ready);
          const results = await this.processPollingUpdates(
            dispatched.flatMap((entries) =>
              entries.map((entry) => entry.update)
            ),
            completed
          );
          const failures = new Map(
            results.flatMap((result) =>
              "error" in result
                ? [[result.update.update_id, result.error] as const]
                : []
            )
          );
          const retries = new Map<
            number,
            { attempts: number; retryAt: number }
          >();
          for (const entries of dispatched) {
            const failed = entries.find((entry) =>
              failures.has(entry.update.update_id)
            );
            if (!failed) {
              continue;
            }
            const scheduled = retry(
              entries,
              failures.get(failed.update.update_id)
            );
            for (const entry of entries) {
              retries.set(entry.update.update_id, scheduled);
            }
          }
          const pending = this.prunePollingEntries(
            checkpoint.pending
              .filter((entry) => !completed.has(entry.update.update_id))
              .map((entry) => ({
                ...entry,
                ...retries.get(entry.update.update_id),
              }))
          );
          const next = { ...checkpoint, pending };
          if (pending.length > 0) {
            await state.set(key, next);
          } else {
            await state.delete(key);
          }
          checkpoint = next;
          for (const result of results) {
            completed.delete(result.update.update_id);
          }
          consecutiveFailures = 0;
          drained = true;
          continue;
        }

        const remaining =
          eligible.length > 0
            ? Math.max(0, Math.min(...eligible.map(deadline)) - Date.now())
            : undefined;
        let collecting = false;
        if (remaining !== undefined && remaining > 0) {
          timer = setTimeout(() => {
            collecting = true;
            this.pollingAbortController?.abort();
          }, remaining);
        }
        const timeout = remaining === 0 ? 0 : config.timeout;
        let updates: TelegramUpdate[];
        try {
          updates = await this.telegramFetch<TelegramUpdate[]>(
            "getUpdates",
            {
              allowed_updates: config.allowedUpdates,
              limit: config.limit,
              offset: checkpoint.offset,
              timeout,
            },
            {
              signal: this.pollingAbortController.signal,
              timeoutMs: timeout * 1000 + TELEGRAM_POLLING_DEADLINE_GRACE_MS,
            }
          );
        } catch (error) {
          if (collecting && this.pollingActive && this.isAbortError(error)) {
            updates = [];
          } else {
            throw error;
          }
        } finally {
          clearTimeout(timer);
        }
        drained = false;
        if (!this.pollingActive) {
          return;
        }

        const pollingEdits = new Set<TelegramMessage>();
        const results = await this.processPollingUpdates(
          updates.filter((update) => !this.pollingGroup(update)),
          completed,
          pollingEdits
        );
        const pending = new Map(
          checkpoint.pending.map((entry) => [entry.update.update_id, entry])
        );
        for (const result of results) {
          if ("error" in result) {
            const entry = { update: result.update, receivedAt: Date.now() };
            pending.set(result.update.update_id, {
              ...entry,
              ...retry([entry], result.error),
            });
          }
        }
        for (const update of updates) {
          if (
            this.pollingGroup(update) &&
            !completed.has(update.update_id) &&
            !pending.has(update.update_id)
          ) {
            pending.set(update.update_id, { update, receivedAt: Date.now() });
          }
        }
        // Apply accepted edits in Telegram order, not handler completion order.
        // A retry only replays the edit handler, never an older album revision.
        if (pollingEdits.size > 0) {
          for (const update of updates) {
            const edit =
              update.edited_message ??
              update.edited_channel_post ??
              update.edited_business_message;
            if (edit && pollingEdits.has(edit)) {
              this.refreshPendingAlbum(pending, edit);
            }
          }
        }
        let offset = checkpoint.offset;
        for (const update of updates) {
          offset = update.update_id + 1;
        }
        const next = {
          offset,
          pending: this.prunePollingEntries([...pending.values()]),
        };
        if (next.pending.length > 0 || checkpoint.pending.length > 0) {
          await state.set(key, next);
        }
        checkpoint = next;
        for (const id of completed) {
          if (id < (offset ?? 0)) {
            completed.delete(id);
          }
        }
        if (updates.length === 0 && remaining !== undefined) {
          await this.sleep(
            Math.min(remaining, TELEGRAM_INCOMING_MEDIA_GROUP_RETRY_MS),
            this.pollingAbortController.signal
          );
        }
        consecutiveFailures = 0;
      } catch (error) {
        if (this.isAbortError(error) && !this.pollingActive) {
          return;
        }

        consecutiveFailures++;
        const backoffMs = Math.min(
          config.retryDelayMs * 2 ** (consecutiveFailures - 1),
          MAX_BACKOFF_MS
        );

        this.logger.warn("Telegram polling request failed", {
          error: String(error),
          retryDelayMs: backoffMs,
          consecutiveFailures,
        });

        if (!this.pollingActive) {
          return;
        }

        await this.sleep(backoffMs, this.pollingAbortController?.signal);
      } finally {
        clearTimeout(timer);
        this.pollingAbortController = null;
      }
    }
  }

  protected resolvePollingConfig(
    override?: TelegramLongPollingConfig
  ): ResolvedTelegramLongPollingConfig {
    const baseConfig = this.longPolling ?? {};
    const merged = {
      ...baseConfig,
      ...override,
    };

    return {
      allowedUpdates: this.resolveAllowedUpdates(merged.allowedUpdates),
      deleteWebhook: merged.deleteWebhook ?? true,
      dropPendingUpdates: merged.dropPendingUpdates ?? false,
      limit: this.clampInteger(
        merged.limit,
        TELEGRAM_DEFAULT_POLLING_LIMIT,
        TELEGRAM_MIN_POLLING_LIMIT,
        TELEGRAM_MAX_POLLING_LIMIT
      ),
      retryDelayMs: this.clampInteger(
        merged.retryDelayMs,
        TELEGRAM_DEFAULT_POLLING_RETRY_DELAY_MS,
        0,
        Number.MAX_SAFE_INTEGER
      ),
      timeout: this.clampInteger(
        merged.timeout,
        TELEGRAM_DEFAULT_POLLING_TIMEOUT_SECONDS,
        TELEGRAM_MIN_POLLING_TIMEOUT_SECONDS,
        TELEGRAM_MAX_POLLING_TIMEOUT_SECONDS
      ),
    };
  }

  protected resolveAllowedUpdates(
    allowedUpdates?: string[]
  ): string[] | undefined {
    if (!this.businessMode) {
      return allowedUpdates && allowedUpdates.length > 0
        ? [...allowedUpdates]
        : undefined;
    }

    // Omitting `allowed_updates` makes Telegram reuse whatever list a previous
    // setWebhook/getUpdates call set, which may exclude the business types.
    // Business mode always sends an explicit list.
    const base =
      allowedUpdates && allowedUpdates.length > 0
        ? allowedUpdates
        : TELEGRAM_DEFAULT_ALLOWED_UPDATES;

    return [...new Set([...base, ...TELEGRAM_BUSINESS_ALLOWED_UPDATES])];
  }

  protected clampInteger(
    value: number | undefined,
    fallback: number,
    min: number,
    max: number
  ): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return fallback;
    }

    const parsed = Math.trunc(value);
    return Math.max(min, Math.min(max, parsed));
  }

  protected isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
  }

  protected isTimeoutError(error: unknown): boolean {
    return error instanceof Error && error.name === "TimeoutError";
  }

  protected toRequestError(
    error: unknown,
    method: string,
    message: string
  ): unknown {
    if (this.isAbortError(error)) {
      return error;
    }

    return new NetworkError(
      "telegram",
      this.isTimeoutError(error)
        ? `Telegram ${method} request timed out`
        : message,
      error instanceof Error ? error : undefined
    );
  }

  protected async sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (delayMs <= 0 || signal?.aborted) {
      return;
    }

    await new Promise<void>((resolve) => {
      const timeoutId = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);

      const onAbort = () => {
        clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };

      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  protected async telegramFetch<TResult>(
    method: string,
    payload?: Record<string, unknown> | FormData,
    request?: {
      signal?: AbortSignal;
      timeoutMs?: number;
    }
  ): Promise<TResult> {
    const botToken = this.staticBotToken ?? (await this.resolveBotToken());
    const url = `${this.apiBaseUrl}/bot${botToken}/${method}`;

    const callerSignal = request?.signal;
    let signal = callerSignal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onCallerAbort: (() => void) | undefined;
    if (request?.timeoutMs !== undefined) {
      const controller = new AbortController();
      signal = controller.signal;
      if (callerSignal?.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller.abort(callerSignal?.reason);
        callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
        timer = setTimeout(() => {
          controller.abort(
            new DOMException(
              `Telegram ${method} request timed out`,
              "TimeoutError"
            )
          );
        }, request.timeoutMs);
      }
    }

    let response: Response;
    let data: TelegramApiResponse<TResult>;
    try {
      try {
        response = await fetch(url, {
          method: "POST",
          headers:
            payload instanceof FormData
              ? undefined
              : {
                  "Content-Type": "application/json",
                },
          body:
            payload instanceof FormData
              ? payload
              : JSON.stringify(payload ?? {}),
          signal,
        });
      } catch (error) {
        throw this.toRequestError(
          error,
          method,
          `Network error calling Telegram ${method}`
        );
      }

      try {
        data = (await response.json()) as TelegramApiResponse<TResult>;
      } catch (error) {
        throw this.toRequestError(
          error,
          method,
          `Failed to parse Telegram API response for ${method}`
        );
      }
    } finally {
      clearTimeout(timer);
      if (onCallerAbort) {
        callerSignal?.removeEventListener("abort", onCallerAbort);
      }
    }

    if (!(response.ok && data.ok)) {
      this.throwTelegramApiError(method, response.status, data);
    }

    if (typeof data.result === "undefined") {
      throw new NetworkError(
        "telegram",
        `Telegram API ${method} returned no result`
      );
    }

    return data.result;
  }

  protected throwTelegramApiError(
    method: string,
    status: number,
    data: TelegramApiResponse<unknown>
  ): never {
    const errorCode = data.error_code ?? status;
    const description = data.description ?? `Telegram API ${method} failed`;

    if (errorCode === 429) {
      throw new AdapterRateLimitError("telegram", data.parameters?.retry_after);
    }

    if (errorCode === 401) {
      throw new AuthenticationError("telegram", description);
    }

    if (errorCode === 403) {
      throw new PermissionError("telegram", method);
    }

    if (errorCode === 404) {
      throw new ResourceNotFoundError("telegram", method);
    }

    if (errorCode >= 400 && errorCode < 500) {
      throw new ValidationError("telegram", description);
    }

    throw new NetworkError(
      "telegram",
      `${description} (status ${status}, error ${errorCode})`
    );
  }

  protected async withTelegramMarkdownFallback<TResult>(
    parseMode: TelegramParseMode,
    operation: (parseMode: TelegramParseMode, text: string) => Promise<TResult>,
    context: {
      initialText: string;
      fallbackText: string;
      method: string;
      messageId?: string;
      threadId?: string;
    }
  ): Promise<TResult> {
    try {
      return await operation(parseMode, context.initialText);
    } catch (error) {
      if (
        parseMode !== "MarkdownV2" ||
        !this.isTelegramMarkdownParseError(error)
      ) {
        throw error;
      }

      this.logger.warn(
        "Telegram markdown parse failed; retrying without parse mode",
        {
          error: String(error),
          ...context,
        }
      );

      return operation(
        "plain",
        this.resolveTelegramFallbackText(
          context.initialText,
          context.fallbackText
        )
      );
    }
  }

  protected isTelegramMarkdownParseError(error: unknown): boolean {
    return (
      error instanceof ValidationError &&
      error.adapter === "telegram" &&
      TELEGRAM_MARKDOWN_PARSE_ERROR_PATTERN.test(error.message)
    );
  }

  protected async withTelegramRichFallback<TResult>(
    operation: () => Promise<TResult>,
    fallback: () => Promise<TResult>,
    context: {
      method: string;
      messageId?: string;
      threadId?: string;
    }
  ): Promise<TResult> {
    try {
      return await operation();
    } catch (error) {
      if (!this.canFallbackFromRichMessage(error, context.method)) {
        throw error;
      }

      this.rememberRichMessageFailure(error, context.method);
      this.logger.warn(
        "Telegram rich message failed; retrying with a regular message",
        {
          error: String(error),
          ...context,
        }
      );
      return fallback();
    }
  }
}

export function createTelegramAdapter(
  config?: TelegramAdapterConfig
): TelegramAdapter {
  return new TelegramAdapter(config ?? {});
}

export { escapeMarkdownV2, TelegramFormatConverter } from "./markdown";
export type {
  TelegramAdapterConfig,
  TelegramAdapterMode,
  TelegramAnimation,
  TelegramAudio,
  TelegramBusinessBotRights,
  TelegramBusinessConnection,
  TelegramCallbackQuery,
  TelegramChat,
  TelegramLocation,
  TelegramLongMessageMode,
  TelegramLongPollingConfig,
  TelegramMessage,
  TelegramMessageReactionUpdated,
  TelegramRawMessage,
  TelegramReactionType,
  TelegramRichBlock,
  TelegramRichCaption,
  TelegramRichCell,
  TelegramRichItem,
  TelegramRichMessage,
  TelegramRichText,
  TelegramThreadId,
  TelegramUpdate,
  TelegramUser,
  TelegramVideo,
  TelegramVideoQuality,
  TelegramVoice,
  TelegramWebhookInfo,
} from "./types";
