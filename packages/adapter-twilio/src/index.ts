import {
  extractCard,
  extractFiles,
  extractPostableAttachments,
  ValidationError,
} from "@chat-adapter/shared";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChatInstance,
  FetchOptions,
  FetchResult,
  FormattedContent,
  Logger,
  RawMessage,
  ThreadInfo,
  TypingOptions,
  UserInfo,
  WebhookOptions,
} from "chat";
import {
  ConsoleLogger,
  Message,
  NotImplementedError,
  ThreadHistoryCache,
} from "chat";
import {
  deleteTwilioMessage,
  fetchTwilioMedia,
  fetchTwilioMessage,
  listTwilioMessageMedia,
  listTwilioMessages,
  sendTwilioMessage,
  sendTwilioTypingIndicator,
  type TwilioApiOptions,
  type TwilioMessageResource,
  twilioMediaResourceUrl,
} from "./api";
import { getOrCreateTwilioContent } from "./api/content";
import {
  cardToTwilioRcs,
  cardToTwilioText,
  decodeTwilioCallbackData,
  TWILIO_EMPTY_CARD_FALLBACK,
} from "./cards";
import {
  isRcsAddress,
  isRcsCapableSender,
  isWhatsAppAddress,
  normalizeRcsSenderId,
  resolveInboundThreadSender,
} from "./channel";
import {
  TWILIO_MESSAGE_LIMIT,
  truncateTwilioText,
  twilioTextOrPlaceholder,
} from "./format";
import { TwilioFormatConverter } from "./markdown";
import {
  decodeTwilioThreadId,
  encodeTwilioThreadId,
  twilioChannelId,
} from "./thread";
import type {
  TwilioAdapterConfig,
  TwilioRawMessage,
  TwilioTemplateMessage,
  TwilioThreadId,
} from "./types";
import { attachmentType, senderFields, twimlResponse } from "./utils";
import {
  readTwilioWebhook,
  type TwilioMediaPayload,
  TwilioWebhookParseError,
  type TwilioWebhookPayload,
  TwilioWebhookVerificationError,
} from "./webhook";

