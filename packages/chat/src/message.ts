/**
 * Message class with serialization support for workflow engines.
 */

import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from "@workflow/serde";
import type { Root } from "mdast";
import { stringifyMarkdown } from "./markdown";
import type {
  Adapter,
  Attachment,
  Author,
  FormattedContent,
  LinkPreview,
  MessageMetadata,
  MessageSubject,
} from "./types";

export function sentMessageMetadata(
  previous?: MessageMetadata
): MessageMetadata {
  return previous
    ? { dateSent: previous.dateSent, edited: true, editedAt: new Date() }
    : { dateSent: new Date(), edited: false };
}

const adapterMap = new WeakMap<Message, Adapter>();

export function setMessageAdapter(message: Message, adapter: Adapter): void {
  adapterMap.set(message, adapter);
  if (message.replyTo) {
    setMessageAdapter(message.replyTo, adapter);
  }
}

/**
 * Input data for creating a Message instance.
 * Use this interface when constructing Message objects.
 */
export interface MessageData<TRawMessage = unknown> {
  /** Attachments */
  attachments: Attachment[];
  /** Message author */
  author: Author;
  /** Structured formatting as an AST (mdast Root) */
  formatted: FormattedContent;
  /** Unique message ID */
  id: string;
  /** Whether the bot is @-mentioned in this message */
  isMention?: boolean;
  /** Links found in the message */
  links?: LinkPreview[];
  /** Message metadata */
  metadata: MessageMetadata;
  /** Platform-specific raw payload (escape hatch) */
  raw: TRawMessage;
  /** Message this message replies to */
  replyTo?: Message<TRawMessage>;
  /** Plain text content (all formatting stripped) */
  text: string;
  /** Thread this message belongs to */
  threadId: string;
}

/**
 * Serialized message data for passing to external systems (e.g., workflow engines).
 * Dates are converted to ISO strings, and non-serializable fields are omitted.
 */
export interface SerializedMessage {
  _type: "chat:Message";
  attachments: Array<{
    type: "image" | "file" | "video" | "audio";
    url?: string;
    name?: string;
    mimeType?: string;
    size?: number;
    width?: number;
    height?: number;
    fetchMetadata?: Record<string, string>;
  }>;
  author: {
    userId: string;
    userName: string;
    fullName: string;
    email?: string;
    isBot: boolean | "unknown";
    isMe: boolean;
    isSystem?: boolean;
  };
  formatted: Root;
  id: string;
  isMention?: boolean;
  links?: Array<{
    url: string;
    title?: string;
    description?: string;
    imageUrl?: string;
    siteName?: string;
  }>;
  metadata: {
    dateSent: string; // ISO string
    edited: boolean;
    editedAt?: string; // ISO string
  };
  raw: unknown;
  replyTo?: SerializedMessage;
  text: string;
  threadId: string;
}

/**
 * A chat message with serialization support for workflow engines.
 *
 * @example
 * ```typescript
 * // Create a message
 * const message = new Message({
 *   id: "msg-1",
 *   threadId: "slack:C123:1234.5678",
 *   text: "Hello world",
 *   formatted: parseMarkdown("Hello world"),
 *   raw: {},
 *   author: { userId: "U123", userName: "user", fullName: "User", isBot: false, isMe: false },
 *   metadata: { dateSent: new Date(), edited: false },
 *   attachments: [],
 * });
 *
 * // Serialize for workflow
 * const serialized = message.toJSON();
 * ```
 */
export class Message<TRawMessage = unknown> {
  /** Unique message ID */
  readonly id: string;
  /** Thread this message belongs to */
  readonly threadId: string;

  /** Plain text content (all formatting stripped) */
  text: string;
  /**
   * Structured formatting as an AST (mdast Root).
   * This is the canonical representation - use this for processing.
   * Use `message.toMarkdown()` to render it as Markdown.
   */
  formatted: FormattedContent;
  /** Platform-specific raw payload (escape hatch) */
  raw: TRawMessage;

  /** Message author */
  author: Author;
  /** Message metadata */
  metadata: MessageMetadata;
  /** Attachments */
  attachments: Attachment[];
  /** Message this message replies to */
  replyTo?: Message<TRawMessage>;

  /**
   * Whether the bot is @-mentioned in this message.
   *
   * Populated by the Chat SDK before handlers run. An adapter that reads the
   * platform's own mention metadata reports `true` or `false`; the SDK falls
   * back to matching `@username` in the message text (using the adapter's
   * configured `userName` and optional `botUserId`) only when this is
   * `undefined`.
   *
   * A definitive `false` wins over text that merely looks like a mention, such
   * as `@username` inside a code sample or quoted text.
   *
   * One exception: a direct message received while no `onDirectMessage`
   * handler is registered is always marked `true`, whatever the adapter
   * reported, so it routes to `onNewMention`.
   *
   * @example
   * ```typescript
   * chat.onSubscribedMessage(async (thread, message) => {
   *   if (message.isMention) {
   *     await thread.post("You mentioned me!");
   *   }
   * });
   * ```
   */
  isMention?: boolean;

