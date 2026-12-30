/**
 * @chat-adapter/shared
 *
 * Shared utilities for chat SDK adapters.
 * Reduces code duplication across adapter implementations.
 */

// Adapter utilities
export {
  collectStreamText,
  extractCard,
  extractFiles,
  extractPostableAttachments,
} from "./adapter-utils";

// Buffer conversion utilities
export {
  bufferToDataUri,
  type FileDataInput,
  type ToBufferOptions,
  toBuffer,
  toBufferSync,
} from "./buffer-utils";
// Button and quick-reply callback payloads ("chat:{json}")
export {
  type DecodedCallbackData,
  decodeCallbackData,
  encodeCallbackData,
  isChatCallbackData,
} from "./callback-data";
// Card conversion utilities
export {
  BUTTON_STYLE_MAPPINGS,
  cardToFallbackText,
  createEmojiConverter,
  escapeTableCell,
  type FallbackTextOptions,
  findCardActions,
  mapButtonStyle,
  type PlatformName,
  renderGfmTable,
  truncateWithEllipsis,
} from "./card-utils";

// Slack-style ``` fence normalization for CommonMark parsing
export {
  type NormalizeCodeFencesOptions,
  normalizeCodeFences,
} from "./code-fences";

// Token encryption helpers (AES-256-GCM)
export {
  decodeKey,
  decryptToken,
  type EncryptedTokenData,
  encryptToken,
  isEncryptedTokenData,
} from "./crypto";

// Guarded downloads for untrusted attachment URLs (SSRF-safe, size- and time-limited)
export {
  type AttachmentTransport,
  type DownloadAttachmentOptions,
  downloadAttachment,
} from "./download";

// Standardized adapter errors
export {
  AdapterError,
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from "./errors";

export { cardToMarkdown } from "./markdown-card";
export { markdownMentionsUser } from "./markdown-mentions";

// Bare @mention resolution (skips code, URLs, hosts, and existing tokens)
export {
  type MentionReplacer,
  maskCodeSpans,
  replaceBareMentions,
} from "./mentions";

// In-memory message history for platforms without a history API
export {
  compareMessagesByTime,
  DEFAULT_MAX_MESSAGE_STORE_WEIGHT,
  DEFAULT_MAX_MESSAGES_PER_THREAD,
  estimateMessageWeight,
  MessageStore,
  type MessageStoreOptions,
  messageSequence,
  paginateMessages,
  upsertMessage,
} from "./message-cache";

// Meta (Messenger, Instagram, WhatsApp) webhook and Graph API helpers
export {
  type MetaGraphApiErrorOptions,
  type MetaGraphError,
  throwMetaGraphApiError,
  verifyMetaSignature,
  verifyMetaWebhookChallenge,
} from "./meta";

export {
  extractMetaTemplateButtons,
  type MetaButtonTemplatePayload,
  type MetaGenericTemplatePayload,
  type MetaTemplateButton,
  type MetaTemplateElement,
  type MetaTemplatePayload,
} from "./meta-template";
// Outbound text for platforms without inline links
export {
  formatPlainTextLink,
  stringifyLiteralMarkdown,
  toPlainTextWithLinks,
} from "./plain-text";
export { PlainTextFormatConverter } from "./plain-text-converter";

// Retry-After header parsing (delay in seconds or an HTTP date)
export { parseRetryAfter } from "./retry-after";
export {
  truncateText as truncateTextWithLinks,
  truncateUtf8 as truncateUtf8WithLinks,
} from "./truncate";