export class TwilioAdapter
  implements Adapter<TwilioThreadId, TwilioRawMessage>
{
  readonly name = "twilio";
  readonly lockScope = "thread" as const;
  readonly persistThreadHistory = true;
  readonly userName: string;

  protected chat: ChatInstance | null = null;
  protected readonly accountSid?: TwilioAdapterConfig["accountSid"];
  protected readonly apiUrl?: string;
  protected readonly authToken?: TwilioAdapterConfig["authToken"];
  protected readonly contentApiUrl?: string;
  protected readonly fetch?: TwilioAdapterConfig["fetch"];
  protected readonly formatConverter = new TwilioFormatConverter();
  protected readonly logger: Logger;
  protected readonly messagingApiUrl?: string;
  protected readonly messagingServiceSid?: string;
  protected readonly phoneNumber?: string;
  protected readonly rcsSenderId?: string;
  protected readonly statusCallbackUrl?: string;
  protected readonly webhookUrl?: TwilioAdapterConfig["webhookUrl"];
  protected readonly webhookVerifier?: TwilioAdapterConfig["webhookVerifier"];

  constructor(config: TwilioAdapterConfig = {}) {
    this.accountSid = config.accountSid;
    this.apiUrl = config.apiUrl;
    this.authToken = config.authToken;
    this.contentApiUrl = config.contentApiUrl;
    this.fetch = config.fetch;
    this.logger = config.logger ?? new ConsoleLogger("info").child("twilio");
    this.messagingApiUrl = config.messagingApiUrl;
    this.messagingServiceSid =
      config.messagingServiceSid ?? process.env.TWILIO_MESSAGING_SERVICE_SID;
    this.phoneNumber = config.phoneNumber ?? process.env.TWILIO_PHONE_NUMBER;
    this.rcsSenderId = config.rcsSenderId ?? process.env.TWILIO_RCS_SENDER_ID;
    this.statusCallbackUrl = config.statusCallbackUrl;
    this.userName = config.userName ?? "bot";
    this.webhookUrl = config.webhookUrl;
    this.webhookVerifier = config.webhookVerifier;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.logger.info("Twilio adapter initialized", {
      messagingServiceSid: this.messagingServiceSid,
      phoneNumber: this.phoneNumber,
    });
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    let payload: TwilioWebhookPayload;
    try {
      payload = await readTwilioWebhook(request, {
        authToken: this.authToken,
        webhookUrl: this.webhookUrl,
        webhookVerifier: this.webhookVerifier,
      });
    } catch (error) {
      if (error instanceof TwilioWebhookVerificationError) {
        return new Response("Invalid signature", { status: 401 });
      }
      if (error instanceof TwilioWebhookParseError) {
        return new Response("Invalid webhook", { status: 400 });
      }
      throw error;
    }

    if (!this.chat) {
      return twimlResponse();
    }

    if (payload.kind === "action") {
      this.handleButtonAction(payload, options);
      return twimlResponse();
    }

    if (payload.kind === "text") {
      const threadId = this.encodeThreadId({
        recipient: payload.from,
        sender: this.inboundThreadSender(payload),
      });
      const message = this.parseTwilioTextPayload(payload, threadId);
      this.chat.processMessage(this, threadId, message, options);
      return twimlResponse();
    }

    if (payload.kind === "status") {
      this.logger.debug("Twilio status callback", {
        channelPrefix: payload.channelPrefix,
        eventType: payload.eventType,
        messageSid: payload.messageSid,
        messageStatus: payload.messageStatus,
      });
      return twimlResponse();
    }

    this.logger.debug("Twilio webhook ignored - unsupported payload", {
      messageSid:
        payload.raw.get("MessageSid") ??
        payload.raw.get("SmsMessageSid") ??
        undefined,
    });
    return twimlResponse();
  }

  protected handleButtonAction(
    payload: TwilioWebhookPayload & { kind: "action" },
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      return;
    }

    const threadId = this.encodeThreadId({
      recipient: payload.from,
      sender: this.inboundThreadSender(payload),
    });

    const { actionId, value } = decodeTwilioCallbackData(payload.buttonPayload);

    this.chat.processAction(
      {
        adapter: this,
        actionId,
        value: value ?? payload.buttonText,
        messageId: payload.messageSid ?? `action:${Date.now()}`,
        threadId,
        user: {
          userId: payload.from,
          userName: payload.from,
          fullName: payload.from,
          isBot: false,
          isMe: false,
        },
        raw: payload,
      },
      options
    );
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<TwilioRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const card = extractCard(message);

    if (card && isRcsCapableSender(thread.sender)) {
      const rcsResult = cardToTwilioRcs(card);
      if (rcsResult.type === "content") {
        // Only template resolution falls back to plain text. Once the send
        // itself starts, errors propagate: a failed response does not prove
        // the message was not delivered, and falling back here could send
        // the recipient a duplicate.
        let contentSid: string | undefined;
        try {
          const content = await getOrCreateTwilioContent({
            ...this.apiOptions(),
            contentApiUrl: this.contentApiUrl,
            contentBody: rcsResult.contentBody,
          });
          contentSid = content.sid;
        } catch (error) {
          this.logger.warn(
            "RCS content template resolution failed, falling back to text",
            { error: String(error) }
          );
        }
        if (contentSid) {
          return this.sendContent(thread, contentSid);
        }
      }
    }

    const body = this.renderPostableText(message);
    const mediaUrl = this.mediaUrls(message);
    if (!body && mediaUrl.length === 0) {
      throw new ValidationError("twilio", "Message text cannot be empty");
    }

    const raw = await sendTwilioMessage({
      ...this.apiOptions(),
      body:
        body || mediaUrl.length === 0
          ? twilioTextOrPlaceholder(body)
          : undefined,
      mediaUrl,
      statusCallbackUrl: this.statusCallbackUrl,
      to: thread.recipient,
      ...senderFields(thread.sender),
    });

    return {
      id: raw.sid,
      raw,
      threadId: this.threadIdForResource(raw, thread),
    };
  }

  /**
   * Send a pre-created Twilio Content API template by its ContentSid.
   *
   * Use this for approved WhatsApp templates, which are the only message
   * WhatsApp accepts outside the 24-hour customer service window, or for
   * RCS templates you manage yourself. The send is routed like
   * `postMessage`: `MG…` senders use `MessagingServiceSid`, everything else
   * uses `From`, so WhatsApp threads need a `whatsapp:` sender or a
   * Messaging Service with a WhatsApp sender.
   *
   * `contentVariables` takes an object keyed by placeholder, or a
   * pre-serialized JSON object string. Quick-reply taps on templates sent
   * this way are not decoded as Chat SDK actions: taps that carry a message
   * body arrive as regular messages, and taps without one reach `onAction`
   * with the raw ButtonPayload as `actionId`.
   *
   * @example
   * ```typescript
   * const threadId = adapter.encodeThreadId({
   *   sender: "whatsapp:+15550000001",
   *   recipient: "whatsapp:+15551234567",
   * });
   * await adapter.sendTemplate(threadId, {
   *   contentSid: "HXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
   *   contentVariables: { "1": "Tomorrow at 2pm" },
   * });
   * ```
   *
   * @see https://www.twilio.com/docs/content
   */
  async sendTemplate(
    threadId: string,
    template: TwilioTemplateMessage
  ): Promise<RawMessage<TwilioRawMessage>> {
    const contentSid = template.contentSid?.trim();
    if (!contentSid) {
      throw new ValidationError("twilio", "contentSid is required");
    }
    if (!contentSid.startsWith("HX")) {
      throw new ValidationError(
        "twilio",
        `Invalid contentSid: ${contentSid} (Content SIDs start with HX)`
      );
    }
    validateContentVariables(template.contentVariables);
    return this.sendContent(
      this.decodeThreadId(threadId),
      contentSid,
      template.contentVariables
    );
  }

  private async sendContent(
    thread: TwilioThreadId,
    contentSid: string,
    contentVariables?: TwilioTemplateMessage["contentVariables"]
  ): Promise<RawMessage<TwilioRawMessage>> {
    const raw = await sendTwilioMessage({
      ...this.apiOptions(),
      contentSid,
      contentVariables,
      statusCallbackUrl: this.statusCallbackUrl,
      to: thread.recipient,
      ...senderFields(thread.sender),
    });
    return {
      id: raw.sid,
      raw,
      threadId: this.threadIdForResource(raw, thread),
    };
  }

  async editMessage(): Promise<RawMessage<TwilioRawMessage>> {
    throw new NotImplementedError(
      "Twilio does not support editing sent messages",
      "editMessage"
    );
  }

  async deleteMessage(_threadId: string, messageId: string): Promise<void> {
    await deleteTwilioMessage({
      ...this.apiOptions(),
      messageSid: messageId,
    });
  }

  async addReaction(): Promise<void> {
    throw new NotImplementedError(
      "Twilio does not support message reactions",
      "addReaction"
    );
  }

  async removeReaction(): Promise<void> {
    throw new NotImplementedError(
      "Twilio does not support message reactions",
      "removeReaction"
    );
  }

  async startTyping(
    threadId: string,
    status?: string,
    options?: TypingOptions
  ): Promise<void> {
    if (status) {
      this.logger.debug("Twilio typing indicator ignores custom status text", {
        status,
        threadId,
      });
    }
    const thread = this.decodeThreadId(threadId);
    if (
      isWhatsAppAddress(thread.sender) ||
      isWhatsAppAddress(thread.recipient)
    ) {
      const messageId =
        inboundSid(options) ?? (await this.latestInboundMessageId(threadId));
      if (!messageId) {
        this.logger.warn(
          "Twilio typing indicator skipped - no inbound WhatsApp message",
          { threadId }
        );
        return;
      }
      await this.sendTypingIndicator(threadId, {
        channel: "WHATSAPP",
        messageId,
      });
      return;
    }
    const from = await this.rcsTypingSender(thread, threadId, options);
    const to = thread.recipient.startsWith("+")
      ? `rcs:${thread.recipient}`
      : thread.recipient;
    if (!(from && isRcsAddress(to))) {
      this.logger.debug("Twilio typing indicator skipped - not an RCS thread", {
        threadId,
      });
      return;
    }
    await this.sendTypingIndicator(threadId, { channel: "RCS", from, to });
  }

  parseMessage(raw: TwilioRawMessage): Message<TwilioRawMessage> {
    if (isTwilioWebhookPayload(raw)) {
      if (raw.kind === "action") {
        throw new ValidationError(
          "twilio",
          "Cannot parse action webhook as message"
        );
      }
      if (raw.kind !== "text") {
        throw new ValidationError("twilio", "Cannot parse unsupported webhook");
      }
      return this.parseTwilioTextPayload(
        raw,
        this.encodeThreadId({
          recipient: raw.from,
          sender: this.inboundThreadSender(raw),
        })
      );
    }
    return this.parseTwilioResource(raw, undefined);
  }

  async fetchMessage(
    threadId: string,
    messageId: string
  ): Promise<Message<TwilioRawMessage> | null> {
    const thread = this.decodeThreadId(threadId);
    try {
      const raw = await fetchTwilioMessage({
        ...this.apiOptions(),
        messageSid: messageId,
      });
      return this.parseTwilioResource(
        raw,
        thread,
        await this.resourceAttachments(raw)
      );
    } catch {
      return null;
    }
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<TwilioRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const limit = options.limit ?? 50;
    const [outbound, inbound] = await Promise.all([
      listTwilioMessages({
        ...this.apiOptions(),
        from: thread.sender,
        limit,
        to: thread.recipient,
      }),
      listTwilioMessages({
        ...this.apiOptions(),
        from: thread.recipient,
        limit,
        to: thread.sender,
      }),
    ]);
    const recent = [...outbound, ...inbound]
      .map((raw) => ({
        raw,
        sentAt: dateFromTwilio(raw.date_sent ?? raw.date_created).getTime(),
      }))
      .sort((left, right) => left.sentAt - right.sentAt)
      .slice(-limit)
      .map(({ raw }) => raw);
    const attachments = await this.resourceAttachmentsBySid(recent);
    const messages = recent.map((raw) =>
      this.parseTwilioResource(raw, thread, attachments.get(raw.sid))
    );
    return { messages };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const thread = this.decodeThreadId(threadId);
    return {
      channelId: this.channelIdFromThreadId(threadId),
      channelName: thread.sender,
      id: threadId,
      isDM: true,
      metadata: { ...thread },
    };
  }

  async getUser(userId: string): Promise<UserInfo | null> {
    return {
      fullName: userId,
      isBot: false,
      userId,
      userName: userId,
    };
  }

  async openDM(userId: string): Promise<string> {
    return this.encodeThreadId({
      recipient: userId,
      sender: this.defaultSender(),
    });
  }

  isDM(threadId: string): boolean {
    return threadId.startsWith("twilio:");
  }

  /**
   * Claims E.164 phone numbers (`+15551234567`), plain or with Twilio's
   * `whatsapp:` or `rcs:` prefix, so `chat.openDM()` and `chat.getUser()`
   * route them here.
   */
  ownsUserId(userId: string): boolean {
    return E164_USER_ID_PATTERN.test(userId);
  }

  channelIdFromThreadId(threadId: string): string {
    return twilioChannelId(threadId);
  }

  encodeThreadId(platformData: TwilioThreadId): string {
    return encodeTwilioThreadId(platformData);
  }

  decodeThreadId(threadId: string): TwilioThreadId {
    return decodeTwilioThreadId(threadId);
  }

  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const url = attachment.fetchMetadata?.twilioMediaUrl ?? attachment.url;
    // Only Twilio media URLs get an authenticated fetcher. Location shares
    // (geo: URLs) and other non-HTTP attachments pass through untouched so
    // their coordinates in fetchMetadata survive rehydration.
    if (!(url && HTTP_URL_PATTERN.test(url))) {
      return attachment;
    }
    return this.twilioAttachment({
      contentType: attachment.mimeType,
      url,
    });
  }

  protected parseTwilioTextPayload(
    raw: TwilioWebhookPayload & { kind: "text" },
    threadId: string
  ): Message<TwilioRawMessage> {
    const attachments = raw.media.map((media) => this.twilioAttachment(media));

    if (raw.latitude && raw.longitude) {
      const locationMeta: Record<string, string> = {
        latitude: raw.latitude,
        longitude: raw.longitude,
      };
      if (raw.address) {
        locationMeta.address = raw.address;
      }
      if (raw.label) {
        locationMeta.label = raw.label;
      }
      attachments.push({
        fetchMetadata: locationMeta,
        type: "file",
        url: `geo:${raw.latitude},${raw.longitude}`,
      });
    }

    return new Message({
      attachments,
      author: this.author(raw.from, false),
      formatted: this.formatConverter.parseIncoming(raw.body).formatted,
      id: raw.messageSid ?? `twilio:${Date.now()}`,
      metadata: {
        dateSent: new Date(),
        edited: false,
      },
      raw,
      text: raw.body,
      threadId,
    });
  }

  // A message resource only reports a media count, so the media itself needs
  // one more request. A failed lookup returns no attachments so the message
  // text is still usable.
  protected async resourceAttachments(
    raw: TwilioMessageResource
  ): Promise<Attachment[]> {
    if (!hasResourceMedia(raw)) {
      return [];
    }
    try {
      const media = await listTwilioMessageMedia({
        ...this.apiOptions(),
        messageSid: raw.sid,
      });
      const attachments: Attachment[] = [];
      for (const item of media) {
        const url = twilioMediaResourceUrl(item, { apiUrl: this.apiUrl });
        if (url) {
          attachments.push(
            this.twilioAttachment({
              contentType: item.content_type ?? undefined,
              url,
            })
          );
        }
      }
      return attachments;
    } catch (error) {
      this.logger.warn("Twilio media lookup failed", {
        error: String(error),
        messageSid: raw.sid,
      });
      return [];
    }
  }

  // History can hold many media messages, so the lookups run a few at a time
  // instead of all at once.
  protected async resourceAttachmentsBySid(
    resources: TwilioMessageResource[]
  ): Promise<Map<string, Attachment[]>> {
    const withMedia = resources.filter(hasResourceMedia);
    const attachments = new Map<string, Attachment[]>();
    for (
      let start = 0;
      start < withMedia.length;
      start += MEDIA_LOOKUP_BATCH_SIZE
    ) {
      const batch = withMedia.slice(start, start + MEDIA_LOOKUP_BATCH_SIZE);
      const results = await Promise.all(
        batch.map((raw) => this.resourceAttachments(raw))
      );
      for (const [index, raw] of batch.entries()) {
        attachments.set(raw.sid, results[index] ?? []);
      }
    }
    return attachments;
  }

  protected parseTwilioResource(
    raw: TwilioMessageResource,
    fallbackThread: TwilioThreadId | undefined,
    attachments: Attachment[] = []
  ): Message<TwilioRawMessage> {
    const isMe = raw.direction?.startsWith("outbound") ?? false;
    const from =
      raw.from ??
      raw.messaging_service_sid ??
      (isMe ? fallbackThread?.sender : fallbackThread?.recipient);
    const to =
      raw.to ?? (isMe ? fallbackThread?.recipient : fallbackThread?.sender);
    if (!(from && to)) {
      throw new ValidationError("twilio", "Twilio message is missing routing");
    }
    const text = raw.body ?? "";
    const thread = isMe
      ? {
          recipient: fallbackThread?.recipient ?? to,
          sender: fallbackThread?.sender ?? from,
        }
      : { recipient: from, sender: to };
    return new Message({
      attachments,
      author: this.author(isMe ? thread.sender : from, isMe),
      formatted: this.formatConverter.parseIncoming(text).formatted,
      id: raw.sid,
      metadata: {
        dateSent: dateFromTwilio(raw.date_sent ?? raw.date_created),
        edited: false,
      },
      raw,
      text,
      threadId: this.encodeThreadId(thread),
    });
  }

  protected renderPostableText(message: AdapterPostableMessage): string {
    const card = extractCard(message);
    // An actions-only card has no text content of its own; posting it must
    // still produce a non-empty SMS body rather than a validation error.
    const text = card
      ? cardToTwilioText(card) || TWILIO_EMPTY_CARD_FALLBACK
      : this.formatConverter.renderPostable(message);
    return truncateTwilioText(text, { limit: TWILIO_MESSAGE_LIMIT }).text;
  }

  protected mediaUrls(message: AdapterPostableMessage): string[] {
    const files = extractFiles(message);
    if (files.length > 0) {
      throw new ValidationError(
        "twilio",
        "Twilio adapter supports media attachments by public URL only"
      );
    }
    const attachments = extractPostableAttachments(message);
    const mediaUrl: string[] = [];
    for (const attachment of attachments) {
      if (typeof attachment.url !== "string" || attachment.url.length === 0) {
        throw new ValidationError(
          "twilio",
          "Twilio adapter supports media attachments by public URL only"
        );
      }
      mediaUrl.push(attachment.url);
    }
    return mediaUrl;
  }

  protected twilioAttachment(media: TwilioMediaPayload): Attachment {
    const attachment: Attachment = {
      fetchData: async () =>
        Buffer.from(
          await fetchTwilioMedia({
            ...this.apiOptions(),
            url: media.url,
          })
        ),
      fetchMetadata: { twilioMediaUrl: media.url },
      mimeType: media.contentType,
      type: attachmentType(media.contentType),
      url: media.url,
    };
    return attachment;
  }

  protected apiOptions(): TwilioApiOptions {
    return {
      apiUrl: this.apiUrl,
      credentials: {
        accountSid: this.accountSid,
        authToken: this.authToken,
      },
      fetch: this.fetch,
    };
  }

  protected async rcsTypingSender(
    thread: TwilioThreadId,
    threadId: string,
    options?: TypingOptions
  ): Promise<string | null> {
    if (isRcsAddress(thread.sender)) {
      return thread.sender;
    }
    if (!(this.rcsSenderId && thread.sender.startsWith("MG"))) {
      return null;
    }
    // resolveInboundThreadSender only rekeys inbound RCS to an MG sender, so
    // inbound history on an MG thread means RCS. Without it the thread may
    // be an SMS conversation opened with openDM().
    const inboundId =
      inboundSid(options) ?? (await this.latestInboundMessageId(threadId));
    return inboundId ? normalizeRcsSenderId(this.rcsSenderId) : null;
  }

  protected async sendTypingIndicator(
    threadId: string,
    indicator:
      | { channel: "WHATSAPP"; messageId: string }
      | { channel: "RCS"; from: string; to: string }
  ): Promise<void> {
    try {
      await sendTwilioTypingIndicator({
        ...this.apiOptions(),
        ...indicator,
        messagingApiUrl: this.messagingApiUrl,
      });
    } catch (error) {
      this.logger.warn("Twilio typing indicator failed", {
        channel: indicator.channel,
        error,
        threadId,
      });
    }
  }

  protected async latestInboundMessageId(
    threadId: string
  ): Promise<string | null> {
    if (!this.chat) {
      return null;
    }
    const history = await new ThreadHistoryCache(
      this.chat.getState()
    ).getMessages(threadId);
    for (let index = history.length - 1; index >= 0; index--) {
      const message = history[index];
      if (message && !message.author.isMe) {
        return message.id;
      }
    }
    return null;
  }

  protected defaultSender(): string {
    // phoneNumber-first matches the adapter's pre-RCS behavior so openDM()
    // keeps producing the same thread ids for existing deployments that
    // configure both a phone number and a messaging service.
    const sender =
      this.phoneNumber ??
      this.messagingServiceSid ??
      (this.rcsSenderId ? normalizeRcsSenderId(this.rcsSenderId) : undefined);
    if (!sender) {
      throw new ValidationError(
        "twilio",
        "phoneNumber, messagingServiceSid, or rcsSenderId is required"
      );
    }
    return sender;
  }

  protected inboundThreadSender(payload: {
    channelMetadata?: import("./channel").TwilioChannelMetadata;
    messagingServiceSid?: string;
    to: string;
  }): string {
    return resolveInboundThreadSender({
      channelMetadata: payload.channelMetadata,
      messagingServiceSid: payload.messagingServiceSid,
      messagingServiceSidConfig: this.messagingServiceSid,
      rcsSenderIdConfig: this.rcsSenderId,
      to: payload.to,
    });
  }

  protected author(userId: string, isMe: boolean): Message["author"] {
    return {
      fullName: userId,
      isBot: isMe,
      isMe,
      userId,
      userName: userId,
    };
  }

  protected threadIdForResource(
    raw: TwilioMessageResource,
    fallback: TwilioThreadId
  ): string {
    return this.parseTwilioResource(raw, fallback).threadId;
  }
}