  /**
   * Cross-platform user key for this message's author.
   *
   * Set by the Chat SDK before passing the message to handlers, when
   * `ChatConfig.identity` is configured. `undefined` if no resolver is
   * configured; `undefined` (i.e. absent) when the resolver returned null.
   *
   * Used by the Transcripts API to look up / append per-user transcripts.
   */
  userKey?: string;

  /** Links found in the message */
  links: LinkPreview[];

  private _subjectPromise?: Promise<MessageSubject | null>;

  get subject(): Promise<MessageSubject | null> {
    if (this._subjectPromise) {
      return this._subjectPromise;
    }
    const adapter = adapterMap.get(this);
    if (!adapter?.fetchSubject) {
      this._subjectPromise = Promise.resolve(null);
      return this._subjectPromise;
    }
    this._subjectPromise = adapter.fetchSubject(this.raw).catch(() => null);
    return this._subjectPromise;
  }

  constructor(data: MessageData<TRawMessage>) {
    this.id = data.id;
    this.threadId = data.threadId;
    this.text = data.text;
    this.formatted = data.formatted;
    this.raw = data.raw;
    this.author = data.author;
    this.metadata = data.metadata;
    this.attachments = data.attachments;
    this.replyTo = data.replyTo;
    this.isMention = data.isMention;
    this.links = data.links ?? [];
  }

  /** Render the current formatted content as Markdown. */
  toMarkdown(): string {
    return stringifyMarkdown(this.formatted);
  }

  /**
   * Serialize the message to a plain JSON object.
   * Use this to pass message data to external systems like workflow engines.
   *
   * Note: Attachment `data` (Buffer) and `fetchData` (function) are omitted
   * as they're not serializable.
   */
  toJSON(): SerializedMessage {
    return {
      _type: "chat:Message",
      id: this.id,
      threadId: this.threadId,
      text: this.text,
      formatted: this.formatted,
      raw: this.raw,
      author: {
        userId: this.author.userId,
        userName: this.author.userName,
        fullName: this.author.fullName,
        ...(this.author.email === undefined
          ? {}
          : { email: this.author.email }),
        isBot: this.author.isBot,
        isMe: this.author.isMe,
        isSystem: this.author.isSystem,
      },
      metadata: {
        dateSent: this.metadata.dateSent.toISOString(),
        edited: this.metadata.edited,
        editedAt: this.metadata.editedAt?.toISOString(),
      },
      attachments: this.attachments.map((att) => ({
        type: att.type,
        url: att.url,
        name: att.name,
        mimeType: att.mimeType,
        size: att.size,
        width: att.width,
        height: att.height,
        fetchMetadata: att.fetchMetadata,
      })),
      replyTo: this.replyTo?.toJSON(),
      isMention: this.isMention,
      links:
        this.links.length > 0
          ? this.links.map((link) => ({
              url: link.url,
              title: link.title,
              description: link.description,
              imageUrl: link.imageUrl,
              siteName: link.siteName,
            }))
          : undefined,
    };
  }

  /**
   * Reconstruct a Message from serialized JSON data.
   * Converts ISO date strings back to Date objects.
   */
  static fromJSON<TRawMessage = unknown>(
    json: SerializedMessage
  ): Message<TRawMessage> {
    return new Message<TRawMessage>({
      id: json.id,
      threadId: json.threadId,
      text: json.text,
      formatted: json.formatted,
      raw: json.raw as TRawMessage,
      author: json.author,
      metadata: {
        dateSent: new Date(json.metadata.dateSent),
        edited: json.metadata.edited,
        editedAt: json.metadata.editedAt
          ? new Date(json.metadata.editedAt)
          : undefined,
      },
      attachments: json.attachments,
      replyTo: json.replyTo
        ? Message.fromJSON<TRawMessage>(json.replyTo)
        : undefined,
      isMention: json.isMention,
      links: json.links,
    });
  }

  /**
   * Serialize a Message instance for @workflow/serde.
   * This static method is automatically called by workflow serialization.
   */
  static [WORKFLOW_SERIALIZE](instance: Message): SerializedMessage {
    return instance.toJSON();
  }

  /**
   * Deserialize a Message from @workflow/serde.
   * This static method is automatically called by workflow deserialization.
   */
  static [WORKFLOW_DESERIALIZE](data: SerializedMessage): Message {
    return Message.fromJSON(data);
  }
}