export function createTwilioAdapter(
  config: TwilioAdapterConfig = {}
): TwilioAdapter {
  return new TwilioAdapter(config);
}

const HTTP_URL_PATTERN = /^https?:\/\//;
const E164_USER_ID_PATTERN = /^(?:(?:whatsapp|rcs):)?\+[1-9]\d{1,14}$/;
const MEDIA_LOOKUP_BATCH_SIZE = 5;

// Button webhooks without a MessageSid get a synthetic `action:` id, which
// Twilio would reject as a typing target.
function inboundSid(options: TypingOptions | undefined): string | undefined {
  const id = options?.messageId;
  return id && !id.startsWith("action:") ? id : undefined;
}

function isTwilioWebhookPayload(
  raw: TwilioRawMessage
): raw is TwilioWebhookPayload {
  return "kind" in raw;
}

function hasResourceMedia(raw: TwilioMessageResource): boolean {
  return Number(raw.num_media ?? 0) > 0;
}

function dateFromTwilio(value: string | null | undefined): Date {
  const parsed = value ? new Date(value) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function validateContentVariables(
  contentVariables: TwilioTemplateMessage["contentVariables"]
): void {
  if (typeof contentVariables !== "string") {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentVariables);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError(
      "twilio",
      "contentVariables must be an object or a JSON object string"
    );
  }
}

export type { TwilioContentBody, TwilioRcsContentResult } from "./cards";
export {
  cardToTwilioRcs,
  cardToTwilioText,
  decodeTwilioCallbackData,
  encodeTwilioCallbackData,
} from "./cards";
export type { TwilioChannel, TwilioChannelMetadata } from "./channel";
export {
  inferTwilioChannel,
  isRcsAddress,
  isRcsCapableSender,
  isWhatsAppAddress,
  normalizeRcsSenderId,
  resolveInboundThreadSender,
} from "./channel";
export { TwilioFormatConverter } from "./markdown";
export type {
  TwilioAdapterConfig,
  TwilioRawMessage,
  TwilioTemplateMessage,
  TwilioThreadId,
} from "./types";
