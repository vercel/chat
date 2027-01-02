import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  AdapterRateLimitError,
  type AttachmentTransport,
  AuthenticationError,
  downloadAttachment,
  extractCard,
  extractFiles,
  NetworkError,
  replaceBareMentions,
  toBuffer,
  ValidationError,
} from "@chat-adapter/shared";
import { SocketModeClient, type SocketModeOptions } from "@slack/socket-mode";
import {
  type ChatAppendStreamArguments,
  type ChatStopStreamArguments,
  type ContextBlock,
  WebClient,
} from "@slack/web-api";
import type {
  ActionEvent,
  Adapter,
  AdapterPostableMessage,
  AgentSessionStatus,
  Attachment,
  CardElement,
  ChannelInfo,
  ChannelVisibility,
  ChatInstance,
  EmojiValue,
  EphemeralMessage,
  FetchOptions,
  FetchResult,
  FileUpload,
  FormattedContent,
  LinkPreview,
  ListThreadsOptions,
  ListThreadsResult,
  Logger,
  ModalElement,
  ModalResponse,
  OptionsLoadGroup,
  OptionsLoadResult,
  PlanContent,
  PlanModel,
  PlanUpdateChunk,
  RawMessage,
  ReactionEvent,
  ScheduledMessage,
  SelectOptionElement,
  StreamChunk,
  StreamOptions,
  TaskUpdateChunk,
  ThreadInfo,
  ThreadSummary,
  TypingOptions,
  UserInfo,
  WebhookOptions,
} from "chat";

import {
  ConsoleLogger,
  defaultEmojiResolver,
  isJSX,
  Message,
  parseMarkdown,
  StreamingMarkdownRenderer,
  toModalElement,
  toPlainText,
} from "chat";
import {
  normalizeAppContextEntities,
  type SlackAppContext,
  type SlackAppContextChangedEvent,
} from "./agent-context";
import { LIMITS } from "./blocks/limits";
import { cardToBlockKit, cardToFallbackText, truncateSlackText } from "./cards";
import { abortSource, SlackCodeChannels } from "./code";
import type { EncryptedTokenData } from "./crypto";
import {
  decodeKey,
  decryptToken,
  encryptToken,
  isEncryptedTokenData,
} from "./crypto";
import {
  attachmentContent,
  authorAttachments,
  collectMentionIds,
  isForeignAttachment,
  isRecord,
  SLACK_USER_ID_PATTERN,
  type SlackAttachmentContent,
  type SlackAttachmentPart,
  type SlackBlock,
  type SlackEvent,
  type SlackMessageBlock,
  type SlackTableData,
  SUBTEAM_PREFIX,
  TABLE_BLOCK_TYPES,
  tableData,
} from "./event";
import type { SlackFetch } from "./fetch";
import { isSlackAuthUrl, isSlackHostedFile } from "./file";
import { resolveFooter } from "./footer";
import { escapeSlackText, unescapeSlackText } from "./format";
import {
  linkBareMentionNames,
  SlackFormatConverter,
  type SlackTextPayload,
} from "./markdown";
import { classifySelfMention, referencesAnyUser } from "./mention";
import {
  decodeModalMetadata,
  encodeModalMetadata,
  modalToSlackView,
  type SlackModalResponse,
  selectOptionToSlackOption,
} from "./modals";
import { richTextBody } from "./rich-text";
import { verifySlackRequest } from "./webhook/index";
import { optionalString, selectedOptionValues } from "./webhook/utils";

// Enterprise Grid users can have W-prefixed IDs anywhere a U-prefixed ID appears
const SLACK_USER_ID_EXACT_PATTERN = /^[UW][A-Z0-9]+$/;
const SLACK_WORKSPACE_ID_PATTERN = /^T[A-Z0-9]+$/;
const SLACK_RESPONSE_URL_HOSTS = new Set([
  "hooks.slack-gov.com",
  "hooks.slack.com",
]);

// Reserved user ID Slack uses for platform-generated messages (e.g.
// "@user archived the channel") that carry no bot_id or system subtype.
const SLACK_SYSTEM_USER_ID = "USLACK";

// Slack expects block_suggestion responses within 3s. Leave headroom for
// network latency so the HTTP response lands before Slack gives up.
const OPTIONS_LOAD_TIMEOUT_MS = 2500;

/**
 * Compare two strings in constant time to avoid leaking information about how
 * many leading bytes match via response timing. Returns false on length
 * mismatch (which itself is not a secret-leaking signal because the secret's
 * length is fixed at configuration time).
 */
function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}

function isTrustedSlackResponseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.port === "" &&
      SLACK_RESPONSE_URL_HOSTS.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function resolveCardFallbackText(
  message: AdapterPostableMessage,
  card: CardElement
): string {
  if (
    typeof message !== "string" &&
    "card" in message &&
    message.fallbackText
  ) {
    return message.fallbackText;
  }
  return cardToFallbackText(card);
}

/**
 * Surface Slack's per-block validation details on invalid_blocks errors.
 * The @slack/web-api error message is just "An API error occurred:
 * invalid_blocks"; the actionable details (which block, which field) live in
 * `data.errors` and `data.response_metadata.messages`.
 */
function enrichInvalidBlocksError(
  error: unknown,
  blocks: unknown[],
  logger: Logger
): unknown {
  const slackError = error as {
    code?: string;
    data?: {
      error?: string;
      errors?: unknown[];
      response_metadata?: { messages?: string[] };
    };
  };
  if (
    slackError.code !== "slack_webapi_platform_error" ||
    slackError.data?.error !== "invalid_blocks"
  ) {
    return error;
  }
  const details = [
    ...(slackError.data.errors ?? []),
    ...(slackError.data.response_metadata?.messages ?? []),
  ];
  logger.error("Slack rejected blocks (invalid_blocks)", {
    details,
    blocks: JSON.stringify(blocks),
  });
  const enriched = new Error(
    `Slack rejected blocks (invalid_blocks): ${JSON.stringify(details)}`
  );
  (enriched as { cause?: unknown }).cause = error;
  return enriched;
}

/** Find the next `<@`, `<#`, or `<!` mention in text. */
function findNextMention(text: string): number {
  let next = -1;
  for (const opener of ["<@", "<#", "<!"]) {
    const idx = text.indexOf(opener);
    if (idx !== -1 && (next === -1 || idx < next)) {
      next = idx;
    }
  }
  return next;
}

/** Resolved display names for mention tokens, keyed by user/channel/group ID. */
interface SlackMentionNames {
  channels: Map<string, string>;
  usergroups: Map<string, string>;
  users: Map<string, string>;
}

/**
 * Replace `<@U123>`, `<@U123|old>`, `<#C123>`, and `<!subteam^S123>` with
 * resolved names.
 * Tokens without a resolved name are left untouched. Uses a split-based
 * approach to avoid ReDoS on user-controlled input.
 */
function applyMentionNames(text: string, names: SlackMentionNames): string {
  if (
    names.users.size === 0 &&
    names.channels.size === 0 &&
    names.usergroups.size === 0
  ) {
    return text;
  }

  let result = "";
  let remaining = text;
  let startIdx = findNextMention(remaining);
  while (startIdx !== -1) {
    result += remaining.slice(0, startIdx);
    remaining = remaining.slice(startIdx);
    const endIdx = remaining.indexOf(">");
    if (endIdx === -1) {
      break;
    }
    // A token never contains `<`, so an opener with another `<` before the
    // closing `>` is literal text. Resume at the innermost `<`.
    const innerIdx = remaining.lastIndexOf("<", endIdx);
    if (innerIdx > 0) {
      result += remaining.slice(0, innerIdx);
      remaining = remaining.slice(innerIdx);
      startIdx = findNextMention(remaining);
      continue;
    }
    const prefix = remaining[1]; // '@', '#', or '!'
    const inner = remaining.slice(2, endIdx); // after "<@", "<#", or "<!"
    const pipeIdx = inner.indexOf("|");
    const id = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
    if (prefix === "!") {
      // Only bare user group tokens; a supplied label is kept as is.
      const token = remaining.slice(1, endIdx);
      const groupId = token.startsWith(SUBTEAM_PREFIX)
        ? token.slice(SUBTEAM_PREFIX.length)
        : "";
      const name = names.usergroups.get(groupId);
      result += name
        ? `<${SUBTEAM_PREFIX}${groupId}|@${name}>`
        : remaining.slice(0, endIdx + 1);
    } else if (prefix === "@" && SLACK_USER_ID_PATTERN.test(id)) {
      const name = names.users.get(id);
      result += name ? `<@${id}|${name}>` : remaining.slice(0, endIdx + 1);
    } else if (prefix === "#" && pipeIdx === -1 && names.channels.has(id)) {
      const name = names.channels.get(id);
      result += `<#${id}|${name}>`;
    } else {
      result += remaining.slice(0, endIdx + 1);
    }
    remaining = remaining.slice(endIdx + 1);
    startIdx = findNextMention(remaining);
  }
  return result + remaining;
}

/**
 * Pattern to match Slack message URLs.
 * Format: https://{workspace}.slack.com/archives/{channelId}/p{timestamp}
 * The timestamp in the URL has no dot (e.g., p1234567890123456).
 * Supports optional query parameters (e.g., ?thread_ts=...&cid=...).
 */
const TRAILING_SLASH_PATTERN = /\/$/;
const CODE_THREAD_SUFFIX_PATTERN = /^code-[0-9a-f]{64}$/;
const CODE_ROUTING_WAIT_MS = 3000;
const CODE_ROUTING_GRACE_MS = 250;
/** Outlives Slack's last retry of an event, about five minutes after the first. */
const ALIAS_MENTION_TTL_MS = 10 * 60 * 1000;

/** Resolves once the promise settles or the time is up, whichever is first. */
function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}
const DEFAULT_UNFURL_WAIT_MS = 2000;
const UNFURL_POLL_MS = 150;

interface SlackUnfurl {
  description?: string;
  imageUrl?: string;
  siteName?: string;
  title?: string;
}

/** Slack previews are kept when the attachment has a title or text. */
function hasUnfurlMetadata(link: LinkPreview): boolean {
  return Boolean(link.title || link.description);
}
const SLACK_MESSAGE_URL_PATTERN =
  /^https?:\/\/[^/]+\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d+)(?:\?.*)?$/;
// Bracketed URL in message text; length-bounded to keep the scan linear.
const BRACKETED_URL_PATTERN = /<(https?:\/\/[^>]{1,2048})>/g;
const LINK_TARGET_PATTERN = /^(https?:\/\/|mailto:|tel:)(.+)$/;

import type {
  SlackAdapterConfig,
  SlackAdapterMode,
  SlackBotToken,
  SlackCode,
  SlackFeedbackButtonsOptions,
  SlackInstallation,
  SlackInstallationContext,
  SlackSessionTitle,
  SlackStreamResult,
  SlackSuggestedPrompts,
  SlackSuggestedPromptsContext,
} from "./types";

/** Default lifetime of one native stream segment before it is rotated. */
const DEFAULT_STREAM_SEGMENT_MAX_AGE_MS = 240_000;
/**
 * Once a segment is past its max age, rotation waits up to this long for a
 * paragraph break so a paragraph, list, or table is not split across two
 * messages. The default max age plus this grace stays well inside the 10
 * minutes Slack keeps a stream open.
 */
const STREAM_SEGMENT_ROTATION_GRACE_MS = 30_000;
/**
 * Slack rejects a native stream with `msg_too_long` once its markdown_text
 * adds up to more than 12,000 characters across start, append, and stop. A
 * segment rotates before that, keeping room for the code fence closer the
 * rotation may add.
 */
const STREAM_SEGMENT_MAX_CHARS = 11_900;
/** Slack's limit on markdown_text, in characters. */
const SLACK_STREAM_MAX_CHARS = 12_000;
/**
 * Rows Slack renders per table in a stream, counting the header. It drops
 * any further rows without returning an error.
 */
const SLACK_STREAM_MAX_TABLE_ROWS = 100;
/** Slack counts every block in a chunk, even updates with the same block_id. */
const SLACK_STREAM_MAX_BLOCKS_PER_CHUNK = 50;
/**
 * Blocks a segment may hold, counting each run of text as one. Slack keeps 50
 * streamed blocks per message and accepts 50 in the edit that repairs an
 * expired one, text included. One is reserved for text after the last block.
 */
const STREAM_SEGMENT_MAX_BLOCKS = 49;
/**
 * Longest code fence opening or table header a rotation repeats at the start
 * of the next segment, so that segment keeps room for content.
 */
const STREAM_SEGMENT_MAX_PREFIX_CHARS = Math.floor(
  STREAM_SEGMENT_MAX_CHARS / 2
);
/** Don't hold up the rest of the reply for a best-effort edit. */
const STREAM_REPAIR_TIMEOUT_MS = 2000;
/** Slack's error for appending to or stopping a stream it already expired. */
const STREAM_EXPIRED_ERROR = "message_not_in_streaming_state";
/** Slack's error for appending to a stream after the user pressed Stop. */
const STREAM_STOPPED_ERROR = "stopped_by_user";
/**
 * Slack errors that don't prove a call was rejected: the call may still
 * have been applied, so retrying it could deliver its content twice.
 */
const MAYBE_APPLIED_ERRORS = new Set([
  "fatal_error",
  "internal_error",
  "request_timeout",
  "service_unavailable",
]);
/**
 * Events Slack sends after revoking the app's tokens. The installation may
 * already be gone, and its token is useless, so they skip token resolution.
 */
const TOKEN_LIFECYCLE_EVENT_TYPES = new Set([
  "app_uninstalled",
  "tokens_revoked",
]);
/** Interactive payloads Slack sends for a modal's submit and close. */
const VIEW_LIFECYCLE_PAYLOAD_TYPES = new Set([
  "view_submission",
  "view_closed",
]);
/** Fenced code block delimiter: up to three spaces, then 3+ backticks or tildes. */
const FENCE_LINE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const PARTIAL_FENCE_PATTERN = /^ {0,3}(?:`+|~+)?[ \t]*\r?$/;
const LINE_ENDINGS_PATTERN = /^(?:\r?\n)+/;
const TABLE_ROW_PATTERN = /^\|.*\|$/;
const TABLE_SEPARATOR_PATTERN = /^\|[\s:]*-+[\s:]*(?:\|[\s:]*-+[\s:]*)*\|$/;

interface OpenFence {
  /** The fence run that opened the block, e.g. "```" or "~~~~". */
  marker: string;
  /** The full opening line (marker plus info string), used to reopen it. */
  opening: string;
}

/**
 * Tracks fenced code block state line by line, CommonMark style: a fence
 * closes only on a run of the same character at least as long as its opener
 * with nothing but whitespace after it, and other fence-looking lines inside
 * the block are literal content.
 */
class FenceTracker {
  open: OpenFence | undefined;

  /**
   * Feed one complete line (without its newline). Returns true when the line
   * opened or closed a fence.
   */
  feed(line: string): boolean {
    const match = FENCE_LINE_PATTERN.exec(line);
    if (!match) {
      return false;
    }
    const [, marker, info] = match;
    if (this.open) {
      if (
        marker[0] === this.open.marker[0] &&
        marker.length >= this.open.marker.length &&
        info.trim() === ""
      ) {
        this.open = undefined;
        return true;
      }
      return false;
    }
    // A backtick fence's info string cannot contain backticks.
    if (marker[0] === "`" && info.includes("`")) {
      return false;
    }
    this.open = { marker, opening: line.trimEnd() };
    return true;
  }
}

/**
 * The code fence left open at the end of `text`, if any. A trailing partial
 * line is fed too: the streaming renderer only commits partial lines inside a
 * fence, so it is either literal content or a closing delimiter.
 */
function openFenceIn(text: string): OpenFence | undefined {
  const tracker = new FenceTracker();
  for (const line of text.split("\n")) {
    tracker.feed(line);
  }
  return tracker.open;
}

/** Whether `line`, appended after a line break, would close `fence`. */
function closesFence(fence: OpenFence, line: string): boolean {
  const tracker = new FenceTracker();
  tracker.open = fence;
  return tracker.feed(line);
}

/**
 * Index in `text` to cut a stream segment at: after the last paragraph break
 * when there is one, otherwise after the last line break (0 when none).
 */
function segmentCutIndex(text: string): number {
  const paragraphBreak = text.lastIndexOf("\n\n");
  if (paragraphBreak !== -1) {
    return paragraphBreak + 2;
  }
  return text.lastIndexOf("\n") + 1;
}

/**
 * When `text` ends inside a confirmed GFM table, the table's header and
 * separator rows (each newline-terminated) so the rows that follow in a new
 * segment still render as a table. Empty otherwise.
 */
function tableContinuation(text: string): string {
  if (!text.endsWith("\n")) {
    return "";
  }
  const lines = text.split("\n");
  lines.pop();
  const rows: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!TABLE_ROW_PATTERN.test(lines[i].trim())) {
      break;
    }
    rows.unshift(lines[i]);
  }
  const separatorAt = rows.findIndex((row) =>
    TABLE_SEPARATOR_PATTERN.test(row.trim())
  );
  if (separatorAt < 1) {
    return "";
  }
  return `${rows[separatorAt - 1]}\n${rows[separatorAt]}\n`;
}

/**
 * Index in `text` of the first table row Slack would drop when `text` is
 * appended to a segment already holding `before`. Undefined when every table
 * fits.
 */
function tableOverflowIndex(before: string, text: string): number | undefined {
  if (!text.includes("|")) {
    return undefined;
  }
  const fences = new FenceTracker();
  let rows = 0;
  let confirmed = false;
  let lineStart = -before.length;
  for (const line of (before + text).split("\n")) {
    const row = line.trim();
    const isFence = fences.feed(line);
    // The renderer can commit part of a row, so a confirmed table counts a
    // row from its opening pipe.
    const isRow = confirmed ? row.startsWith("|") : TABLE_ROW_PATTERN.test(row);
    if (isFence || fences.open || !isRow) {
      rows = 0;
      confirmed = false;
    } else if (!confirmed && rows > 0 && TABLE_SEPARATOR_PATTERN.test(row)) {
      // Only the line above the separator is the header.
      rows = 1;
      confirmed = true;
    } else {
      rows++;
      if (confirmed && rows > SLACK_STREAM_MAX_TABLE_ROWS && lineStart >= 0) {
        return lineStart;
      }
    }
    lineStart += line.length + 1;
  }
  return undefined;
}

interface StreamedBlocks {
  /** Length of the segment's text when the blocks were sent. */
  at: number;
  blocks: unknown[];
}

/**
 * Rebuild a segment's content as message blocks: its text as `markdown` blocks
 * with the streamed blocks in between.
 */
function segmentToBlocks(markdown: string, inserts: StreamedBlocks[]) {
  const output: unknown[] = [];
  const indexById = new Map<string, number>();
  let from = 0;
  for (const { at, blocks } of [
    ...inserts,
    { at: markdown.length, blocks: [] },
  ]) {
    const text = markdown.slice(from, at);
    from = at;
    if (text.trim()) {
      output.push({ type: "markdown", text });
    }
    for (const block of blocks) {
      const id = (block as { block_id?: string } | null)?.block_id;
      const index = id === undefined ? undefined : indexById.get(id);
      // Slack replaces a streamed block when a later one reuses its block_id.
      if (index !== undefined) {
        output[index] = block;
        continue;
      }
      if (id !== undefined) {
        indexById.set(id, output.length);
      }
      output.push(block);
    }
  }
  return output;
}

type ReplyPayload = SlackTextPayload | { text: string; blocks: SlackBlock[] };

// Slack renders blocks instead of the top-level text. Keep the latter for notifications.
function replyBlocks(
  payload: ReplyPayload
): { text: string; blocks: SlackBlock[] } | undefined {
  if ("blocks" in payload) {
    return payload;
  }
  if ("markdown_text" in payload) {
    const text = payload.markdown_text;
    // chat.update caps notification text at 4,000 characters, not the block's 12,000.
    return text.trim() && text.length <= SLACK_STREAM_MAX_CHARS
      ? {
          text: truncateSlackText(text, 4000),
          blocks: [{ type: "markdown", text }],
        }
      : undefined;
  }
  const { text } = payload;
  if (text.trim() && text.length <= LIMITS.sectionText) {
    return {
      text,
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    };
  }
}

export type { AttachmentTransport } from "@chat-adapter/shared";
export { aiUsage } from "./footer";
export type {
  AiUsageOptions,
  SlackAdapterConfig,
  SlackAdapterMode,
  SlackBotToken,
  SlackCode,
  SlackCodeActionOptions,
  SlackCodeContextItem,
  SlackCodeCreateOptions,
  SlackCodeDiff,
  SlackCodePrStatus,
  SlackCodeSession,
  SlackCodeView,
  SlackCodeViewInput,
  SlackCodeViewResult,
  SlackCodeViews,
  SlackFeedbackButtonsOptions,
  SlackFooter,
  SlackFooterContext,
  SlackInstallation,
  SlackInstallationContext,
  SlackSessionTitle,
  SlackSessionTitleContext,
  SlackStreamResult,
  SlackSuggestedPrompt,
  SlackSuggestedPrompts,
  SlackSuggestedPromptsContext,
  SlackSuggestedPromptsOptions,
} from "./types";

/**
 * Build a `context_actions` block with Slack's native feedback buttons
 * (thumbs up/down on agent replies). The adapter appends this automatically
 * to streamed replies when the `feedbackButtons` config is set; use this
 * helper to attach the same block to non-streamed messages via raw blocks.
 */
export function buildFeedbackButtonsBlock(
  options: SlackFeedbackButtonsOptions = {}
): Record<string, unknown> {
  return {
    type: "context_actions",
    elements: [
      {
        type: "feedback_buttons",
        action_id: options.actionId ?? "message_feedback",
        positive_button: {
          text: {
            type: "plain_text",
            text: options.positiveLabel ?? "Good response",
          },
          value: options.positiveValue ?? "positive",
        },
        negative_button: {
          text: {
            type: "plain_text",
            text: options.negativeLabel ?? "Bad response",
          },
          value: options.negativeValue ?? "negative",
        },
      },
    ],
  };
}

/** Slack displays at most this many suggested prompts per thread. */
const MAX_SUGGESTED_PROMPTS = 4;

/** Slack's errors for blocks it cannot show. The stream stays usable. */
const BLOCKS_REJECTED_ERRORS = new Set([
  "invalid_arguments",
  "invalid_blocks",
  "invalid_chunks",
  "msg_too_long",
]);

/**
 * Slack platform errors indicating the workspace will never accept the native
 * streaming methods (as opposed to transient/request-specific failures).
 */
const NATIVE_STREAMING_UNSUPPORTED_ERRORS = new Set([
  "feature_not_enabled",
  "method_deprecated",
  "unknown_method",
]);

/** The delay WebClient read from Slack's `Retry-After` header, in seconds. */
function retryAfterSeconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/**
 * Extract the Slack platform error code (`data.error`) from a WebClient
 * error, or undefined for non-platform errors (network failures, timeouts).
 */
function slackPlatformErrorCode(error: unknown): string | undefined {
  const slackError = error as { code?: string; data?: { error?: string } };
  return slackError?.code === "slack_webapi_platform_error"
    ? slackError.data?.error
    : undefined;
}

/**
 * Normalize a SlackBotToken config value to a resolver function, or undefined
 * if no token is configured.
 */
function normalizeBotTokenProvider(
  value: SlackBotToken | undefined
): (() => string | Promise<string>) | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "function") {
    return value;
  }
  return () => value;
}

/** Envelope for events forwarded from a socket mode listener via HTTP POST */
interface SlackForwardedSocketEvent {
  body: Record<string, unknown>;
  eventType: string;
  /** Slack redelivery count for the original socket delivery, used for event dedup */
  retryNum?: number;
  timestamp: number;
  type: "socket_event";
}

type SocketAck = (response?: Record<string, unknown>) => Promise<void>;

export interface SlackOAuthCallbackOptions {
  /** Redirect URI to send to Slack during the OAuth code exchange. */
  redirectUri?: string;
}

/** What `stream()` does with a failure once the segments exist. */
interface StreamCleanup {
  close?: () => Promise<void>;
  /** The stop to report when Slack rejected a call because the user pressed Stop. */
  userStop?: (error: unknown) => unknown;
}

/** Slack-specific thread ID data */
export interface SlackThreadId {
  channel: string;
  /**
   * Set for the installation-scoped ID of a Slack Code channel, which
   * multi-workspace apps use. A single-workspace app addresses a code channel
   * by its channel-root ID, and this stays unset.
   */
  code?: true;
  threadTs: string;
}

type SlackContentNode = FormattedContent["children"][number];
type SlackTable = Extract<SlackContentNode, { type: "table" }>;
type SlackTableRow = SlackTable["children"][number];
type SlackTableCell = SlackTableRow["children"][number];
type SlackPhrasing = SlackTableCell["children"][number];

interface SlackEventTables {
  /** Tables that appear before any other block, rendered above the text. */
  leading: SlackTableData[];
  /** All remaining tables, rendered below the text. */
  trailing: SlackTableData[];
}

/**
 * Collect table blocks from the message's own blocks, split by position.
 * Slack flattens all rich text into `event.text`, so exact interleaving can't
 * be reconstructed; tables pasted above the text at least stay above it.
 * Attachment tables are handled per-attachment (see `attachmentContent`) so
 * they stay adjacent to the attachment text they belong to.
 */
function eventTables(event: SlackEvent): SlackEventTables {
  const blocks = event.blocks ?? [];
  const firstContentIdx = blocks.findIndex(
    (block) => !TABLE_BLOCK_TYPES.has(block.type)
  );
  const splitIdx = firstContentIdx === -1 ? blocks.length : firstContentIdx;

  const parse = (list: SlackMessageBlock[]) =>
    list.flatMap((block) => {
      const parsed = tableData(block);
      return parsed ? [parsed] : [];
    });

  return {
    leading: parse(blocks.slice(0, splitIdx)),
    trailing: parse(blocks.slice(splitIdx)),
  };
}

/** One piece of a layout block body, in block order. */
type SlackBodyItem = SlackAttachmentPart | { table: SlackTableData };

/** A message body: layout block items, or text between tables. */
type SlackContentSource =
  | { body: SlackBodyItem[] }
  | { tables: SlackEventTables; text: string };

type SlackMrkdwnParser = (mrkdwn: string) => FormattedContent;

/** Every mrkdwn string the content of one message parses. */
function contentParts(
  source: SlackContentSource,
  attachments: SlackAttachmentContent[]
): string[] {
  const parts: string[] = [];
  const addTable = (data: SlackTableData) => {
    for (const row of data.rows) {
      for (const cell of row) {
        if (cell) {
          parts.push(cell);
        }
      }
    }
  };
  if ("body" in source) {
    for (const item of source.body) {
      if ("table" in item) {
        addTable(item.table);
      } else if ("mrkdwn" in item) {
        parts.push(item.mrkdwn);
      }
    }
  } else {
    parts.push(source.text);
    for (const data of [...source.tables.leading, ...source.tables.trailing]) {
      addTable(data);
    }
  }
  for (const attachment of attachments) {
    for (const part of attachment.parts) {
      if ("mrkdwn" in part) {
        parts.push(part.mrkdwn);
      }
    }
    for (const data of attachment.tables) {
      addTable(data);
    }
  }
  return parts;
}

/**
 * Block types `layoutBlockBody` can render. `divider` and `actions` carry no
 * body text; `actions` is interactive only, which `cardToFallbackText` mirrors
 * by leaving buttons out of the fallback.
 */
const LAYOUT_BLOCK_TYPES = new Set([
  "actions",
  "context",
  "divider",
  "header",
  "image",
  "section",
  ...TABLE_BLOCK_TYPES,
]);

/**
 * The body of a message composed from Block Kit layout blocks, typically by
 * an app or workflow. When a message carries blocks, Slack renders them and
 * uses `text` only as the notification fallback, so the fallback can omit
 * content the blocks show.
 *
 * Text in `section` (including `fields`), `header`, and `context` blocks and
 * the visible `title` of `image` blocks become the body in block order, with
 * tables in place: `mrkdwn` objects keep their markup and `plain_text` objects
 * render literally.
 *
 * Returns `null`, leaving `text` as the body, when any block is outside
 * `LAYOUT_BLOCK_TYPES` or the blocks carry no text. Content the parser can't
 * render then still reaches the message through the fallback. Messages typed
 * in a Slack client carry `rich_text` blocks, which `text` mirrors, so they
 * take this path too.
 */
function layoutBlockBody(event: SlackEvent): SlackBodyItem[] | null {
  const blocks = event.blocks ?? [];
  if (!blocks.every((block) => LAYOUT_BLOCK_TYPES.has(block.type))) {
    return null;
  }

  const items: SlackBodyItem[] = [];
  const push = (object: unknown) => {
    if (!isRecord(object) || typeof object.text !== "string") {
      return;
    }
    const text = object.text.trim();
    if (!text) {
      return;
    }
    if (object.type === "mrkdwn") {
      items.push({ mrkdwn: text });
    } else if (object.type === "plain_text") {
      items.push({ literal: escapeSlackText(text) });
    }
  };
  const pushEach = (objects: unknown) => {
    if (Array.isArray(objects)) {
      for (const object of objects) {
        push(object);
      }
    }
  };

  for (const block of blocks) {
    if (block.type === "section") {
      push(block.text);
      pushEach(block.fields);
    } else if (block.type === "header") {
      push(block.text);
    } else if (block.type === "context") {
      pushEach(block.elements);
    } else if (block.type === "image") {
      push(block.title);
    } else {
      const table = tableData(block);
      if (table) {
        items.push({ table });
      }
    }
  }

  return items.some((item) => !("table" in item)) ? items : null;
}

function mentionIds(
  tables: SlackTableData[],
  parts: SlackAttachmentPart[]
): {
  channelIds: Set<string>;
  usergroupIds: Set<string>;
  userIds: Set<string>;
} {
  const userIds = new Set<string>();
  const channelIds = new Set<string>();
  const usergroupIds = new Set<string>();
  for (const data of tables) {
    for (const row of data.rows) {
      for (const cell of row) {
        collectMentionIds(cell, userIds, channelIds, usergroupIds);
      }
    }
  }
  for (const part of parts) {
    collectMentionIds(
      "mrkdwn" in part ? part.mrkdwn : part.literal,
      userIds,
      channelIds,
      usergroupIds
    );
  }
  return { channelIds, usergroupIds, userIds };
}

/**
 * Render plain-text Slack content to paragraphs. Lines share a paragraph,
 * separated by hard breaks, and a blank line starts a new paragraph.
 */
function literalParagraphs(literal: string): SlackContentNode[] {
  const paragraphs: SlackContentNode[] = [];
  let children: SlackPhrasing[] = [];
  const flush = () => {
    if (children.length > 0) {
      paragraphs.push({ type: "paragraph", children });
      children = [];
    }
  };

  for (const line of literal.split("\n")) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (children.length > 0) {
      children.push({ type: "break" });
    }
    for (const child of literalPhrasing(line)) {
      children.push(child);
    }
  }
  flush();
  return paragraphs;
}

/**
 * Render one line of plain-text Slack content to phrasing nodes. Control
 * sequences are honored the same way `slackMrkdwnToMarkdown` renders them
 * (`<@U…|name>` → `@name`, `<url|label>` → link), but nothing is parsed as
 * markdown — formatting characters stay literal.
 */
function literalPhrasing(line: string): SlackPhrasing[] {
  const children: SlackPhrasing[] = [];
  let plain = "";
  const flushPlain = () => {
    if (plain) {
      children.push({ type: "text", value: unescapeSlackText(plain) });
      plain = "";
    }
  };

  let remaining = line;
  while (remaining.length > 0) {
    const start = remaining.indexOf("<");
    const end = start === -1 ? -1 : remaining.indexOf(">", start + 1);
    if (end === -1) {
      plain += remaining;
      break;
    }
    plain += remaining.slice(0, start);
    const token = remaining.slice(start, end + 1);
    const inner = remaining.slice(start + 1, end);
    remaining = remaining.slice(end + 1);

    const pipeIdx = inner.indexOf("|");
    const target = pipeIdx === -1 ? inner : inner.slice(0, pipeIdx);
    const label = pipeIdx === -1 ? undefined : inner.slice(pipeIdx + 1);
    const id = target.slice(1);
    const link = LINK_TARGET_PATTERN.exec(target);
    if (target.startsWith("@") && SLACK_USER_ID_PATTERN.test(id)) {
      plain += `@${label ?? id}`;
    } else if (target.startsWith("#") && SLACK_USER_ID_PATTERN.test(id)) {
      plain += label ? `#${label} (${id})` : `#${id}`;
    } else if (link) {
      const [, scheme, rest] = link;
      const unlabelled = scheme.startsWith("http") ? target : rest;
      flushPlain();
      children.push({
        type: "link",
        url: unescapeSlackText(target),
        children: [
          { type: "text", value: unescapeSlackText(label || unlabelled) },
        ],
      });
    } else {
      plain += token;
    }
  }
  flushPlain();
  return children;
}

/** Slack reaction event payload */
export interface SlackReactionEvent {
  event_ts: string;
  item: {
    type: string;
    channel: string;
    ts: string;
  };
  item_user?: string;
  reaction: string;
  type: "reaction_added" | "reaction_removed";
  user: string;
}

/** Slack assistant_thread_started event payload */
interface SlackAssistantThreadStartedEvent {
  assistant_thread: {
    user_id: string;
    channel_id: string;
    thread_ts: string;
    context: {
      channel_id?: string;
      team_id?: string;
      enterprise_id?: string;
      thread_entry_point?: string;
      force_search?: boolean;
    };
  };
  event_ts: string;
  type: "assistant_thread_started";
}

/** Slack assistant_thread_context_changed event payload */
interface SlackAssistantContextChangedEvent {
  assistant_thread: {
    user_id: string;
    channel_id: string;
    thread_ts: string;
    context: {
      channel_id?: string;
      team_id?: string;
      enterprise_id?: string;
      thread_entry_point?: string;
      force_search?: boolean;
    };
  };
  event_ts: string;
  type: "assistant_thread_context_changed";
}

interface SlackAgentSessionStoppedEvent {
  channel: string;
  event_ts: string;
  streaming_message_ts?: string[];
  thread_ts?: string;
  type: "agent_session_stopped";
  user: string;
}

interface SlackAgentSessionTitleChangedEvent {
  channel: string;
  event_ts: string;
  previous_title?: string;
  team_id: string;
  thread_ts?: string;
  title: string;
  type: "agent_session_title_changed";
  user: string;
}

/** Slack app_home_opened event payload */
interface SlackAppHomeOpenedEvent {
  channel: string;
  context?: SlackAppContext;
  event_ts: string;
  tab: string;
  type: "app_home_opened";
  user: string;
}

/** Slack member_joined_channel event payload */
interface SlackMemberJoinedChannelEvent {
  channel: string;
  channel_type?: string;
  event_ts: string;
  inviter?: string;
  team?: string;
  type: "member_joined_channel";
  user: string;
}

/** Slack user_change event payload */
interface SlackUserChangeEvent {
  event_ts: string;
  type: "user_change";
  user: {
    id: string;
    name?: string;
    real_name?: string;
    profile?: { display_name?: string; real_name?: string };
  };
}

/** Slack webhook payload envelope */
interface SlackWebhookPayload {
  /**
   * Installation the event is delivered for (truncated to one entry).
   * Slack documents this — not the top-level fields — as the authoritative
   * location of is_enterprise_install/enterprise_id on event envelopes.
   */
  authorizations?: Array<{
    enterprise_id?: string | null;
    team_id?: string | null;
    is_enterprise_install?: boolean;
  }>;
  challenge?: string;
  /**
   * Workspace the event is contextualized to. Delivered at the envelope top
   * level (not inside `event`); set on Slack Connect events hosted on an
   * "away" workspace so calls to the originating channel can echo it back as
   * `client_context_team_id`.
   */
  context_team_id?: string;
  /** Enterprise ID for Enterprise Grid org-wide installs */
  enterprise_id?: string;
  event?:
    | SlackEvent
    | SlackReactionEvent
    | SlackAssistantThreadStartedEvent
    | SlackAssistantContextChangedEvent
    | SlackAppHomeOpenedEvent
    | SlackMemberJoinedChannelEvent
    | SlackUserChangeEvent
    | SlackSubteamEvent;
  event_id?: string;
  event_time?: number;
  /** Whether this is an Enterprise Grid org-wide install */
  is_enterprise_install?: boolean;
  /** Whether this event occurred in an externally shared channel (Slack Connect) */
  is_ext_shared_channel?: boolean;
  team_id?: string;
  type: string;
}

const RESERVED_ACTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

interface SlackBlockStateInput {
  selected_date?: string | null;
  selected_option?: { value?: string } | null;
  selected_options?: { value: string }[] | null;
  type?: string;
  value?: string | null;
}

function readSlackStateInputValue(
  input: SlackBlockStateInput
): string | undefined {
  if (typeof input.value === "string") {
    return input.value;
  }
  if (typeof input.selected_date === "string") {
    return input.selected_date;
  }
  if (typeof input.selected_option?.value === "string") {
    return input.selected_option.value;
  }
  return undefined;
}

type SlackStateValues = Record<string, Record<string, SlackBlockStateInput>>;

/** Flatten state by action ID without coercing multiple selections to strings. */
function extractSlackStateValues(
  stateValues: SlackStateValues | undefined,
  mode: "action" | "submit"
) {
  const values: Record<string, string> = {};
  const multiValues: Record<string, string[]> = {};
  const seen = new Set<string>();
  const ambiguous = new Set<string>();

  if (
    !stateValues ||
    typeof stateValues !== "object" ||
    Array.isArray(stateValues)
  ) {
    return { values, multiValues, ambiguous };
  }
  for (const blockValues of Object.values(stateValues)) {
    if (
      !blockValues ||
      typeof blockValues !== "object" ||
      Array.isArray(blockValues)
    ) {
      continue;
    }
    for (const [actionId, input] of Object.entries(blockValues)) {
      // Modal submissions have always accepted constructor and prototype as field IDs.
      const reserved =
        mode === "action"
          ? RESERVED_ACTION_KEYS.has(actionId)
          : actionId === "__proto__";
      if (reserved || !input || typeof input !== "object") {
        continue;
      }
      const selected = selectedOptionValues(input.selected_options);
      const value = readSlackStateInputValue(input);
      if (mode === "action" && selected === undefined && value === undefined) {
        continue;
      }
      // Action IDs are unique only within a block. Don't guess which block
      // an action handler meant when the same ID appears in multiple blocks.
      if (mode === "action" && seen.has(actionId)) {
        ambiguous.add(actionId);
        delete values[actionId];
        delete multiValues[actionId];
        continue;
      }
      seen.add(actionId);
      if (selected !== undefined) {
        multiValues[actionId] = selected;
      } else {
        values[actionId] = value ?? "";
      }
    }
  }
  return { values, multiValues, ambiguous };
}

/** Slack interactive payload (block_actions) for button clicks */
interface SlackBlockActionsPayload {
  actions: Array<{
    type: string;
    action_id: string;
    block_id?: string;
    value?: string;
    action_ts?: string;
    selected_date?: string | null;
    selected_option?: { value: string };
    selected_options?: { value: string }[];
  }>;
  channel: {
    id: string;
    name: string;
  };
  container: {
    type: string;
    message_ts: string;
    channel_id: string;
    is_ephemeral?: boolean;
    thread_ts?: string;
  };
  message: {
    ts: string;
    thread_ts?: string;
  };
  response_url?: string;
  state?: {
    values?: SlackStateValues;
  };
  trigger_id: string;
  type: "block_actions";
  user: {
    id: string;
    username: string;
    name?: string;
  };
  view?: { state?: { values?: SlackStateValues } };
}

interface SlackViewSubmissionPayload {
  trigger_id: string;
  type: "view_submission";
  user: {
    id: string;
    username: string;
    name?: string;
  };
  view: {
    id: string;
    callback_id: string;
    private_metadata?: string;
    state: {
      values: SlackStateValues;
    };
  };
}

interface SlackViewClosedPayload {
  type: "view_closed";
  user: {
    id: string;
    username: string;
    name?: string;
  };
  view: {
    id: string;
    callback_id: string;
    private_metadata?: string;
  };
}

interface SlackBlockSuggestionPayload {
  action_id: string;
  block_id: string;
  team?: {
    id: string;
  };
  type: "block_suggestion";
  user: {
    id: string;
    username?: string;
    name?: string;
  };
  value?: string;
}

type SlackInteractivePayload =
  | SlackBlockActionsPayload
  | SlackBlockSuggestionPayload
  | SlackViewSubmissionPayload
  | SlackViewClosedPayload;

/** The installation an interactive payload names. */
interface SlackInteractiveInstallation {
  enterpriseId?: string;
  /** Second ID to look up when `installationId` has no installation. */
  fallbackInstallationId?: string;
  /** Workspace ID, or enterprise ID for an org-wide installation. */
  installationId: string;
  isEnterpriseInstall: boolean;
  teamId?: string;
}

/** Cached user info */
interface CachedUser {
  avatarUrl?: string;
  displayName: string;
  email?: string;
  isBot?: boolean;
  realName: string;
}

/** Cached channel info */
interface CachedChannel {
  name: string;
}

/** Cached user group handles for one workspace, keyed by group ID */
interface CachedUsergroupDirectory {
  /** When `usergroups.list` last failed, in epoch milliseconds */
  failedAt?: number;
  /** When `usergroups.list` last succeeded, in epoch milliseconds; 0 if never */
  fetchedAt: number;
  handles: Record<string, string>;
}

/** Slack `subteam_created` / `subteam_updated` event payload */
interface SlackSubteamEvent {
  event_ts?: string;
  subteam?: { handle?: string; id?: string };
  type: "subteam_created" | "subteam_updated";
}

export class SlackAdapter implements Adapter<SlackThreadId, unknown> {
  readonly name = "slack";
  readonly userName: string;
  readonly supportsStreamMetadata: boolean;
  readonly supportsTurnCancellation: boolean;
  declare readonly runMessageTurn?: NonNullable<Adapter["runMessageTurn"]>;
  private readonly codeChannels?: SlackCodeChannels;
  private readonly codeRouting = new Map<string, Promise<void>>();

  /** Access Slack Code inside a message handler when code: true is configured. */
  get code(): SlackCode {
    if (!this.codeChannels) {
      throw new ValidationError("slack", "Enable Slack Code with code: true");
    }
    return this.codeChannels;
  }

  protected readonly _client: WebClient;
  private streamRepairClient?: WebClient;
  protected readonly tokenClientCache = new Map<string, WebClient>();
  private readonly userFetches = new Map<string, Promise<CachedUser | null>>();
  /** In-flight `usergroups.list` calls, keyed like the cached directory. */
  protected readonly usergroupFetches = new Map<
    string,
    Promise<CachedUsergroupDirectory>
  >();
  protected readonly slackApiUrl: string | undefined;
  protected readonly webClientOptions: SlackAdapterConfig["webClientOptions"];
  protected readonly fetch: SlackFetch;
  protected readonly configuredFileTransport: AttachmentTransport | undefined;
  protected readonly unfurlWaitMs: number;
  protected readonly signingSecret: string | undefined;
  protected readonly webhookVerifier:
    | ((request: Request, body: string) => unknown | Promise<unknown>)
    | undefined;
  protected readonly defaultBotTokenProvider:
    | (() => string | Promise<string>)
    | undefined;
  protected chat: ChatInstance | null = null;
  protected readonly logger: Logger;
  protected _botUserId: string | null = null;
  protected _botId: string | null = null; // Bot app ID (B_xxx) - different from user ID
  protected readonly formatConverter = new SlackFormatConverter();
  protected static readonly USER_CACHE_TTL_MS = 8 * 24 * 60 * 60 * 1000; // 8 days
  protected static readonly CHANNEL_CACHE_TTL_MS = 8 * 24 * 60 * 60 * 1000; // 8 days
  /** How long listed user group handles stay in state. Longer than the refresh age, so a failed refresh still has handles to keep. */
  protected static readonly USERGROUP_CACHE_TTL_MS = 8 * 24 * 60 * 60 * 1000; // 8 days
  /** How long listed user group handles are used before the list is fetched again. */
  protected static readonly USERGROUP_REFRESH_MS = 24 * 60 * 60 * 1000; // 24 hours
  /** Minimum wait before `usergroups.list` is called again for a group the last list did not return, or after a failed call. */
  protected static readonly USERGROUP_RETRY_MS = 5 * 60 * 1000; // 5 minutes
  protected static readonly REVERSE_INDEX_TTL_MS = 8 * 24 * 60 * 60 * 1000; // 8 days
  /** How long delivered event IDs are remembered for retry deduplication. Slack retries at ~1 min and ~5 min, and the opt-in Delayed Events feature redelivers hourly for up to 24 hours. */
  protected static readonly EVENT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

  /**
   * Cache of channel IDs known to be external/shared (Slack Connect).
   * Populated from `is_ext_shared_channel` in incoming webhook payloads.
   */
  private readonly _externalChannels = new Set<string>();

  // Socket mode support
  protected readonly appToken: string | undefined;
  protected readonly agentView: boolean;
  protected readonly sessionTitle: SlackSessionTitle;
  protected readonly suggestedPrompts?: SlackSuggestedPrompts;
  protected readonly loadingMessages?: string[];
  /** Normalized feedbackButtons config (`true` becomes `{}`). */
  protected readonly feedbackButtons?: SlackFeedbackButtonsOptions;
  private readonly footer: SlackAdapterConfig["footer"];
  protected readonly nativeStreaming: boolean;
  protected readonly streamSegmentMaxAgeMs: number;
  /**
   * Latched when the workspace rejects native streaming with an error that
   * won't heal (e.g. `unknown_method` on GovSlack) so later streams skip the
   * doomed native attempt and go straight to post-and-edit.
   */
  protected nativeStreamingBroken = false;
  protected readonly mode: SlackAdapterMode;
  protected readonly socketForwardingSecret: string | undefined;
  private socketClient: SocketModeClient | null = null;
  private socketShuttingDown = false;

  // Multi-workspace support
  protected readonly clientId: string | undefined;
  protected readonly clientSecret: string | undefined;
  protected readonly encryptionKey: Buffer | undefined;
  protected readonly installationKeyPrefix: string;
  protected readonly installationProvider: SlackAdapterConfig["installationProvider"];
  protected readonly requestContext = new AsyncLocalStorage<{
    token: string;
    botUserId?: string;
    isExtSharedChannel?: boolean;
    enterpriseId?: string;
    isEnterpriseInstall?: boolean;
    /** team_id (or enterprise_id for org-wide installs) the current request resolved its token from */
    installationId?: string;
    /** Workspace the current event occurred in — required as an explicit team_id on workspace-scoped API calls when using an org-wide token */
    teamId?: string;
    /** context_team_id from the incoming event, echoed back as client_context_team_id on channel-addressed calls (away-hosted shared channels) */
    contextTeamId?: string;
    /** Channel the context_team_id came from — the echo only applies to calls targeting that channel */
    contextChannel?: string;
  }>();

  /** Bot user ID (e.g., U_BOT_123) used for mention detection */
  get botUserId(): string | undefined {
    const ctx = this.requestContext.getStore();
    if (ctx?.botUserId) {
      return ctx.botUserId;
    }
    return this._botUserId || undefined;
  }

  /**
   * The installation ID and bot token the adapter is using in the current
   * handler or `withBotToken` call, without another lookup. In a Slack Connect
   * channel, this can differ from the sender's workspace.
   *
   * Returns `undefined` when no installation ID or bot token is in scope:
   * in webhook handlers of a single-workspace adapter, in `withBotToken`
   * without `installationId` or with an empty token, and in `onUninstalled`
   * handlers, where `event.conversationId` is the installation key.
   *
   * With the `queue`, `debounce`, or `burst` concurrency strategy, a queued
   * message is handled with the token of the delivery that holds the thread
   * lock.
   */
  get currentInstallation(): SlackInstallationContext | undefined {
    const ctx = this.requestContext.getStore();
    if (!(ctx?.installationId && ctx.token)) {
      return undefined;
    }
    return { installationId: ctx.installationId, botToken: ctx.token };
  }

  get isSocketMode(): boolean {
    return this.mode === "socket";
  }

  /**
   * Direct access to a [`WebClient`](https://github.com/slackapi/node-slack-sdk/tree/main/packages/web-api)
   * from `@slack/web-api` bound to the bot token for the current request
   * context (multi-workspace) or the configured default token
   * (single-workspace). Use for any Slack Web API call not covered by the
   * SDK's high-level methods — for example
   * `adapter.webClient.pins.add(...)` or
   * `adapter.webClient.usergroups.list(...)`.
   *
   * Resolution order:
   *   1. Token from the current `requestContext` (set during webhook
   *      handling, or by `withBotToken()`).
   *   2. The default bot token, when configured as a static string or
   *      synchronous resolver function.
   *
   * Throws `AuthenticationError` if neither is available — typical causes
   * are calling `.webClient` outside any webhook/`withBotToken()` context
   * in multi-workspace mode, or having configured `botToken` as an async
   * function. In the latter case wrap the work in
   * `adapter.withBotToken(token, () => adapter.webClient...)`.
   *
   * @example
   * ```ts
   * const slack = bot.getAdapter("slack").webClient;
   * await slack.pins.add({
   *   channel: "C123ABC",
   *   timestamp: "1234567890.123456",
   * });
   * ```
   */
  get webClient(): WebClient {
    const ctx = this.requestContext.getStore();
    if (ctx?.token) {
      return this.getClientForToken(ctx.token);
    }
    if (this.defaultBotTokenProvider) {
      const result = this.defaultBotTokenProvider();
      if (typeof result === "string") {
        return this.getClientForToken(result);
      }
      throw new AuthenticationError(
        "slack",
        "botToken is configured as an async resolver and cannot be resolved synchronously for `.webClient`. Wrap the work in `adapter.withBotToken(token, () => adapter.webClient...)` after awaiting the token."
      );
    }
    throw new AuthenticationError(
      "slack",
      "No bot token available. In multi-workspace mode, ensure the webhook is being processed or use `adapter.withBotToken(token, fn)` to bind a token explicitly."
    );
  }

  /**
   * @deprecated Use {@link SlackAdapter.webClient | `webClient`} instead.
   * This alias is preserved for backwards compatibility and will be
   * removed in a future major release.
   */
  get client(): WebClient {
    return this.webClient;
  }

  private clientOptions() {
    return {
      ...this.webClientOptions,
      ...(this.webClientOptions?.headers
        ? { headers: { ...this.webClientOptions.headers } }
        : {}),
      ...(this.slackApiUrl ? { slackApiUrl: this.slackApiUrl } : {}),
    };
  }

  // The Slack SDK pauses the whole client's queue on a 429, even with zero
  // retries. Keep repairs off the queue that delivers the rest of the reply.
  private getStreamRepairClient(): WebClient {
    const timeout = this.webClientOptions?.timeout ?? 0;
    this.streamRepairClient ??= new WebClient(undefined, {
      ...this.clientOptions(),
      rejectRateLimitedCalls: true,
      retryConfig: { retries: 0 },
      timeout:
        timeout > 0
          ? Math.min(timeout, STREAM_REPAIR_TIMEOUT_MS)
          : STREAM_REPAIR_TIMEOUT_MS,
    });
    return this.streamRepairClient;
  }

  private getClientForToken(token: string): WebClient {
    let client = this.tokenClientCache.get(token);
    if (!client) {
      client = new WebClient(token, this.clientOptions());
      this.tokenClientCache.set(token, client);
    }
    return client;
  }

  constructor(config: SlackAdapterConfig = {}) {
    const unfurlWaitMs = config.unfurlWaitMs;
    if (
      unfurlWaitMs !== undefined &&
      (!Number.isFinite(unfurlWaitMs) || unfurlWaitMs < 0)
    ) {
      throw new ValidationError(
        "slack",
        "unfurlWaitMs must be a finite, nonnegative number."
      );
    }
    this.unfurlWaitMs = unfurlWaitMs ?? DEFAULT_UNFURL_WAIT_MS;

    const webhookVerifier = config.webhookVerifier;
    // webhookVerifier takes precedence over signingSecret (config) and the
    // SLACK_SIGNING_SECRET env var. When the caller wires up a verifier we
    // ignore both so an env-configured deployment can't silently shadow it.
    const signingSecret = webhookVerifier
      ? undefined
      : (config.signingSecret ?? process.env.SLACK_SIGNING_SECRET);
    if (
      !(signingSecret || webhookVerifier) &&
      (config.mode ?? "webhook") === "webhook"
    ) {
      throw new ValidationError(
        "slack",
        "signingSecret or webhookVerifier is required for webhook mode. Set SLACK_SIGNING_SECRET, provide signingSecret in config, or provide a webhookVerifier."
      );
    }

    // Auth fields (botToken, clientId, clientSecret) are modal: botToken's
    // presence selects single-workspace mode, its absence selects multi-workspace
    // (per-team token lookup via installations). Only fall back to env vars
    // in zero-config mode (no config fields provided at all).
    const zeroConfig = !(
      config.signingSecret ||
      config.botToken ||
      config.clientId ||
      config.clientSecret
    );

    const botTokenConfig =
      config.botToken ?? (zeroConfig ? process.env.SLACK_BOT_TOKEN : undefined);
    const botTokenProvider = normalizeBotTokenProvider(botTokenConfig);

    this.slackApiUrl = config.apiUrl ?? process.env.SLACK_API_URL;
    this.webClientOptions = config.webClientOptions;
    // Resolve the global lazily so a fetch installed after construction (or
    // a test stub) is still honored at request time.
    this.fetch = config.fetch ?? ((...args) => globalThis.fetch(...args));
    this.configuredFileTransport = config.fileTransport;
    // WebClient token argument is only a fallback; every API call below routes
    // through withToken() which resolves the current provider per-call.
    this._client = new WebClient(undefined, this.clientOptions());
    // webhookVerifier takes precedence; signingSecret is only used when no
    // verifier is configured.
    this.signingSecret = signingSecret;
    this.webhookVerifier = webhookVerifier;
    this.defaultBotTokenProvider = botTokenProvider;
    this.logger = config.logger ?? new ConsoleLogger("info").child("slack");
    this.userName = config.userName || "bot";
    this._botUserId = config.botUserId || null;

    this.appToken = config.appToken;
    this.agentView = config.agentView ?? false;
    this.supportsTurnCancellation = this.agentView || config.code === true;
    if (config.code) {
      this.codeChannels = new SlackCodeChannels({
        adapter: this,
        chat: () => {
          if (!this.chat) {
            throw new ValidationError(
              "slack",
              "Initialize Chat before using Slack Code"
            );
          }
          return this.chat;
        },
        logger: this.logger,
        activate: async (channel, threadTs) => {
          if (!threadTs || this.agentView) {
            await this.sendSessionStatus(channel, threadTs, "active");
          }
        },
        info: async (channel) => {
          try {
            const result = await this._client.conversations.info(
              await this.withToken({ channel })
            );
            return result.channel;
          } catch (error) {
            this.handleSlackError(error);
          }
        },
        call: async (method, args, signal) => {
          const payload = await this.withWriteToken(args);
          signal.throwIfAborted();
          try {
            return await this._client.apiCall(method, payload);
          } catch (error) {
            this.handleSlackError(error);
          }
        },
      });
      this.runMessageTurn = this.codeChannels.run.bind(this.codeChannels);
    }
    this.sessionTitle = config.sessionTitle ?? this.agentView;
    this.suggestedPrompts = config.suggestedPrompts;
    this.loadingMessages = config.loadingMessages;
    this.nativeStreaming = config.nativeStreaming ?? true;
    // Zero, negative, and NaN would make every flush rotate; Infinity means
    // never rotate.
    const segmentMaxAge = config.streamSegmentMaxAgeMs;
    this.streamSegmentMaxAgeMs =
      segmentMaxAge !== undefined && segmentMaxAge > 0
        ? segmentMaxAge
        : DEFAULT_STREAM_SEGMENT_MAX_AGE_MS;
    this.footer = config.footer;
    this.supportsStreamMetadata = Boolean(config.footer);
    if (config.feedbackButtons) {
      this.feedbackButtons =
        config.feedbackButtons === true ? {} : config.feedbackButtons;
    }
    this.mode = config.mode ?? "webhook";
    this.socketForwardingSecret =
      config.socketForwardingSecret ?? config.appToken;

    this.clientId =
      config.clientId ?? (zeroConfig ? process.env.SLACK_CLIENT_ID : undefined);
    this.clientSecret =
      config.clientSecret ??
      (zeroConfig ? process.env.SLACK_CLIENT_SECRET : undefined);
    this.installationKeyPrefix =
      config.installationKeyPrefix ?? "slack:installation";

    const encryptionKey =
      config.encryptionKey ?? process.env.SLACK_ENCRYPTION_KEY;
    if (encryptionKey) {
      this.encryptionKey = decodeKey(encryptionKey);
    }

    this.installationProvider = config.installationProvider;
  }

  /**
   * Get the current bot token for API calls.
   * Checks request context (multi-workspace) → default token provider
   * (single-workspace) → throws.
   */
  protected async getToken(): Promise<string> {
    const ctx = this.requestContext.getStore();
    if (ctx?.token) {
      return ctx.token;
    }
    if (this.defaultBotTokenProvider) {
      return await this.defaultBotTokenProvider();
    }
    throw new AuthenticationError(
      "slack",
      "No bot token available. In multi-workspace mode, ensure the webhook is being processed."
    );
  }

  getConcurrencyScope(): string | undefined {
    if (this.defaultBotTokenProvider) {
      return undefined;
    }
    const context = this.requestContext.getStore();
    if (context?.installationId) {
      return JSON.stringify(["installation", context.installationId]);
    }
    if (context?.token) {
      return JSON.stringify([
        "token",
        createHash("sha256").update(context.token).digest("hex"),
      ]);
    }
    throw new AuthenticationError(
      "slack",
      "No installation context available. Process a verified webhook or use withBotToken with installationId before handling messages or cancelling turns."
    );
  }

  /**
   * Add the current token to API call options.
   * Workaround for Slack WebClient types not including `token` in per-method args.
   *
   * For Enterprise Grid org-wide installs the token spans every workspace in
   * the org, so workspace-scoped Web API methods (conversations.list,
   * users.list, usergroups.*, …) require an explicit `team_id`. Slack
   * documents always passing it to those methods as safe, because a
   * workspace-level token ignores it. Slack doesn't document the field for
   * other methods, which also receive it here.
   *
   * When the incoming event carried a `context_team_id` (shared channels
   * hosted on an "away" workspace), it is echoed back as
   * `client_context_team_id` on channel-addressed calls, per Slack's
   * Enterprise Grid guidance.
   */
  protected async withToken<
    // biome-ignore lint/suspicious/noExplicitAny: Slack types don't include token in method args
    T extends Record<string, any>,
  >(options: T): Promise<T & { token: string }> {
    const ctx = this.requestContext.getStore();
    const extras: Record<string, unknown> = {};
    if (
      ctx?.isEnterpriseInstall &&
      ctx.teamId &&
      options.team_id === undefined
    ) {
      extras.team_id = ctx.teamId;
    }
    if (
      ctx?.contextTeamId &&
      options.channel !== undefined &&
      options.channel === ctx.contextChannel &&
      options.client_context_team_id === undefined
    ) {
      extras.client_context_team_id = ctx.contextTeamId;
    }
    return { ...options, ...extras, token: await this.getToken() };
  }

  /**
   * Handler output to a code channel ends once its turn is stopped. Adapter
   * reads and cleanup such as removing a reaction stay available. Session
   * calls all end with the turn, including `listViews()`.
   */
  private assertCodeTurnRunning(channel: string): void {
    this.codeChannels?.assertRunning(channel);
  }

  /**
   * `withToken` for a write. Stop can arrive while the token resolves, so the
   * turn is checked again before the caller sends anything.
   */
  private async withWriteToken<T extends Record<string, unknown>>(
    options: T
  ): Promise<T & { token: string }> {
    const payload = await this.withToken(options);
    const channel = options.channel ?? options.channel_id;
    if (typeof channel === "string") {
      this.assertCodeTurnRunning(channel);
    }
    return payload;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;

    // Only fetch bot user ID in single-workspace mode (when default token is available)
    if (this.defaultBotTokenProvider && !this._botUserId) {
      try {
        const authResult = await this._client.auth.test(
          await this.withToken({})
        );
        this._botUserId = authResult.user_id as string;
        this._botId = (authResult.bot_id as string) || null;
        if (authResult.user) {
          (this as { userName: string }).userName = authResult.user as string;
        }
        this.logger.info("Slack auth completed", {
          botUserId: this._botUserId,
          botId: this._botId,
        });
      } catch (error) {
        this.logger.warn("Could not fetch bot user ID", { error });
      }
    }

    if (!this.defaultBotTokenProvider) {
      this.logger.info("Slack adapter initialized in multi-workspace mode");
    }

    if (this.mode === "socket") {
      await this.startSocketMode();
    }
  }

  // ===========================================================================
  // Multi-workspace installation management
  // ===========================================================================

  protected installationKey(teamId: string): string {
    return `${this.installationKeyPrefix}:${teamId}`;
  }

  /**
   * Save a Slack workspace installation.
   * Call this from your OAuth callback route after a successful installation.
   */
  async setInstallation(
    teamId: string,
    installation: SlackInstallation
  ): Promise<void> {
    if (!this.chat) {
      throw new ValidationError(
        "slack",
        "Adapter not initialized. Ensure chat.initialize() has been called first."
      );
    }

    const state = this.chat.getState();
    const key = this.installationKey(teamId);

    const dataToStore = this.encryptionKey
      ? {
          ...installation,
          botToken: encryptToken(installation.botToken, this.encryptionKey),
        }
      : installation;

    await state.set(key, dataToStore);
    this.logger.info("Slack installation saved", {
      teamId,
      teamName: installation.teamName,
    });
  }

  /**
   * Retrieve a Slack workspace installation.
   */
  async getInstallation(teamId: string): Promise<SlackInstallation | null> {
    if (!this.chat) {
      throw new ValidationError(
        "slack",
        "Adapter not initialized. Ensure chat.initialize() has been called first."
      );
    }

    const state = this.chat.getState();
    const key = this.installationKey(teamId);
    const stored = await state.get<
      | SlackInstallation
      | (Omit<SlackInstallation, "botToken"> & {
          botToken: EncryptedTokenData;
        })
    >(key);

    if (!stored) {
      return null;
    }

    if (this.encryptionKey && isEncryptedTokenData(stored.botToken)) {
      return {
        ...stored,
        botToken: decryptToken(
          stored.botToken as EncryptedTokenData,
          this.encryptionKey
        ),
      };
    }

    return stored as SlackInstallation;
  }

  /**
   * Handle the Slack OAuth V2 callback.
   * Accepts the incoming request, extracts the authorization code,
   * exchanges it for tokens, and saves the installation.
   *
   * For Enterprise Grid org-wide installs (`is_enterprise_install`), Slack
   * returns `team: null` and the installation is keyed by the enterprise ID
   * instead — the returned `teamId` is always the storage key, so it can be
   * passed back to `getInstallation` / `deleteInstallation` for both install
   * types.
   */
  async handleOAuthCallback(
    request: Request,
    options?: SlackOAuthCallbackOptions
  ): Promise<{
    teamId: string;
    enterpriseId?: string;
    isEnterpriseInstall: boolean;
    installation: SlackInstallation;
  }> {
    if (!(this.clientId && this.clientSecret)) {
      throw new ValidationError(
        "slack",
        "clientId and clientSecret are required for OAuth. Pass them in createSlackAdapter()."
      );
    }

    const url = new URL(request.url);
    const code = url.searchParams.get("code");
    if (!code) {
      throw new ValidationError(
        "slack",
        "Missing 'code' query parameter in OAuth callback request."
      );
    }

    const redirectUri =
      options?.redirectUri ?? url.searchParams.get("redirect_uri") ?? undefined;

    const result = await this._client.oauth.v2.access({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code,
      ...(redirectUri ? { redirect_uri: redirectUri } : {}),
    });

    // Org-wide installs return `team: null` and identify the org via
    // `enterprise.id` — key the installation by whichever ID webhook
    // token resolution will later look up (see resolveTokenForTeam).
    const isEnterpriseInstall = Boolean(result.is_enterprise_install);
    const enterpriseId = result.enterprise?.id;
    const installationId = isEnterpriseInstall ? enterpriseId : result.team?.id;

    if (!(result.ok && result.access_token && installationId)) {
      const missing = isEnterpriseInstall
        ? "missing access_token or enterprise.id"
        : "missing access_token or team.id";
      throw new AuthenticationError(
        "slack",
        `Slack OAuth failed: ${result.error || missing}`
      );
    }

    const installation: SlackInstallation = {
      botToken: result.access_token,
      botUserId: result.bot_user_id,
      teamName: result.team?.name ?? result.enterprise?.name,
      ...(enterpriseId ? { enterpriseId } : {}),
      ...(isEnterpriseInstall ? { isEnterpriseInstall } : {}),
    };

    await this.setInstallation(installationId, installation);

    return {
      teamId: installationId,
      enterpriseId,
      isEnterpriseInstall,
      installation,
    };
  }

  /**
   * Remove a Slack workspace installation.
   */
  async deleteInstallation(teamId: string): Promise<void> {
    if (!this.chat) {
      throw new ValidationError(
        "slack",
        "Adapter not initialized. Ensure chat.initialize() has been called first."
      );
    }

    const state = this.chat.getState();
    await state.delete(this.installationKey(teamId));
    this.logger.info("Slack installation deleted", { teamId });
  }

  /**
   * Run a function with a specific bot token in context.
   * Use this for operations outside webhook handling (cron jobs, workflows).
   *
   * In multi-workspace deployments, pass `installationId` (the `team_id`, or
   * `enterprise_id` for org-wide installs — the same key the installation was
   * stored under) so per-user caches (profile cache and display-name mention
   * index) are scoped to that installation. Without it these fall back to the
   * unscoped global key, which can bleed one tenant's cached profiles and
   * mention resolution into another when the same process posts for multiple
   * workspaces.
   *
   * Also pass `botUserId` (the installation's `botUserId`) in multi-workspace
   * deployments. The adapter has no fixed bot user ID in that mode, so without
   * it `adapter.botUserId` is `undefined` inside `fn` and the bot's own
   * messages are parsed with `author.isMe: false`. When provided, it takes
   * precedence over the adapter's configured or `auth.test` bot user ID. It is
   * never inherited from an outer `withBotToken` call.
   */
  withBotToken<T>(
    token: string,
    fn: () => T,
    options?: { installationId?: string; botUserId?: string }
  ): T {
    return this.requestContext.run(
      {
        token,
        installationId: options?.installationId,
        botUserId: options?.botUserId,
      },
      fn
    );
  }

  // ===========================================================================
  // Private helpers
  // ===========================================================================

  /**
   * Resolve the bot token for an installation from the external provider or state adapter.
   * @param installationId - team_id or enterprise_id depending on install type
   * @param isEnterpriseInstall - true if this is an Enterprise Grid org-wide install
   * @param options.logMiss - set to false when the caller has another ID to try
   * @param options.throwOnError - rethrow a failed lookup instead of returning
   *   `null`, so the caller can tell it apart from a missing installation
   */
  protected async resolveTokenForTeam(
    installationId: string,
    isEnterpriseInstall = false,
    options?: { logMiss?: boolean; throwOnError?: boolean }
  ): Promise<{ token: string; botUserId?: string } | null> {
    const logMiss = options?.logMiss ?? true;
    try {
      // Check external installation provider first (e.g., Vercel Connect)
      if (this.installationProvider) {
        const installation = await this.installationProvider.getInstallation(
          installationId,
          isEnterpriseInstall
        );
        if (installation) {
          return {
            token: installation.botToken,
            botUserId: installation.botUserId,
          };
        }
        if (logMiss) {
          this.logger.warn("No installation found from provider", {
            installationId,
            isEnterpriseInstall,
          });
        }
        return null;
      }
      // Fall back to internal state adapter
      const installation = await this.getInstallation(installationId);
      if (installation) {
        return {
          token: installation.botToken,
          botUserId: installation.botUserId,
        };
      }
      if (logMiss) {
        this.logger.warn("No installation found for team", {
          installationId,
          isEnterpriseInstall,
        });
      }
      return null;
    } catch (error) {
      this.logger.error("Failed to resolve token for team", {
        installationId,
        isEnterpriseInstall,
        error,
      });
      if (options?.throwOnError) {
        throw error;
      }
      return null;
    }
  }

  /**
   * Extract installation info from an interactive payload (form-urlencoded).
   * For Enterprise Grid org-wide installs, returns enterprise_id. Otherwise
   * returns `view.app_installed_team_id` for modal submits and closes when it
   * holds a workspace ID, and team_id for everything else.
   */
  protected extractInstallationFromInteractive(
    body: string
  ): SlackInteractiveInstallation | null {
    try {
      const params = new URLSearchParams(body);
      const payloadStr = params.get("payload");
      if (!payloadStr) {
        return null;
      }
      return this.extractInstallationFromInteractivePayload(
        JSON.parse(payloadStr)
      );
    } catch {
      return null;
    }
  }

  /**
   * Extract installation info from an already-parsed interactive payload
   * (socket mode delivers these as objects rather than form-urlencoded).
   */
  protected extractInstallationFromInteractivePayload(
    payload: Record<string, unknown>
  ): SlackInteractiveInstallation | null {
    const isEnterpriseInstall =
      payload.is_enterprise_install === true ||
      payload.is_enterprise_install === "true";
    const enterprise = payload.enterprise as { id?: string } | null | undefined;
    const team = payload.team as { id?: string } | null | undefined;
    const enterpriseId: string | undefined =
      enterprise?.id ||
      (payload.enterprise_id as string | null | undefined) ||
      undefined;
    const teamId: string | undefined =
      team?.id || (payload.team_id as string | null | undefined) || undefined;
    if (isEnterpriseInstall) {
      return enterpriseId
        ? {
            installationId: enterpriseId,
            isEnterpriseInstall,
            enterpriseId,
            teamId,
          }
        : null;
    }

    // A modal opened from a Slack Connect channel can be submitted from another
    // workspace. `team` then names the submitter's workspace, and
    // `view.app_installed_team_id` the workspace the app is installed on.
    // Slack doesn't document that field, so only a workspace ID is taken from
    // it, and `team` stays as the fallback.
    const view = payload.view as
      | { app_installed_team_id?: unknown }
      | null
      | undefined;
    const viewInstalledTeamId =
      VIEW_LIFECYCLE_PAYLOAD_TYPES.has(String(payload.type)) &&
      typeof view?.app_installed_team_id === "string" &&
      SLACK_WORKSPACE_ID_PATTERN.test(view.app_installed_team_id)
        ? view.app_installed_team_id
        : undefined;
    const installationId = viewInstalledTeamId ?? teamId;
    if (!installationId) {
      return null;
    }
    return {
      installationId,
      isEnterpriseInstall,
      enterpriseId,
      teamId,
      ...(teamId && teamId !== installationId
        ? { fallbackInstallationId: teamId }
        : {}),
    };
  }

  /**
   * Resolve the multi-workspace request context for an interactive payload.
   * Shared by the HTTP webhook path and the socket-mode path. Returns `null`
   * when no installation is found or a lookup fails.
   */
  protected async resolveInteractiveRequestContext(
    installation: SlackInteractiveInstallation
  ): Promise<{
    token: string;
    botUserId?: string;
    enterpriseId?: string;
    isEnterpriseInstall: boolean;
    installationId: string;
    teamId?: string;
  } | null> {
    const {
      enterpriseId,
      fallbackInstallationId,
      isEnterpriseInstall,
      teamId,
    } = installation;
    if (!fallbackInstallationId) {
      const resolved = await this.resolveTokenForTeam(
        installation.installationId,
        isEnterpriseInstall
      );
      return (
        resolved && {
          ...resolved,
          enterpriseId,
          isEnterpriseInstall,
          installationId: installation.installationId,
          teamId,
        }
      );
    }

    // Only a missing installation moves on to the fallback. A failed lookup
    // says nothing about which workspace the app is installed on.
    try {
      for (const installationId of [
        installation.installationId,
        fallbackInstallationId,
      ]) {
        const resolved = await this.resolveTokenForTeam(
          installationId,
          isEnterpriseInstall,
          { logMiss: false, throwOnError: true }
        );
        if (resolved) {
          return {
            ...resolved,
            enterpriseId,
            isEnterpriseInstall,
            installationId,
            teamId,
          };
        }
      }
    } catch {
      return null;
    }
    this.logger.warn("No installation found for interactive payload", {
      installationId: installation.installationId,
      fallbackInstallationId,
      isEnterpriseInstall,
    });
    return null;
  }

  /**
   * Extract installation info from an event_callback envelope.
   * For Enterprise Grid org-wide installs, returns enterprise_id; otherwise team_id.
   */
  protected extractInstallationFromEvent(payload: SlackWebhookPayload): {
    installationId: string;
    isEnterpriseInstall: boolean;
    enterpriseId?: string;
    teamId?: string;
  } | null {
    // Prefer authorizations[0] — Slack documents it as the authoritative
    // installation identity for the event; the top-level fields can name a
    // different (e.g. Slack Connect-ed) workspace. Fall back to top-level
    // for payloads that omit authorizations (some event types, forwarded
    // socket events from older listeners).
    const auth = payload.authorizations?.[0];
    const isEnterpriseInstall = Boolean(
      auth?.is_enterprise_install ?? payload.is_enterprise_install
    );
    const enterpriseId =
      (auth?.enterprise_id || payload.enterprise_id) ?? undefined;
    const teamId = (auth?.team_id || payload.team_id) ?? undefined;
    const installationId = isEnterpriseInstall ? enterpriseId : teamId;
    if (!installationId) {
      return null;
    }
    return { installationId, isEnterpriseInstall, enterpriseId, teamId };
  }

  /**
   * Resolve the multi-workspace request context for an event_callback
   * payload. Shared by the HTTP webhook path and the socket-mode path so
   * both resolve per-installation tokens the same way.
   *
   * Returns:
   * - the resolved context to run the event under,
   * - `"not-applicable"` when no resolution is needed (single-workspace
   *   mode, a token lifecycle event, or the payload carries no installation ID) —
   *   process without a request context,
   * - `"unresolved"` when an installation ID was present but no
   *   installation was found — drop the event.
   */
  protected async resolveEventRequestContext(
    payload: SlackWebhookPayload
  ): Promise<
    | {
        token: string;
        botUserId?: string;
        enterpriseId?: string;
        isEnterpriseInstall: boolean;
        installationId: string;
        teamId?: string;
        contextTeamId?: string;
        contextChannel?: string;
      }
    | "not-applicable"
    | "unresolved"
  > {
    if (this.defaultBotTokenProvider || payload.type !== "event_callback") {
      return "not-applicable";
    }
    if (TOKEN_LIFECYCLE_EVENT_TYPES.has(payload.event?.type ?? "")) {
      return "not-applicable";
    }

    const installation = this.extractInstallationFromEvent(payload);
    if (!installation) {
      return "not-applicable";
    }
    const { enterpriseId, installationId, isEnterpriseInstall, teamId } =
      installation;

    const ctx = await this.resolveTokenForTeam(
      installationId,
      isEnterpriseInstall
    );
    if (!ctx) {
      this.logger.warn("Could not resolve token for installation", {
        installationId,
        isEnterpriseInstall,
      });
      return "unresolved";
    }

    const event = payload.event as { channel?: string } | undefined;
    return {
      ...ctx,
      enterpriseId,
      isEnterpriseInstall,
      installationId,
      teamId,
      // context_team_id is an envelope top-level field, not inside `event`.
      contextTeamId: payload.context_team_id,
      contextChannel: event?.channel,
    };
  }

  /**
   * Scope prefix for installation-owned cache keys. In multi-workspace
   * deployments user profiles, display-name indexes, and channel names must
   * not be shared across installations. Single-workspace mode (and code
   * running outside a webhook context) uses the unscoped key.
   */
  protected installationCacheScope(): string {
    const installationId = this.requestContext.getStore()?.installationId;
    return installationId ? `${installationId}:` : "";
  }

  protected unfurlCacheKey(channelId: string, messageTs: string): string {
    return `slack:unfurls:${this.installationCacheScope()}${channelId}:${messageTs}`;
  }

  /**
   * Look up user info from Slack API with caching via state adapter.
   * Returns null when the API call fails.
   */
  protected async lookupUser(userId: string): Promise<CachedUser | null> {
    const cacheKey = `slack:user:${this.installationCacheScope()}${userId}`;
    // An explicit token without an installation ID may belong to another workspace.
    const context = this.requestContext.getStore();
    if (context && !context.installationId) {
      return this.loadUser(userId, cacheKey);
    }

    const pending = this.userFetches.get(cacheKey);
    if (pending) {
      return pending;
    }

    // A user_change can invalidate this lookup and start a replacement.
    const isCurrent = (): boolean =>
      this.userFetches.get(cacheKey) === fetching;
    const fetching = this.loadUser(userId, cacheKey, isCurrent);
    this.userFetches.set(cacheKey, fetching);
    try {
      return await fetching;
    } finally {
      if (isCurrent()) {
        this.userFetches.delete(cacheKey);
      }
    }
  }

  private async loadUser(
    userId: string,
    cacheKey: string,
    isCurrent?: () => boolean
  ): Promise<CachedUser | null> {
    // Check cache first (via state adapter for serverless compatibility)
    if (this.chat) {
      const cached = await this.chat.getState().get<CachedUser>(cacheKey);
      if (cached) {
        return cached;
      }
    }

    try {
      const result = await this._client.users.info(
        await this.withToken({ user: userId })
      );
      const user = result.user as {
        is_bot?: boolean;
        name?: string;
        profile?: {
          display_name?: string;
          email?: string;
          image_192?: string;
          real_name?: string;
        };
        real_name?: string;
      };

      // Slack user naming: profile.display_name > profile.real_name > real_name > name > userId
      const displayName =
        user?.profile?.display_name ||
        user?.profile?.real_name ||
        user?.real_name ||
        user?.name ||
        userId;
      const realName =
        user?.real_name || user?.profile?.real_name || displayName;

      const cached: CachedUser = {
        avatarUrl: user?.profile?.image_192,
        displayName,
        email: user?.profile?.email,
        isBot: user?.is_bot,
        realName,
      };

      if (this.chat && (!isCurrent || isCurrent())) {
        await this.chat
          .getState()
          .set<CachedUser>(cacheKey, cached, SlackAdapter.USER_CACHE_TTL_MS);

        // Build reverse index: display name → user IDs (skip if already present)
        const normalizedName = displayName.toLowerCase();
        const reverseKey = `slack:user-by-name:${this.installationCacheScope()}${normalizedName}`;
        const existing = await this.chat.getState().getList<string>(reverseKey);
        if (!existing.includes(userId)) {
          await this.chat.getState().appendToList(reverseKey, userId, {
            maxLength: 50,
            ttlMs: SlackAdapter.REVERSE_INDEX_TTL_MS,
          });
        }
      }

      this.logger.debug("Fetched user info", {
        userId,
        displayName,
        realName,
      });
      return cached;
    } catch (error) {
      this.logger.warn("Could not fetch user info", { userId, error });
      return null;
    }
  }

  /**
   * Look up channel name from Slack API with caching via state adapter.
   * Returns channel name, or falls back to channel ID.
   */
  protected async lookupChannel(channelId: string): Promise<string> {
    const cacheKey = `slack:channel:${this.installationCacheScope()}${channelId}`;

    // Check cache first (via state adapter for serverless compatibility)
    if (this.chat) {
      const cached = await this.chat.getState().get<CachedChannel>(cacheKey);
      if (cached) {
        return cached.name;
      }
    }

    try {
      const result = await this._client.conversations.info(
        await this.withToken({ channel: channelId })
      );
      const name =
        (result.channel as { name?: string } | undefined)?.name || channelId;

      // Cache the result via state adapter
      if (this.chat) {
        await this.chat
          .getState()
          .set<CachedChannel>(
            cacheKey,
            { name },
            SlackAdapter.CHANNEL_CACHE_TTL_MS
          );
      }

      this.logger.debug("Fetched channel info", { channelId, name });
      return name;
    } catch (error) {
      this.logger.warn("Could not fetch channel info", { channelId, error });
      // Fall back to channel ID
      return channelId;
    }
  }

  /**
   * Cache key for the user group directory. Org-wide installs add the
   * workspace, because `usergroups.list` returns one workspace's groups.
   */
  protected usergroupDirectoryKey(): string {
    const ctx = this.requestContext.getStore();
    return [
      "slack:usergroups",
      ctx?.installationId,
      ctx?.isEnterpriseInstall ? ctx.teamId : undefined,
    ]
      .filter(Boolean)
      .join(":");
  }

  /**
   * Look up user group handles from Slack API with caching via state adapter.
   * Slack has no single-group lookup, so one `usergroups.list` call serves
   * every group in the workspace and is stored as one directory entry.
   * Returns the handle for each resolved ID; IDs the list does not return
   * are absent.
   */
  protected async lookupUsergroups(
    usergroupIds: Iterable<string>
  ): Promise<Map<string, string>> {
    const ids = [...usergroupIds];
    if (ids.length === 0) {
      return new Map();
    }
    const cacheKey = this.usergroupDirectoryKey();

    // Check cache first (via state adapter for serverless compatibility)
    let directory = this.chat
      ? await this.chat.getState().get<CachedUsergroupDirectory>(cacheKey)
      : null;

    const now = Date.now();
    const cachedHandles = directory?.handles;
    const expired =
      !directory ||
      now - directory.fetchedAt >= SlackAdapter.USERGROUP_REFRESH_MS;
    const missing =
      !cachedHandles || ids.some((id) => !Object.hasOwn(cachedHandles, id));
    const lastAttempt = directory
      ? Math.max(directory.fetchedAt, directory.failedAt ?? 0)
      : 0;
    if (
      (expired || missing) &&
      now - lastAttempt >= SlackAdapter.USERGROUP_RETRY_MS
    ) {
      directory = await this.fetchUsergroupDirectory(cacheKey, directory);
    }

    const handles = new Map<string, string>();
    for (const id of ids) {
      if (directory && Object.hasOwn(directory.handles, id)) {
        handles.set(id, directory.handles[id]);
      }
    }
    return handles;
  }

  /**
   * List the workspace's user groups and cache their handles. Concurrent
   * callers for the same directory share one `usergroups.list` call. A
   * failed call keeps the handles already cached and records the failure.
   */
  protected fetchUsergroupDirectory(
    cacheKey: string,
    previous: CachedUsergroupDirectory | null
  ): Promise<CachedUsergroupDirectory> {
    const pending = this.usergroupFetches.get(cacheKey);
    if (pending) {
      return pending;
    }

    const fetchDirectory = async (): Promise<CachedUsergroupDirectory> => {
      let directory: CachedUsergroupDirectory;
      try {
        const result = await this._client.usergroups.list(
          await this.withToken({ include_disabled: true, include_users: false })
        );
        const handles: Record<string, string> = {};
        for (const group of result.usergroups ?? []) {
          if (group.id && group.handle) {
            handles[group.id] = group.handle;
          }
        }
        directory = { fetchedAt: Date.now(), handles };
        this.logger.debug("Fetched user group handles", {
          count: Object.keys(handles).length,
        });
      } catch (error) {
        this.logger.warn("Could not fetch user group handles", { error });
        directory = {
          failedAt: Date.now(),
          fetchedAt: previous?.fetchedAt ?? 0,
          handles: previous?.handles ?? {},
        };
      }

      // Dropped by handleSubteamChange while in flight: the result may
      // predate the change, so it is returned but not cached.
      if (this.chat && this.usergroupFetches.get(cacheKey) === fetching) {
        try {
          await this.chat
            .getState()
            .set<CachedUsergroupDirectory>(
              cacheKey,
              directory,
              SlackAdapter.USERGROUP_CACHE_TTL_MS
            );
        } catch (error) {
          this.logger.warn("Could not cache user group handles", { error });
        }
      }
      return directory;
    };

    const fetching = fetchDirectory();
    this.usergroupFetches.set(cacheKey, fetching);
    const release = () => {
      if (this.usergroupFetches.get(cacheKey) === fetching) {
        this.usergroupFetches.delete(cacheKey);
      }
    };
    fetching.then(release, release);
    return fetching;
  }

  async getUser(userId: string): Promise<UserInfo | null> {
    try {
      const cached = await this.lookupUser(userId);
      if (!cached) {
        return null;
      }
      return {
        avatarUrl: cached.avatarUrl,
        email: cached.email,
        fullName: cached.realName,
        isBot: cached.isBot ?? false,
        userId,
        userName: cached.displayName,
      };
    } catch {
      return null;
    }
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    // Check for forwarded socket mode events (from external socket listener)
    const socketToken = request.headers.get("x-slack-socket-token");
    if (socketToken) {
      if (
        !(
          this.socketForwardingSecret &&
          timingSafeStringEqual(socketToken, this.socketForwardingSecret)
        )
      ) {
        this.logger.warn("Invalid socket forwarding token");
        return new Response("Invalid socket token", { status: 401 });
      }
      this.logger.info("Slack forwarded socket event received");
      let parsed: unknown;
      try {
        parsed = JSON.parse(await request.text());
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      const event = parsed as Partial<SlackForwardedSocketEvent> | null;
      if (
        !event ||
        typeof event.body !== "object" ||
        event.body === null ||
        typeof event.eventType !== "string"
      ) {
        return new Response("Invalid socket event", { status: 400 });
      }
      try {
        const noopAck = async () => {};
        await this.routeSocketEvent(
          event.body,
          event.eventType,
          noopAck,
          options,
          event.retryNum
        );
      } catch (error) {
        this.logger.error("Error routing forwarded socket event", {
          type: event.eventType,
          error,
        });
        return new Response("Failed to route socket event", { status: 500 });
      }
      return new Response("ok", { status: 200 });
    }

    if (this.mode === "socket") {
      return new Response("Webhooks are disabled in socket mode", {
        status: 405,
      });
    }

    let body: string;
    try {
      body = await verifySlackRequest(request, {
        signingSecret: this.signingSecret,
        webhookVerifier: this.webhookVerifier,
      });
    } catch (error) {
      this.logger.warn("Webhook verifier rejected request", { error });
      return new Response("Invalid signature", { status: 401 });
    }
    this.logger.debug("Slack webhook received", {
      bodyLength: Buffer.byteLength(body),
    });

    // Check if this is a form-urlencoded payload
    const contentType = request.headers.get("content-type") || "";
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(body);
      if (params.has("command") && !params.has("payload")) {
        return this.runSlashCommand(params, options);
      }
      // In multi-workspace mode, resolve token before processing interactive payloads
      if (!this.defaultBotTokenProvider) {
        const installation = this.extractInstallationFromInteractive(body);
        const context = installation
          ? await this.resolveInteractiveRequestContext(installation)
          : null;
        if (context) {
          return this.requestContext.run(context, () =>
            this.handleInteractivePayload(body, options)
          );
        }
        this.logger.warn("Could not resolve token for interactive payload");
        return new Response("", { status: 200 });
      }
      return this.handleInteractivePayload(body, options);
    }

    // Parse the JSON payload
    let payload: SlackWebhookPayload;
    try {
      payload = JSON.parse(body);
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    // Handle URL verification challenge (signature already verified above)
    if (payload.type === "url_verification" && payload.challenge) {
      return Response.json({ challenge: payload.challenge });
    }

    // Drop redeliveries of events that were already dispatched
    const retryNum = Number(request.headers.get("x-slack-retry-num") ?? "0");
    if (await this.isDuplicateEventDelivery(payload, retryNum)) {
      return new Response("ok", { status: 200 });
    }

    // In multi-workspace mode, resolve token before processing events
    const resolved = await this.resolveEventRequestContext(payload);
    if (resolved === "unresolved") {
      // Installation ID present but no installation found — drop the event
      return new Response("ok", { status: 200 });
    }
    if (resolved !== "not-applicable") {
      return this.requestContext.run(resolved, () => {
        this.processEventPayload(payload, options);
        return new Response("ok", { status: 200 });
      });
    }

    // Single-workspace mode or fallback
    this.processEventPayload(payload, options);
    return new Response("ok", { status: 200 });
  }

  /**
   * Handle a slash command, resolving the per-installation token first in
   * multi-workspace mode. Shared by the HTTP webhook and socket-mode paths.
   */
  protected async runSlashCommand(
    params: URLSearchParams,
    options?: WebhookOptions
  ): Promise<Response> {
    if (!this.defaultBotTokenProvider) {
      // For Enterprise Grid org-wide installs, use enterprise_id; otherwise use team_id
      const isEnterpriseInstall =
        params.get("is_enterprise_install") === "true";
      const installationId = isEnterpriseInstall
        ? params.get("enterprise_id")
        : params.get("team_id");

      if (installationId) {
        const ctx = await this.resolveTokenForTeam(
          installationId,
          isEnterpriseInstall
        );
        if (ctx) {
          return this.requestContext.run(
            {
              ...ctx,
              enterpriseId: params.get("enterprise_id") ?? undefined,
              isEnterpriseInstall,
              installationId,
              teamId: params.get("team_id") ?? undefined,
            },
            () => this.handleSlashCommand(params, options)
          );
        }
        this.logger.warn("Could not resolve token for slash command", {
          installationId,
          isEnterpriseInstall,
        });
      }
      return new Response("", { status: 200 });
    }
    return this.handleSlashCommand(params, options);
  }

  /**
   * Record that an event delivery was dispatched, so redeliveries
   * (`x-slack-retry-num` / socket `retry_num`) can be dropped. Fire-and-forget:
   * a failed write only means a retry gets reprocessed, which downstream
   * message dedup already tolerates.
   */
  protected markEventDelivered(payload: SlackWebhookPayload): void {
    const eventId = payload.event_id;
    if (!(eventId && this.chat)) {
      return;
    }
    this.chat
      .getState()
      .set(
        `slack:event-delivered:${eventId}`,
        true,
        SlackAdapter.EVENT_DEDUPE_TTL_MS
      )
      .catch(() => {});
  }

  /**
   * Check whether a retried event delivery was already dispatched. Only
   * consulted on retries (retryNum > 0), so first deliveries pay no state
   * read. Events missed entirely (never dispatched, e.g. delivered while
   * disconnected) have no marker and are still recovered via the retry.
   */
  protected async isDuplicateEventDelivery(
    payload: SlackWebhookPayload,
    retryNum?: number
  ): Promise<boolean> {
    const eventId = payload.event_id;
    if (!(eventId && this.chat && retryNum && retryNum > 0)) {
      return false;
    }
    try {
      const seen = await this.chat
        .getState()
        .get(`slack:event-delivered:${eventId}`);
      if (seen) {
        this.logger.info("Skipping duplicate event delivery", {
          eventId,
          retryNum,
        });
        return true;
      }
    } catch {
      // State unavailable — process rather than drop
    }
    return false;
  }

  /** Extract and dispatch events from a validated payload */
  protected processEventPayload(
    payload: SlackWebhookPayload,
    options?: WebhookOptions
  ): void {
    if (payload.type === "event_callback" && payload.event) {
      this.markEventDelivered(payload);
      const event = payload.event;

      // Track external/shared channel status from payload-level flag
      if (payload.is_ext_shared_channel) {
        let channelId: string | undefined;
        if ("channel" in event) {
          channelId = (event as SlackEvent).channel;
        } else if ("item" in event) {
          channelId = (event as SlackReactionEvent).item.channel;
        }
        if (channelId) {
          this._externalChannels.add(channelId);
        }
      }

      if (event.type === "message" || event.type === "app_mention") {
        const slackEvent = event as SlackEvent;
        if (!(slackEvent.team || slackEvent.team_id) && payload.team_id) {
          slackEvent.team_id = payload.team_id;
        }
        if (
          this.codeChannels &&
          slackEvent.channel &&
          !slackEvent.channel.startsWith("D")
        ) {
          const task = this.routeCodeMessage(
            this.codeChannels,
            slackEvent,
            slackEvent.channel,
            options
          ).catch((error) => {
            this.logger.error("Slack Code message processing failed", {
              error,
            });
            if (options?.propagateHandlerErrors && options.waitUntil) {
              throw error;
            }
          });
          options?.waitUntil?.(task);
        } else {
          this.handleMessageEvent(slackEvent, options);
        }
      } else if (
        event.type === "reaction_added" ||
        event.type === "reaction_removed"
      ) {
        // Outer prep work (conversations.replies, users.info) runs before
        // processReaction registers its own waitUntil task — register the
        // outer promise too so callers can await full completion.
        const task = this.handleReactionEvent(
          event as SlackReactionEvent,
          options
        );
        options?.waitUntil?.(task);
      } else if (event.type === "assistant_thread_started") {
        this.handleAssistantThreadStarted(
          event as SlackAssistantThreadStartedEvent,
          options
        );
      } else if (event.type === "assistant_thread_context_changed") {
        this.handleAssistantContextChanged(
          event as SlackAssistantContextChangedEvent,
          options
        );
      } else if (event.type === "agent_session_stopped") {
        this.handleAgentSessionStopped(
          event as SlackAgentSessionStoppedEvent,
          options
        );
      } else if (event.type === "agent_session_title_changed") {
        this.handleAgentSessionTitleChanged(
          event as SlackAgentSessionTitleChangedEvent,
          options
        );
      } else if (event.type === "app_context_changed") {
        this.handleAppContextChanged(
          event as SlackAppContextChangedEvent,
          options
        );
      } else if (event.type === "app_home_opened") {
        const homeEvent = event as SlackAppHomeOpenedEvent;
        if (this.agentView || homeEvent.tab === "home") {
          const teamId =
            payload.authorizations?.[0]?.team_id ||
            payload.team_id ||
            undefined;
          this.handleAppHomeOpened(homeEvent, options, teamId);
        }
      } else if (event.type === "member_joined_channel") {
        this.handleMemberJoinedChannel(
          event as SlackMemberJoinedChannelEvent,
          options
        );
      } else if (event.type === "app_uninstalled") {
        this.handleAppUninstalled(payload, options);
      } else if (event.type === "user_change") {
        this.handleUserChange(event as SlackUserChangeEvent);
      } else if (
        event.type === "subteam_created" ||
        event.type === "subteam_updated"
      ) {
        const task = this.handleSubteamChange(event as SlackSubteamEvent);
        options?.waitUntil?.(task);
      }
    }
  }

  /**
   * Handle Slack interactive payloads (button clicks, view submissions, etc.).
   * These are sent as form-urlencoded with a `payload` JSON field.
   */
  protected handleInteractivePayload(
    body: string,
    options?: WebhookOptions
  ): Response | Promise<Response> {
    const params = new URLSearchParams(body);
    const payloadStr = params.get("payload");

    if (!payloadStr) {
      return new Response("Missing payload", { status: 400 });
    }

    let payload: SlackInteractivePayload;
    try {
      payload = JSON.parse(payloadStr);
    } catch {
      return new Response("Invalid payload JSON", { status: 400 });
    }

    return this.dispatchInteractivePayload(payload, options);
  }

  /**
   * Dispatch a pre-parsed interactive payload to the correct handler.
   * Used by both webhook and socket mode paths.
   */
  protected dispatchInteractivePayload(
    payload: SlackInteractivePayload,
    options?: WebhookOptions
  ): Response | Promise<Response> {
    switch (payload.type) {
      case "block_actions":
        this.handleBlockActions(payload, options);
        return new Response("", { status: 200 });

      case "block_suggestion":
        return this.handleBlockSuggestion(payload, options);

      case "view_submission":
        return this.handleViewSubmission(payload, options);

      case "view_closed":
        this.handleViewClosed(payload, options);
        return new Response("", { status: 200 });

      default:
        return new Response("", { status: 200 });
    }
  }

  /**
   * Handle Slack slash command payloads.
   * Slash commands are sent as form-urlencoded with command, text, user_id, channel_id, etc.
   */
  protected async handleSlashCommand(
    params: URLSearchParams,
    options?: WebhookOptions
  ): Promise<Response> {
    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring slash command");
      return new Response("", { status: 200 });
    }

    const command = params.get("command") || "";
    const text = params.get("text") || "";
    const userId = params.get("user_id") || "";
    const channelId = params.get("channel_id") || "";
    const triggerId = params.get("trigger_id") || undefined;

    this.logger.debug("Processing Slack slash command", {
      command,
      text,
      userId,
      channelId,
      triggerId,
    });
    const userInfo = await this.lookupUser(userId);
    const event = {
      command,
      text,
      user: {
        userId,
        userName: userInfo?.displayName ?? userId,
        fullName: userInfo?.realName ?? userId,
        isBot: false,
        isMe: false,
      },
      adapter: this as Adapter,
      raw: Object.fromEntries(params),
      triggerId,
      channelId: channelId ? `slack:${channelId}` : "",
    };
    this.chat.processSlashCommand(event, options);
    return new Response("", { status: 200 });
  }

  /**
   * Handle block_actions payload (button clicks in Block Kit).
   */
  protected handleBlockActions(
    payload: SlackBlockActionsPayload,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring action");
      return;
    }

    const channel = payload.channel?.id || payload.container?.channel_id;
    const messageTs = payload.message?.ts || payload.container?.message_ts;
    const threadTs =
      payload.message?.thread_ts || payload.container?.thread_ts || messageTs;

    // Actions from Home tab views don't have channel/messageTs
    const isViewAction = payload.container?.type === "view";

    if (!(isViewAction || channel)) {
      this.logger.warn("Missing channel in block_actions", { channel });
      return;
    }

    const threadId =
      channel && (threadTs || messageTs)
        ? this.encodeThreadId({
            channel,
            threadTs: threadTs || messageTs || "",
          })
        : "";

    const isEphemeral = payload.container?.is_ephemeral === true;
    const responseUrl = payload.response_url;
    const messageId =
      isEphemeral && responseUrl && messageTs
        ? this.encodeEphemeralMessageId(messageTs, responseUrl, payload.user.id)
        : messageTs || "";

    const state = extractSlackStateValues(
      payload.state?.values ?? payload.view?.state?.values,
      "action"
    );

    const chat = this.chat;
    const dispatch = (threadId: string, options?: WebhookOptions) => {
      // Process each action (usually just one, but can be multiple)
      for (const action of payload.actions) {
        const actionValue =
          action.selected_option?.value ??
          action.value ??
          optionalString(action.selected_date);
        const multiValues = { ...state.multiValues };
        // Some payloads only carry the changed selection on the action itself.
        const selected = selectedOptionValues(action.selected_options);
        if (
          selected !== undefined &&
          !RESERVED_ACTION_KEYS.has(action.action_id) &&
          !state.ambiguous.has(action.action_id)
        ) {
          multiValues[action.action_id] = selected;
        }
        const actionEvent: Omit<ActionEvent, "thread" | "openModal"> & {
          adapter: SlackAdapter;
        } = {
          actionId: action.action_id,
          value: actionValue,
          ...(Object.keys(state.values).length > 0 && {
            values: { ...state.values },
          }),
          ...(Object.keys(multiValues).length > 0 && { multiValues }),
          user: {
            userId: payload.user.id,
            userName: payload.user.username || payload.user.name || "unknown",
            fullName: payload.user.name || payload.user.username || "unknown",
            isBot: false,
            isMe: false,
          },
          messageId,
          threadId,
          adapter: this,
          raw: payload,
          triggerId: payload.trigger_id,
        };

        this.logger.debug("Processing Slack block action", {
          actionId: action.action_id,
          value: action.value,
          messageId: messageTs,
          threadId,
          triggerId: payload.trigger_id,
        });

        chat.processAction(actionEvent, options);
      }
    };
    if (!(this.codeChannels && channel) || channel.startsWith("D")) {
      dispatch(threadId, options);
      return;
    }
    // A card in a code channel belongs to the channel's session.
    const pending: Promise<unknown>[] = [];
    const task = this.codeSessionThreadId(channel)
      .then((sessionThreadId) => {
        dispatch(sessionThreadId ?? threadId, {
          ...options,
          waitUntil: (nested) => pending.push(nested),
        });
        return Promise.all(pending);
      })
      .catch((error) => {
        this.logger.error("Slack action processing failed", { error });
        if (options?.propagateHandlerErrors && options.waitUntil) {
          throw error;
        }
      });
    options?.waitUntil?.(task);
  }

  protected async handleBlockSuggestion(
    payload: SlackBlockSuggestionPayload,
    options?: WebhookOptions
  ): Promise<Response> {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring block suggestion"
      );
      return this.optionsLoadResponse([]);
    }

    const loadPromise = this.chat.processOptionsLoad(
      {
        actionId: payload.action_id,
        query: payload.value ?? "",
        user: {
          userId: payload.user.id,
          userName:
            payload.user.username || payload.user.name || payload.user.id,
          fullName:
            payload.user.name || payload.user.username || payload.user.id,
          isBot: false,
          isMe: false,
        },
        adapter: this as Adapter,
        raw: payload,
      },
      options
    );

    // Slack requires a response within 3s for block_suggestion and does not
    // support an async ack pattern — options must be in the response body.
    // Race the handler against a budget and fall back to an empty 200 so the
    // menu shows "No results" instead of hanging or erroring for the user.
    const timeoutSentinel = Symbol("options_load_timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<typeof timeoutSentinel>((resolve) => {
      timer = setTimeout(
        () => resolve(timeoutSentinel),
        OPTIONS_LOAD_TIMEOUT_MS
      );
    });

    const result = await Promise.race([loadPromise, timeoutPromise]);
    if (timer) {
      clearTimeout(timer);
    }

    if (result === timeoutSentinel) {
      this.logger.warn("Options load handler timed out", {
        actionId: payload.action_id,
        timeoutMs: OPTIONS_LOAD_TIMEOUT_MS,
      });
      loadPromise.catch((err) =>
        this.logger.error("Options load handler error after timeout", {
          error: err,
          actionId: payload.action_id,
        })
      );
      return this.optionsLoadResponse([]);
    }

    return this.optionsLoadResponse(result ?? []);
  }

  protected optionsLoadResponse(result: OptionsLoadResult): Response {
    const isGroups =
      result.length > 0 &&
      "options" in result[0] &&
      Array.isArray((result[0] as OptionsLoadGroup).options);

    if (isGroups) {
      const groups = (result as OptionsLoadGroup[])
        .slice(0, 100)
        .map((group) => ({
          label: {
            type: "plain_text" as const,
            text: group.label.slice(0, 75),
          },
          options: group.options.slice(0, 100).map(selectOptionToSlackOption),
        }));
      return new Response(JSON.stringify({ option_groups: groups }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const slackOptions = (result as SelectOptionElement[])
      .slice(0, 100)
      .map(selectOptionToSlackOption);
    return new Response(JSON.stringify({ options: slackOptions }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  protected async handleViewSubmission(
    payload: SlackViewSubmissionPayload,
    options?: WebhookOptions
  ): Promise<Response> {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring view submission"
      );
      return new Response("", { status: 200 });
    }

    const { values, multiValues } = extractSlackStateValues(
      payload.view.state.values,
      "submit"
    );

    // Decode contextId and user privateMetadata from private_metadata
    const { contextId, privateMetadata } = decodeModalMetadata(
      payload.view.private_metadata || undefined
    );

    const event = {
      callbackId: payload.view.callback_id,
      viewId: payload.view.id,
      values,
      ...(Object.keys(multiValues).length > 0 && { multiValues }),
      privateMetadata,
      user: {
        userId: payload.user.id,
        userName: payload.user.username || payload.user.name || "unknown",
        fullName: payload.user.name || payload.user.username || "unknown",
        isBot: false,
        isMe: false,
      },
      adapter: this as Adapter,
      raw: payload,
    };

    const response = await this.chat.processModalSubmit(
      event,
      contextId,
      options
    );

    if (response) {
      const slackResponse = this.modalResponseToSlack(response, contextId);
      return new Response(JSON.stringify(slackResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("", { status: 200 });
  }

  protected handleViewClosed(
    payload: SlackViewClosedPayload,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring view closed");
      return;
    }

    // Decode contextId and user privateMetadata from private_metadata
    const { contextId, privateMetadata } = decodeModalMetadata(
      payload.view.private_metadata || undefined
    );

    const event = {
      callbackId: payload.view.callback_id,
      viewId: payload.view.id,
      privateMetadata,
      user: {
        userId: payload.user.id,
        userName: payload.user.username || payload.user.name || "unknown",
        fullName: payload.user.name || payload.user.username || "unknown",
        isBot: false,
        isMe: false,
      },
      adapter: this as Adapter,
      raw: payload,
    };

    this.chat.processModalClose(event, contextId, options);
  }

  protected modalResponseToSlack(
    response: ModalResponse,
    contextId?: string
  ): SlackModalResponse {
    switch (response.action) {
      case "close":
        return {};
      case "clear":
        return { response_action: "clear" };
      case "errors":
        return { response_action: "errors", errors: response.errors };
      case "update": {
        const modal = this.convertModalJSX(response.modal);
        const metadata = encodeModalMetadata({
          contextId,
          privateMetadata: modal.privateMetadata,
        });
        const view = modalToSlackView(modal, metadata);
        return {
          response_action: "update",
          view,
        };
      }
      case "push": {
        const modal = this.convertModalJSX(response.modal);
        const metadata = encodeModalMetadata({
          contextId,
          privateMetadata: modal.privateMetadata,
        });
        const view = modalToSlackView(modal, metadata);
        return {
          response_action: "push",
          view,
        };
      }
      default:
        return {};
    }
  }

  protected convertModalJSX(modal: ModalElement): ModalElement {
    if (isJSX(modal)) {
      const converted = toModalElement(modal);
      if (!converted) {
        throw new ValidationError(
          "slack",
          "Invalid JSX element: must be a Modal element"
        );
      }
      return converted;
    }
    return modal;
  }

  // ===========================================================================
  // Socket Mode
  // ===========================================================================

  /**
   * Transport-shaped WebClient options for Socket Mode. SocketModeClient
   * Object.assigns clientOptions over its own app-token headers and mutates
   * the object to install retry defaults, so headers and retryConfig are not
   * forwarded and every call returns a fresh object.
   */
  private socketTransportOptions(): Pick<SocketModeOptions, "clientOptions"> {
    const clientOptions: NonNullable<SocketModeOptions["clientOptions"]> = {};
    if (this.webClientOptions?.agent) {
      clientOptions.agent = this.webClientOptions.agent;
    }
    if (this.webClientOptions?.tls) {
      clientOptions.tls = this.webClientOptions.tls;
    }
    if (this.slackApiUrl) {
      clientOptions.slackApiUrl = this.slackApiUrl;
    }
    return Object.keys(clientOptions).length > 0 ? { clientOptions } : {};
  }

  /** POSTs a JSON body through the configured fetch. */
  private postJson(
    url: string,
    body: unknown,
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return this.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  /**
   * Start Socket Mode connection.
   * Creates a SocketModeClient, registers event handlers, and connects.
   */
  protected async startSocketMode(): Promise<void> {
    if (!this.appToken) {
      throw new ValidationError(
        "slack",
        "appToken is required for socket mode. Set SLACK_APP_TOKEN or provide it in config."
      );
    }

    this.socketClient = new SocketModeClient({
      appToken: this.appToken,
      ...this.socketTransportOptions(),
    });
    this.socketShuttingDown = false;

    this.socketClient.on(
      "slack_event",
      async ({ ack, body, type, retry_num, retry_reason }) => {
        if (this.socketShuttingDown) {
          return;
        }

        if (retry_num && retry_num > 0) {
          // Slack redelivers an event when a prior delivery wasn't acked —
          // including events sent while the app had no open socket (restart,
          // deploy, connection refresh). Route it like a first delivery:
          // processMessage() dedupes by message id, so an already-handled
          // duplicate is dropped there, while a genuinely missed event is
          // recovered instead of being lost.
          this.logger.info("Processing socket mode retry", {
            retry_num,
            retry_reason,
            type,
          });
        }

        await this.handleSocketEventSafely(type as string, ack, (trackedAck) =>
          this.routeSocketEvent(
            body as Record<string, unknown>,
            type as string,
            trackedAck,
            undefined,
            retry_num
          )
        );
      }
    );

    await this.socketClient.start();
    this.logger.info("Slack socket mode connected");
  }

  /**
   * Route a socket mode event to the appropriate handler.
   */
  protected async routeSocketEvent(
    body: Record<string, unknown>,
    eventType: string,
    ack: (response?: Record<string, unknown>) => Promise<void>,
    options?: WebhookOptions,
    retryNum?: number
  ): Promise<void> {
    const wrapAsync = (promise: Promise<unknown>): void => {
      if (options?.waitUntil) {
        options.waitUntil(promise);
      } else {
        promise.catch((error) => {
          this.logger.error("Error in socket mode async handler", { error });
        });
      }
    };

    switch (eventType) {
      case "events_api": {
        await ack();
        if (!body.event || typeof body.event !== "object") {
          this.logger.warn("Socket mode events_api missing event field", {
            body,
          });
          break;
        }
        const payload: SlackWebhookPayload = {
          type: "event_callback",
          event: body.event as SlackWebhookPayload["event"],
          authorizations:
            body.authorizations as SlackWebhookPayload["authorizations"],
          team_id: body.team_id as string | undefined,
          context_team_id: body.context_team_id as string | undefined,
          enterprise_id:
            (body.enterprise_id as string | null | undefined) ?? undefined,
          is_enterprise_install: Boolean(body.is_enterprise_install),
          is_ext_shared_channel: body.is_ext_shared_channel as
            | boolean
            | undefined,
          event_id: body.event_id as string | undefined,
          event_time: body.event_time as number | undefined,
        };
        try {
          // Drop redeliveries of events that were already dispatched
          if (await this.isDuplicateEventDelivery(payload, retryNum)) {
            break;
          }
          // Resolve the per-installation token exactly like the HTTP path
          const resolved = await this.resolveEventRequestContext(payload);
          if (resolved === "unresolved") {
            break;
          }
          if (resolved === "not-applicable") {
            this.processEventPayload(payload, options);
          } else {
            this.requestContext.run(resolved, () =>
              this.processEventPayload(payload, options)
            );
          }
        } catch (error) {
          this.logger.error("Error processing socket mode events_api", {
            error,
          });
        }
        break;
      }

      case "slash_commands": {
        await ack();
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(body)) {
          if (typeof value === "string") {
            params.set(key, value);
          } else if (typeof value === "boolean") {
            // Socket mode delivers form fields as JSON, so flags like
            // is_enterprise_install arrive as booleans
            params.set(key, String(value));
          }
        }
        wrapAsync(this.runSlashCommand(params, options));
        break;
      }

      case "interactive": {
        const payload = body as unknown as SlackInteractivePayload;
        const dispatch = () =>
          this.dispatchInteractivePayload(payload, options);
        let result: Response | Promise<Response>;
        if (this.defaultBotTokenProvider) {
          result = dispatch();
        } else {
          const installation =
            this.extractInstallationFromInteractivePayload(body);
          const context = installation
            ? await this.resolveInteractiveRequestContext(installation)
            : null;
          if (context) {
            result = this.requestContext.run(context, dispatch);
          } else {
            this.logger.warn(
              "Could not resolve token for socket interactive payload"
            );
            result = new Response("", { status: 200 });
          }
        }
        const response = result instanceof Promise ? await result : result;
        const responseBody = response.headers
          .get("content-type")
          ?.includes("application/json")
          ? ((await response.json()) as Record<string, unknown>)
          : undefined;
        await ack(responseBody);
        break;
      }

      default:
        await ack();
        this.logger.debug("Unhandled socket mode event type", {
          type: eventType,
        });
    }
  }

  /**
   * Start a transient Socket Mode listener for serverless environments.
   * The listener maintains a WebSocket for `durationMs`, acks events, and
   * forwards them via HTTP POST to the webhook endpoint (or processes directly).
   *
   * @param options - Webhook options with waitUntil function
   * @param durationMs - How long to keep listening (default: 180000ms = 3 minutes)
   * @param abortSignal - Optional signal to stop the listener early
   * @param webhookUrl - URL to forward socket events to (required for forwarding mode)
   */
  async startSocketModeListener(
    options: WebhookOptions,
    durationMs = 180000,
    abortSignal?: AbortSignal,
    webhookUrl?: string
  ): Promise<Response> {
    if (!this.appToken) {
      return new Response("appToken is required for socket mode listener", {
        status: 500,
      });
    }

    if (!options.waitUntil) {
      return new Response("waitUntil not provided", { status: 500 });
    }

    this.logger.info("Starting Slack socket mode listener", {
      durationMs,
      webhookUrl: webhookUrl ? "configured" : "not configured",
    });

    const listenerPromise = this.runSocketModeListener(
      durationMs,
      abortSignal,
      webhookUrl,
      options
    );

    options.waitUntil(listenerPromise);

    return new Response(
      JSON.stringify({
        status: "listening",
        durationMs,
        message: `Socket mode listener started, will run for ${durationMs / 1000} seconds`,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  /**
   * Run the socket mode listener for a specified duration.
   */
  protected async runSocketModeListener(
    durationMs: number,
    abortSignal?: AbortSignal,
    webhookUrl?: string,
    options?: WebhookOptions
  ): Promise<void> {
    // appToken is guaranteed to exist — callers check before invoking
    const appToken = this.appToken as string;
    const client = new SocketModeClient({
      appToken,
      ...this.socketTransportOptions(),
    });
    let isShuttingDown = false;

    client.on(
      "slack_event",
      async ({ ack, body, type, retry_num, retry_reason }) => {
        if (isShuttingDown) {
          return;
        }

        if (retry_num && retry_num > 0) {
          // See startSocketMode: retries are routed like first deliveries and
          // deduped downstream, so missed-while-disconnected events recover.
          this.logger.info("Processing socket mode retry", {
            retry_num,
            retry_reason,
            type,
          });
        }

        const eventType = type as string;
        await this.handleSocketEventSafely(
          eventType,
          ack,
          async (trackedAck) => {
            if (webhookUrl) {
              await trackedAck();
              await this.forwardSocketEvent(webhookUrl, {
                type: "socket_event",
                eventType,
                body: body as Record<string, unknown>,
                retryNum: retry_num,
                timestamp: Date.now(),
              });
            } else {
              await this.routeSocketEvent(
                body as Record<string, unknown>,
                eventType,
                trackedAck,
                options,
                retry_num
              );
            }
          }
        );
      }
    );

    try {
      await client.start();
      this.logger.info("Slack socket mode listener connected");

      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, durationMs);

        if (abortSignal) {
          if (abortSignal.aborted) {
            clearTimeout(timeout);
            resolve();
            return;
          }
          abortSignal.addEventListener(
            "abort",
            () => {
              this.logger.info(
                "Slack socket mode listener received abort signal"
              );
              clearTimeout(timeout);
              resolve();
            },
            { once: true }
          );
        }
      });

      this.logger.info(
        "Slack socket mode listener duration elapsed, disconnecting"
      );
    } catch (error) {
      this.logger.error("Slack socket mode listener error", {
        error: String(error),
      });
    } finally {
      isShuttingDown = true;
      await client.disconnect();
      this.logger.info("Slack socket mode listener stopped");
    }
  }

  /**
   * Forward a socket mode event to the webhook endpoint.
   */
  protected async forwardSocketEvent(
    webhookUrl: string,
    event: SlackForwardedSocketEvent
  ): Promise<void> {
    try {
      this.logger.debug("Forwarding socket event to webhook", {
        type: (event.body.type as string) || "unknown",
        webhookUrl,
      });

      const response = await this.postJson(webhookUrl, event, {
        "x-slack-socket-token": this.socketForwardingSecret as string,
      });

      if (response.ok) {
        this.logger.debug("Socket event forwarded successfully", {
          type: (event.body.type as string) || "unknown",
        });
      } else {
        const errorText = await response.text();
        this.logger.error("Failed to forward socket event", {
          type: (event.body.type as string) || "unknown",
          status: response.status,
          error: errorText,
        });
      }
    } catch (error) {
      this.logger.error("Error forwarding socket event", {
        type: (event.body.type as string) || "unknown",
        error: String(error),
      });
    }
  }

  /**
   * Run a `slack_event` listener's work, logging a failure instead of throwing.
   * SocketModeClient doesn't await its listeners, so a rejection would be an
   * unhandled rejection, which terminates Node. `handle` receives an `ack`
   * whose failure is logged separately from a failure in the handler itself.
   * `ack()` rejects while the socket is closing or reconnecting. Slack
   * redelivers an unacknowledged Events API envelope. It documents no
   * redelivery for slash commands or interactive payloads.
   */
  private async handleSocketEventSafely(
    type: string,
    ack: SocketAck,
    handle: (ack: SocketAck) => Promise<void>
  ): Promise<void> {
    let ackFailure: { error: unknown } | undefined;
    const trackedAck: SocketAck = async (...args) => {
      try {
        await ack(...args);
      } catch (error) {
        ackFailure = { error };
        throw error;
      }
    };
    try {
      await handle(trackedAck);
    } catch (error) {
      if (ackFailure && ackFailure.error === error) {
        this.logger.error("Failed to acknowledge socket mode event", {
          type,
          error,
        });
      } else {
        this.logger.error("Error handling socket mode event", { type, error });
      }
    }
  }

  /**
   * Disconnect the socket mode client.
   * No-op if not connected.
   */
  async disconnect(): Promise<void> {
    if (this.socketClient) {
      this.socketShuttingDown = true;
      await this.socketClient.disconnect();
      this.socketClient = null;
      this.logger.info("Slack socket mode disconnected");
    }
  }

  private async routeCodeMessage(
    code: SlackCodeChannels,
    event: SlackEvent,
    channel: string,
    options?: WebhookOptions
  ): Promise<void> {
    // Both message and app_mention can arrive first. Identify the channel before
    // deduplication so the winner always uses the same conversation ID. Slack
    // sends app_mention only for a message that references a user, so every
    // such message looks the channel up, whichever delivery this is.
    const discover =
      event.type === "app_mention" ||
      referencesAnyUser(
        event,
        event.text ?? "",
        authorAttachments(event).map(attachmentContent)
      );
    // Keep nested work under the original webhook lifetime, including edits.
    const pending: Promise<unknown>[] = [];
    let taken: Promise<unknown> = Promise.resolve();
    const route = async () => {
      let codeThreadId: string | undefined;
      try {
        if (await code.identify(channel, discover)) {
          codeThreadId = code.threadId(channel);
        }
      } catch (error) {
        this.logger.warn("Could not identify Slack Code channel", {
          channel,
          error,
        });
      }
      const alias = codeThreadId
        ? await this.resolveAliasMention(event, codeThreadId)
        : undefined;
      if (alias === "skip") {
        return;
      }
      const started =
        codeThreadId && event.ts
          ? code.arrival(codeThreadId, event.ts)
          : undefined;
      let markParsed!: () => void;
      const parsed = new Promise<void>((resolve) => {
        markParsed = resolve;
      });
      this.handleMessageEvent(
        event,
        {
          ...options,
          ...(alias === "redeliver" ? { deduplicate: false } : {}),
          waitUntil: (task) => pending.push(task),
        },
        codeThreadId,
        markParsed
      );
      if (started && codeThreadId && event.ts) {
        const [threadId, messageId] = [codeThreadId, event.ts];
        // Parsing is asynchronous too. The session has this message once its
        // turn has subscribed and bound, or once processing ended without
        // one. A debounced message holds the thread lock without starting a
        // turn, so the wait after parsing is short.
        const ended = Promise.allSettled([...pending]);
        const bound = Promise.race([started, ended]);
        taken = Promise.race([
          ended,
          parsed.then(() => settledWithin(bound, CODE_ROUTING_GRACE_MS)),
        ]).finally(() => code.arrived(threadId, messageId));
      }
    };
    // A lookup or a user lookup takes longer than a cache read. Route one
    // message at a time per channel so a later message cannot reach Chat
    // first. The wait is bounded because a rate-limited lookup retries for
    // much longer.
    const key = `${this.requestContext.getStore()?.installationId ?? ""}:${channel}`;
    const previous = this.codeRouting.get(key);
    const routed = (
      previous
        ? settledWithin(previous, CODE_ROUTING_WAIT_MS)
        : Promise.resolve()
    ).then(route);
    const settled = routed
      .then(() => taken)
      .then(
        () => undefined,
        () => undefined
      );
    this.codeRouting.set(key, settled);
    settled.then(() => {
      if (this.codeRouting.get(key) === settled) {
        this.codeRouting.delete(key);
      }
    });
    await routed;
    await Promise.all(pending);
  }

  /**
   * Slack can deliver a mention under an ID the adapter does not know, such as
   * the `W…` form an Enterprise Grid workspace emits for a `U…` bot. Only the
   * `app_mention` delivery shows that the message is a mention, so in a
   * session nobody has subscribed yet it must not lose to the `message`
   * delivery of the same message, whichever arrives first.
   *
   * Returns `redeliver` for the `app_mention` that has to bypass message
   * deduplication, and `skip` for a delivery that is already covered.
   */
  private async resolveAliasMention(
    event: SlackEvent,
    threadId: string
  ): Promise<"redeliver" | "skip" | undefined> {
    const botUserId = this.botUserId;
    if (!(this.chat && botUserId && event.ts)) {
      return;
    }
    const text = event.text ?? "";
    const attachments = authorAttachments(event).map(attachmentContent);
    const classify = (type: string) =>
      classifySelfMention({ ...event, type }, text, attachments, botUserId);
    if (classify("message") !== false || classify("app_mention") !== true) {
      return;
    }
    try {
      const state = this.chat.getState();
      const key = `slack:alias-mention:${threadId}:${event.ts}`;
      if (await state.get<boolean>(key)) {
        return "skip";
      }
      // In a subscribed session both deliveries reach the same handler, so
      // ordinary deduplication is enough.
      if (
        event.type !== "app_mention" ||
        (await state.isSubscribed(threadId))
      ) {
        return;
      }
      const first = await state.setIfNotExists(key, true, ALIAS_MENTION_TTL_MS);
      return first ? "redeliver" : "skip";
    } catch (error) {
      this.logger.warn("Could not read Slack mention delivery state", {
        error,
        threadId,
      });
    }
  }

  /**
   * Handle message events from Slack.
   * Bot message filtering (isMe) is handled centrally by the Chat class.
   */
  protected handleMessageEvent(
    event: SlackEvent,
    options?: WebhookOptions,
    codeThreadId?: string,
    parsed?: () => void
  ): void {
    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring event");
      return;
    }

    // Skip message subtypes that are system/meta events (joins, topic changes, etc.)
    // Allow through: bot_message, file_share, thread_broadcast, me_message, and
    // any other content-carrying subtypes. Chat class handles isMe filtering.
    const ignoredSubtypes = new Set([
      "message_replied",
      "channel_join",
      "channel_leave",
      "channel_topic",
      "channel_purpose",
      "channel_name",
      "channel_archive",
      "channel_unarchive",
      "group_join",
      "group_leave",
      "group_topic",
      "group_purpose",
      "group_name",
      "group_archive",
      "group_unarchive",
      "ekm_access_denied",
      "tombstone",
    ]);

    if (event.subtype === "message_changed") {
      this.handleMessageChanged(event, options, codeThreadId);
      return;
    }

    if (event.subtype === "message_deleted") {
      this.handleMessageDeleted(event, options, codeThreadId);
      return;
    }

    if (event.subtype && ignoredSubtypes.has(event.subtype)) {
      this.logger.debug("Ignoring message subtype", {
        subtype: event.subtype,
      });
      return;
    }

    if (!(event.channel && event.ts)) {
      this.logger.debug("Ignoring event without channel or ts", {
        channel: event.channel,
        ts: event.ts,
      });
      return;
    }

    // See threadIdForMessageEvent for the DM/channel rule. Under agent_view a
    // subscribed conversation-scoped openDM ID takes over; see the bridge below.
    const isDM = event.channel_type === "im";
    const threadId = codeThreadId ?? this.threadIdForMessageEvent(event);

    // Let Chat class handle async processing, waitUntil, and isMe filtering
    // Use factory function since parseSlackMessage is async (user lookup)
    //
    // In multi-workspace mode, the request context (token + botUserId) is set via
    // AsyncLocalStorage during synchronous webhook handling. processMessage creates
    // an async task (via waitUntil) that may run after requestContext.run() returns.
    // Node.js AsyncLocalStorage propagates context to async continuations as long as
    // the Promise is created within the run() callback. We call processMessage inside
    // run() so the async task and all its awaits inherit the context.
    // `app_mention` is not trusted on its own: Slack fires it for a bot id that
    // only appears inside code, so parseSlackMessage decides from the content.
    const makeFactory = (id: string) => async (): Promise<Message<unknown>> => {
      try {
        return await this.parseSlackMessage(event, id);
      } finally {
        parsed?.();
      }
    };

    // Under agent_view each top-level DM message is its own thread root, which
    // would silently bypass subscriptions created on the conversation-scoped
    // thread ID that openDM() returns (slack:{D…}:). Bridge: when that
    // conversation-scoped ID is subscribed, route the message to it so
    // onSubscribedMessage and per-thread state keep working for proactive flows.
    if (this.agentView && isDM && !event.thread_ts) {
      const chat = this.chat;
      const conversationThreadId = this.encodeThreadId({
        channel: event.channel,
        threadTs: "",
      });
      const task = (async () => {
        let routedThreadId = threadId;
        try {
          if (await chat.getState().isSubscribed(conversationThreadId)) {
            routedThreadId = conversationThreadId;
          }
        } catch (error) {
          this.logger.warn(
            "agent_view DM subscription check failed; using per-message thread",
            {
              error: String(error),
              threadId,
            }
          );
        }
        try {
          await chat.processMessage(
            this,
            routedThreadId,
            makeFactory(routedThreadId),
            options
          );
        } catch (error) {
          this.logger.warn("Agent view DM processing failed", {
            error,
            threadId: routedThreadId,
          });
          if (options?.propagateHandlerErrors && options.waitUntil) {
            throw error;
          }
        }
        await this.applyConfiguredSessionTitle(event);
      })();
      options?.waitUntil?.(task);
      return;
    }

    const processTask = this.chat.processMessage(
      this,
      threadId,
      makeFactory(threadId),
      options
    );
    if (
      this.agentView &&
      isDM &&
      !event.thread_ts &&
      !event.subtype &&
      event.user &&
      !event.bot_id
    ) {
      const titleTask = Promise.resolve(processTask)
        .then(() => this.applyConfiguredSessionTitle(event))
        .catch((error) => {
          this.logger.warn(
            "Skipping Slack agent session title after message processing failed",
            {
              error,
              threadId,
            }
          );
        });
      options?.waitUntil?.(titleTask);
    }
  }

  protected handleMessageChanged(
    event: SlackEvent,
    options?: WebhookOptions,
    codeThreadId?: string
  ): void {
    const inner = event.message;
    if (!(inner && event.channel)) {
      return;
    }

    const normalized: SlackEvent = {
      ...inner,
      channel: inner.channel ?? event.channel,
      channel_type: inner.channel_type ?? event.channel_type,
      team: inner.team ?? event.team,
      team_id: inner.team_id ?? event.team_id,
      type: inner.type ?? "message",
    };

    // Slack does not document `tombstone`, and we have no captured payload for
    // it, so we do not claim to know whether it means "deleted". Ignore it
    // rather than reporting it as an edit: it arrives with a `previous_message`
    // and changed text, so it would otherwise pass the hidden-edit check below.
    if (inner.subtype === "tombstone") {
      this.logger.debug("Ignoring tombstone message_changed");
      return;
    }

    const hasUnfurlAttachments = inner.attachments?.some(
      (att) => att.from_url || att.original_url
    );
    if (hasUnfurlAttachments && this.chat && inner.ts && inner.attachments) {
      this.logger.debug("Processing message_changed for link unfurls", {
        channel: event.channel,
        ts: inner.ts,
        attachmentCount: inner.attachments?.length,
      });

      const unfurls: Record<
        string,
        {
          title?: string;
          description?: string;
          imageUrl?: string;
          siteName?: string;
        }
      > = {};
      for (const att of inner.attachments) {
        const attUrl = att.from_url || att.original_url;
        if (attUrl && (att.title || att.text)) {
          unfurls[attUrl] = {
            title: att.title,
            description: att.text,
            imageUrl: att.image_url || att.thumb_url,
            siteName: att.service_name,
          };
        }
      }

      if (Object.keys(unfurls).length > 0) {
        this.chat
          .getState()
          .set(
            this.unfurlCacheKey(event.channel, inner.ts),
            unfurls,
            60 * 60 * 1000
          )
          .catch((error) => {
            this.logger.error("Failed to cache unfurl metadata", { error });
          });
      }
    }

    const previousMessage = event.previous_message;
    const isHiddenMessageEdit = Boolean(
      previousMessage &&
        (inner.edited?.ts !== previousMessage.edited?.ts ||
          inner.text !== previousMessage.text)
    );

    // Slack link unfurls arrive as hidden message_changed events. Preserve the
    // existing unfurl cache behavior without surfacing unfurl-only updates as
    // user edits. Some real message edits are also hidden, but they include a
    // previous message snapshot and changed content/edit metadata. Slack can
    // also send hidden thread metadata updates after deletes; ignore those.
    if (event.hidden === true && !isHiddenMessageEdit) {
      return;
    }

    // Slack also dispatches message_changed for its own automatic language
    // detection, which updates locale metadata without touching the message.
    // When a previous snapshot is present and nothing differs, there is no
    // edit to report.
    if (previousMessage && !isHiddenMessageEdit) {
      this.logger.debug("Ignoring message_changed with no content change");
      return;
    }

    if (!(this.chat && normalized.channel && normalized.ts)) {
      return;
    }

    const threadId = codeThreadId ?? this.threadIdForMessageEvent(normalized);

    // Slack sends the pre-edit message alongside the new one. Forward it so
    // handlers can diff the change instead of only seeing the result. Parse
    // it with the same async path as the new message so mentions render
    // identically on both sides and unchanged content doesn't diff.
    const before = event.previous_message;
    const parsePreviousMessage = before
      ? async (): Promise<Message<unknown>> => {
          const snapshot = {
            ...before,
            channel: before.channel ?? normalized.channel,
            channel_type: before.channel_type ?? normalized.channel_type,
            type: before.type ?? "message",
          };
          try {
            // The snapshot shares its preview cache entry with the edited
            // message, which already waits for it, so read it once here.
            return await this.parseSlackMessage(snapshot, threadId, 0);
          } catch (error) {
            // Never let a lookup failure on the old snapshot drop the edit
            this.logger.warn(
              "Falling back to sync parse for pre-edit message",
              {
                error,
                threadId,
              }
            );
            return this.parseSlackMessageSync(snapshot, threadId);
          }
        }
      : undefined;
    this.chat.processMessageUpdated(
      {
        adapter: this,
        message: () => this.parseSlackMessage(normalized, threadId),
        previousMessage: parsePreviousMessage,
        threadId,
      },
      options
    );
  }

  protected handleMessageDeleted(
    event: SlackEvent,
    options?: WebhookOptions,
    codeThreadId?: string
  ): void {
    const deletedTs =
      event.deleted_ts ?? event.message?.ts ?? event.previous_message?.ts;
    if (!(this.chat && event.channel && deletedTs)) {
      return;
    }

    const previous = event.previous_message
      ? {
          ...event.previous_message,
          channel: event.previous_message.channel ?? event.channel,
          channel_type:
            event.previous_message.channel_type ?? event.channel_type,
          team: event.previous_message.team ?? event.team,
          team_id: event.previous_message.team_id ?? event.team_id,
          type: event.previous_message.type ?? "message",
        }
      : undefined;
    const threadId =
      codeThreadId ??
      this.threadIdForMessageEvent({
        channel: event.channel,
        channel_type: previous?.channel_type ?? event.channel_type,
        thread_ts: previous?.thread_ts,
        ts: previous?.ts ?? deletedTs,
      });
    const deletedAt = this.parseSlackTimestamp(event.event_ts ?? event.ts);

    this.chat.processMessageDeleted(
      {
        adapter: this,
        channelId: event.channel,
        deletedAt,
        messageId: deletedTs,
        previousMessage: previous
          ? this.parseSlackMessageSync(previous, threadId)
          : undefined,
        raw: event,
        threadId,
      },
      options
    );
  }

  /**
   * Handle reaction events from Slack (reaction_added, reaction_removed).
   */
  protected async handleReactionEvent(
    event: SlackReactionEvent,
    options?: WebhookOptions
  ): Promise<void> {
    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring reaction");
      return;
    }

    // Only handle reactions to messages (not files, etc.)
    if (event.item.type !== "message") {
      this.logger.debug("Ignoring reaction to non-message item", {
        itemType: event.item.type,
      });
      return;
    }

    // A reaction in a code channel belongs to the channel's session. Elsewhere
    // the thread ID comes from the parent thread: when a reaction is on a
    // reply, event.item.ts is the reply's ts, not the parent thread_ts.
    let threadId = await this.codeSessionThreadId(event.item.channel);
    if (!threadId) {
      let parentTs = event.item.ts;
      try {
        const result = await this._client.conversations.replies(
          await this.withToken({
            channel: event.item.channel,
            ts: event.item.ts,
            limit: 1,
          })
        );
        const firstMessage = (result.messages as { thread_ts?: string }[])?.[0];
        if (firstMessage?.thread_ts) {
          parentTs = firstMessage.thread_ts;
        }
      } catch (error) {
        this.logger.warn(
          "Failed to resolve parent thread for reaction, using message ts",
          {
            error: String(error),
            channel: event.item.channel,
            ts: event.item.ts,
          }
        );
      }
      threadId = this.encodeThreadId({
        channel: event.item.channel,
        threadTs: parentTs,
      });
    }

    // Message ID is just the timestamp (Slack uses ts as message ID)
    const messageId = event.item.ts;

    // Normalize emoji
    const rawEmoji = event.reaction;
    const normalizedEmoji = defaultEmojiResolver.fromSlack(rawEmoji);

    // Check if reaction is from this bot (check request context for multi-workspace)
    const ctx = this.requestContext.getStore();
    const isMe =
      (ctx?.botUserId && event.user === ctx.botUserId) ||
      (this._botUserId !== null && event.user === this._botUserId) ||
      (this._botId !== null && event.user === this._botId);

    const userInfo = await this.lookupUser(event.user);
    const userName = userInfo?.displayName ?? event.user;
    const fullName = userInfo?.realName ?? userName;

    // Build reaction event
    const reactionEvent: Omit<ReactionEvent, "adapter" | "thread"> = {
      emoji: normalizedEmoji,
      rawEmoji,
      added: event.type === "reaction_added",
      user: {
        userId: event.user,
        userName,
        fullName,
        isBot: userInfo?.isBot ?? false,
        isMe,
      },
      messageId,
      threadId,
      raw: event,
    };

    // Process reaction
    this.chat.processReaction({ ...reactionEvent, adapter: this }, options);
  }

  /**
   * Handle assistant_thread_started events from Slack's Assistants API.
   * Fires when a user opens a new assistant thread (DM with the bot).
   */
  protected handleAssistantThreadStarted(
    event: SlackAssistantThreadStartedEvent,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring assistant_thread_started"
      );
      return;
    }

    if (!event.assistant_thread) {
      this.logger.warn(
        "Malformed assistant_thread_started: missing assistant_thread"
      );
      return;
    }

    const { channel_id, thread_ts, user_id, context } = event.assistant_thread;
    const threadId = this.encodeThreadId({
      channel: channel_id,
      threadTs: thread_ts,
    });

    // Apply configured suggested prompts for the new assistant thread. The
    // task starts inside the request scope so the multi-workspace token
    // context propagates; it catches internally, so it is safe without a
    // waitUntil (fire-and-forget under socket mode).
    const promptsTask = this.applyConfiguredSuggestedPrompts({
      channelId: channel_id,
      enterpriseId: context.enterprise_id,
      teamId: context.team_id,
      threadTs: thread_ts,
      userId: user_id,
    });
    options?.waitUntil?.(promptsTask);

    this.chat.processAssistantThreadStarted(
      {
        threadId,
        userId: user_id,
        channelId: channel_id,
        threadTs: thread_ts,
        context: {
          channelId: context.channel_id,
          teamId: context.team_id,
          enterpriseId: context.enterprise_id,
          threadEntryPoint: context.thread_entry_point,
          forceSearch: context.force_search,
        },
        adapter: this,
      },
      options
    );
  }

  /**
   * Handle assistant_thread_context_changed events from Slack's Assistants API.
   * Fires when a user navigates to a different channel with the assistant panel open.
   */
  protected handleAssistantContextChanged(
    event: SlackAssistantContextChangedEvent,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring assistant_thread_context_changed"
      );
      return;
    }

    if (!event.assistant_thread) {
      this.logger.warn(
        "Malformed assistant_thread_context_changed: missing assistant_thread"
      );
      return;
    }

    const { channel_id, thread_ts, user_id, context } = event.assistant_thread;
    const threadId = this.encodeThreadId({
      channel: channel_id,
      threadTs: thread_ts,
    });

    this.chat.processAssistantContextChanged(
      {
        threadId,
        userId: user_id,
        channelId: channel_id,
        threadTs: thread_ts,
        context: {
          channelId: context.channel_id,
          teamId: context.team_id,
          enterpriseId: context.enterprise_id,
          threadEntryPoint: context.thread_entry_point,
          forceSearch: context.force_search,
        },
        adapter: this,
      },
      options
    );
  }

  protected handleAgentSessionStopped(
    event: SlackAgentSessionStoppedEvent,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring agent_session_stopped"
      );
      return;
    }

    const code = this.codeChannels;
    if (!(event.thread_ts || code)) {
      return;
    }
    const threadTs = event.thread_ts ?? "";
    const chat = this.chat;
    const task = (async () => {
      const isCode =
        code && (await this.isCodeSessionEvent(code, event.channel, threadTs));
      if (!(threadTs || isCode)) {
        this.logger.debug("Slack: ignoring a stop without a thread", {
          channel: event.channel,
        });
        return;
      }
      const threadId = isCode
        ? code.threadId(event.channel)
        : this.encodeThreadId({ channel: event.channel, threadTs });
      if (isCode) {
        // Slack owns status and stream cleanup for stopped code channels.
        try {
          await code.stop(event.channel, event.thread_ts, event.event_ts);
        } catch (error) {
          this.logger.warn("Failed to stop Slack Code session", {
            error,
            threadId,
          });
        }
      } else {
        try {
          await chat.abortTurn(threadId);
        } catch (error) {
          this.logger.warn("Failed to abort stopped Slack agent session", {
            error,
            threadId,
          });
        }
        try {
          await this.setSessionStatus(event.channel, threadTs, "active");
        } catch (error) {
          this.logger.warn("Failed to activate stopped Slack agent session", {
            error,
            threadId,
          });
        }
      }

      chat.processAgentSessionStopped(
        {
          adapter: this,
          channelId: event.channel,
          streamingMessageTs: event.streaming_message_ts ?? [],
          threadId,
          threadTs,
          userId: event.user,
        },
        options
      );
    })().catch((error) => {
      this.logger.error("Failed to process Slack stop event", { error });
      if (options?.propagateHandlerErrors && options.waitUntil) {
        throw error;
      }
    });
    options?.waitUntil?.(task);
  }

  protected handleAgentSessionTitleChanged(
    event: SlackAgentSessionTitleChangedEvent,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring agent_session_title_changed"
      );
      return;
    }

    const code = this.codeChannels;
    const threadTs = event.thread_ts ?? "";
    if (!(threadTs || code)) {
      return;
    }
    const chat = this.chat;
    const dispatch = (threadId: string, options?: WebhookOptions) => {
      chat.processAgentSessionTitleChanged(
        {
          adapter: this,
          channelId: event.channel,
          previousTitle: event.previous_title,
          threadId,
          threadTs,
          title: event.title,
          userId: event.user,
        },
        options
      );
    };
    if (threadTs || !code) {
      dispatch(
        this.encodeThreadId({ channel: event.channel, threadTs }),
        options
      );
      return;
    }
    const pending: Promise<unknown>[] = [];
    const task = this.isCodeSessionEvent(code, event.channel, threadTs)
      .then((isCode) => {
        if (!isCode) {
          this.logger.debug("Slack: ignoring a title change without a thread", {
            channel: event.channel,
          });
          return;
        }
        dispatch(code.threadId(event.channel), {
          ...options,
          waitUntil: (nested) => pending.push(nested),
        });
        return Promise.all(pending);
      })
      .catch((error) => {
        this.logger.error("Failed to process Slack title change", { error });
        if (options?.propagateHandlerErrors && options.waitUntil) {
          throw error;
        }
      });
    options?.waitUntil?.(task);
  }

  /**
   * Whether a session event belongs to a code channel. Slack omits `thread_ts`
   * only for a session channel, so a channel that cannot be looked up counts
   * as one when the event has no thread.
   */
  private async isCodeSessionEvent(
    code: SlackCodeChannels,
    channel: string,
    threadTs: string
  ): Promise<boolean> {
    try {
      return await code.identify(channel, true, true);
    } catch (error) {
      this.logger.warn("Could not identify Slack session channel", {
        channel,
        error,
      });
      return !threadTs;
    }
  }

  /**
   * Handle app_home_opened events from Slack.
   * Fires when a user opens the bot's Home tab.
   */
  protected handleAppHomeOpened(
    event: SlackAppHomeOpenedEvent,
    options?: WebhookOptions,
    teamId?: string
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring app_home_opened"
      );
      return;
    }

    // Under agent_view, a Messages-tab open is the thread-open signal —
    // apply configured suggested prompts (no thread_ts; they pin at the top
    // of the agent conversation). Legacy assistant_view prompts flow through
    // assistant_thread_started instead.
    if (this.agentView && event.tab === "messages") {
      const promptsTask = this.applyConfiguredSuggestedPrompts({
        channelId: event.channel,
        ...(teamId ? { teamId } : {}),
        userId: event.user,
        ...(event.context
          ? { entities: normalizeAppContextEntities(event.context) }
          : {}),
      });
      options?.waitUntil?.(promptsTask);
    }

    this.chat.processAppHomeOpened(
      {
        userId: event.user,
        channelId: event.channel,
        tab: event.tab,
        adapter: this,
        ...(event.context
          ? { entities: normalizeAppContextEntities(event.context) }
          : {}),
      },
      options
    );
  }

  /**
   * Handle app_context_changed events (Slack Agent messaging experience).
   * Reports the user's current active view via normalized entities.
   */
  protected handleAppContextChanged(
    event: SlackAppContextChangedEvent,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring app_context_changed"
      );
      return;
    }

    this.chat.processAppContextChanged(
      {
        channelId: event.channel,
        userId: event.user,
        entities: normalizeAppContextEntities(event.context),
        raw: event,
        adapter: this,
      },
      options
    );
  }

  /**
   * Handle member_joined_channel events from Slack.
   * Fires when a user (including the bot) joins a channel.
   */
  protected handleMemberJoinedChannel(
    event: SlackMemberJoinedChannelEvent,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring member_joined_channel"
      );
      return;
    }

    this.chat.processMemberJoinedChannel(
      {
        userId: event.user,
        channelId: this.encodeThreadId({
          channel: event.channel,
          threadTs: "",
        }),
        inviterId: event.inviter,
        adapter: this,
      },
      options
    );
  }

  /**
   * Handle app_uninstalled events from Slack.
   * Fires once the app is completely uninstalled from a workspace, or from an
   * org for org-wide installs. tokens_revoked is not an uninstall: Slack also
   * sends it when a user token or the bot token is revoked while the app
   * stays installed.
   */
  protected handleAppUninstalled(
    payload: SlackWebhookPayload,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring app_uninstalled"
      );
      return;
    }
    const installation = this.extractInstallationFromEvent(payload);
    if (!installation) {
      this.logger.warn("Ignoring app_uninstalled: missing installation id");
      return;
    }

    this.chat.processUninstalled?.(
      {
        action: "remove",
        adapter: this,
        // Slack installs belong to a workspace or org, not a conversation, so
        // use the key setInstallation and deleteInstallation take.
        conversationId: installation.installationId,
        id: payload.event_id ?? "",
        raw: payload,
        ...(installation.enterpriseId
          ? { tenantId: installation.enterpriseId }
          : {}),
      },
      options
    );
  }

  protected async handleUserChange(event: SlackUserChangeEvent): Promise<void> {
    if (!this.chat) {
      return;
    }

    const cacheKey = `slack:user:${this.installationCacheScope()}${event.user.id}`;
    this.userFetches.delete(cacheKey);
    try {
      await this.chat.getState().delete(cacheKey);
    } catch (error) {
      this.logger.warn("Failed to invalidate user cache", {
        userId: event.user.id,
        error,
      });
    }
  }

  protected async handleSubteamChange(event: SlackSubteamEvent): Promise<void> {
    if (!this.chat) {
      return;
    }

    const cacheKey = this.usergroupDirectoryKey();
    const { handle, id } = event.subteam ?? {};
    try {
      const state = this.chat.getState();
      // Slack also sends subteam_updated for membership changes, which leave
      // the handle as cached.
      const cached = await state.get<CachedUsergroupDirectory>(cacheKey);
      if (
        cached &&
        id &&
        handle &&
        Object.hasOwn(cached.handles, id) &&
        cached.handles[id] === handle
      ) {
        return;
      }
      this.usergroupFetches.delete(cacheKey);
      await state.delete(cacheKey);
    } catch (error) {
      this.logger.warn("Failed to invalidate user group cache", {
        usergroupId: event.subteam?.id,
        error,
      });
    }
  }

  /**
   * Publish a Home tab view for a user.
   * Slack API: views.publish
   */
  async publishHomeView(
    userId: string,
    view: Record<string, unknown>
  ): Promise<void> {
    await this._client.views.publish(
      // biome-ignore lint/suspicious/noExplicitAny: view blocks are consumer-defined
      (await this.withToken({ user_id: userId, view })) as any
    );
  }

  /**
   * Set suggested prompts for an assistant/agent thread.
   * Slack Assistants API: assistant.threads.setSuggestedPrompts.
   * `threadTs` is optional under the Agent messaging experience (agent_view),
   * where prompts can sit at the top of the agent conversation without a thread.
   */
  async setSuggestedPrompts(
    channelId: string,
    threadTs: string | undefined,
    prompts: Array<{ title: string; message: string }>,
    title?: string
  ): Promise<void> {
    if (prompts.length > MAX_SUGGESTED_PROMPTS) {
      this.logger.warn(
        `Slack shows at most ${MAX_SUGGESTED_PROMPTS} suggested prompts; dropping the rest`,
        { count: prompts.length }
      );
    }
    await this._client.assistant.threads.setSuggestedPrompts(
      await this.withToken({
        channel_id: channelId,
        prompts: prompts.slice(0, MAX_SUGGESTED_PROMPTS),
        ...(threadTs ? { thread_ts: threadTs } : {}),
        ...(title ? { title } : {}),
      })
    );
  }

  /**
   * Resolve and apply the configured `suggestedPrompts` for a newly opened
   * assistant/agent thread. Errors are logged, never thrown — this runs on
   * the webhook path where a failure must not turn into a 500.
   */
  protected async applyConfiguredSuggestedPrompts(
    context: SlackSuggestedPromptsContext
  ): Promise<void> {
    if (!this.suggestedPrompts) {
      return;
    }
    try {
      const resolved =
        typeof this.suggestedPrompts === "function"
          ? await this.suggestedPrompts(context)
          : this.suggestedPrompts;
      if (!resolved || resolved.prompts.length === 0) {
        return;
      }
      await this.setSuggestedPrompts(
        context.channelId,
        context.threadTs,
        resolved.prompts,
        resolved.title
      );
    } catch (error) {
      this.logger.warn("Failed to apply configured suggested prompts", {
        channelId: context.channelId,
        error,
      });
    }
  }

  protected async applyConfiguredSessionTitle(
    event: SlackEvent
  ): Promise<void> {
    if (
      !(
        this.agentView &&
        this.sessionTitle &&
        event.channel &&
        event.ts &&
        event.user &&
        event.text &&
        !event.bot_id &&
        !event.subtype &&
        !event.thread_ts
      )
    ) {
      return;
    }

    try {
      const context = {
        channelId: event.channel,
        text: event.text,
        threadTs: event.ts,
        userId: event.user,
      };
      const resolved =
        typeof this.sessionTitle === "function"
          ? await this.sessionTitle(context)
          : event.text.split("\n", 1)[0]?.trim();
      const title = resolved?.trim().slice(0, 80);
      if (!title) {
        return;
      }
      await this.renameAgentSession(event.channel, event.ts, title);
    } catch (error) {
      this.logger.warn("Failed to set Slack agent session title", {
        channelId: event.channel,
        error,
        threadTs: event.ts,
      });
    }
  }

  /**
   * Set status/thinking indicator for an assistant thread.
   * Uses Agent Sessions when `agentView` is enabled and the legacy Assistants
   * API otherwise.
   *
   * A custom status is surfaced through the legacy Assistants API: its
   * compatibility bridge renders the text in the agent-session loading UX.
   * An empty status clears the loading state via the Agent Sessions
   * lifecycle.
   *
   * When `loadingMessages` is omitted, falls back to the adapter-level
   * `loadingMessages` config.
   */
  async setAssistantStatus(
    channelId: string,
    threadTs: string,
    status: string,
    loadingMessages?: string[]
  ): Promise<void> {
    this.assertCodeTurnRunning(channelId);
    // An empty status clears the loading state; the Agent Sessions lifecycle
    // has no "clear", so it maps to `active`.
    if (this.agentView && !status.trim()) {
      await this.setSessionStatus(channelId, threadTs, "active");
      return;
    }

    // A custom status is surfaced through the legacy Assistants API: its
    // compatibility bridge renders the text in the agent-session loading UX,
    // while `agents.sessions.setStatus` only supports lifecycle states.
    await this._client.assistant.threads.setStatus(
      await this.withWriteToken({
        channel_id: channelId,
        thread_ts: threadTs,
        status,
        loading_messages:
          loadingMessages ??
          this.loadingMessages ??
          (this.agentView ? [status] : undefined),
      })
    );
    if (this.agentView) {
      this.codeChannels?.trackProcessing(channelId, threadTs, true);
    }
  }

  /**
   * Set a Slack Agent Session lifecycle state, creating the session if needed.
   */
  async setSessionStatus(
    channelId: string,
    threadTs: string,
    status: AgentSessionStatus,
    options?: { initiatorUserId?: string; title?: string }
  ): Promise<void> {
    this.assertCodeTurnRunning(channelId);
    await this.sendSessionStatus(channelId, threadTs, status, options, true);
    if (threadTs) {
      this.codeChannels?.trackProcessing(
        channelId,
        threadTs,
        status === "processing"
      );
    }
  }

  private async sendSessionStatus(
    channelId: string,
    threadTs: string,
    status: AgentSessionStatus,
    options?: { initiatorUserId?: string; title?: string },
    handlerOutput = false
  ): Promise<void> {
    const payload = {
      channel_id: channelId,
      ...(threadTs && !this.codeChannels?.isActive(channelId)
        ? { thread_ts: threadTs }
        : {}),
      status,
      ...(options?.initiatorUserId
        ? { initiator_user_id: options.initiatorUserId }
        : {}),
      ...(options?.title ? { title: options.title } : {}),
    };
    await this._client.apiCall(
      "agents.sessions.setStatus",
      handlerOutput
        ? await this.withWriteToken(payload)
        : await this.withToken(payload)
    );
  }

  protected async renameAgentSession(
    channelId: string,
    threadTs: string,
    title: string
  ): Promise<void> {
    this.assertCodeTurnRunning(channelId);
    await this._client.apiCall(
      "agents.sessions.rename",
      await this.withWriteToken({
        channel_id: channelId,
        ...(threadTs && !this.codeChannels?.isActive(channelId)
          ? { thread_ts: threadTs }
          : {}),
        title,
      })
    );
  }

  /**
   * Set title for an assistant thread or agent session.
   */
  async setAssistantTitle(
    channelId: string,
    threadTs: string,
    title: string
  ): Promise<void> {
    if (this.agentView) {
      await this.renameAgentSession(channelId, threadTs, title);
      return;
    }

    this.assertCodeTurnRunning(channelId);
    await this._client.assistant.threads.setTitle(
      await this.withWriteToken({
        channel_id: channelId,
        thread_ts: threadTs,
        title,
      })
    );
  }

  /**
   * Resolve inline user mentions in Slack mrkdwn text.
   * Converts <@U123> to <@U123|displayName> so that toAst/extractPlainText
   * renders them as @displayName instead of @U123. The bot's own mention is
   * decoded too: `detectSelfMention` classifies it from the event's blocks
   * (or, without blocks, this text) before the id markup is replaced.
   */
  protected async resolveInlineMentions(text: string): Promise<string> {
    const userIds = new Set<string>();
    const channelIds = new Set<string>();
    const usergroupIds = new Set<string>();
    collectMentionIds(text, userIds, channelIds, usergroupIds);
    const names = await this.lookupMentionNames(
      userIds,
      channelIds,
      usergroupIds
    );
    return applyMentionNames(text, names);
  }

  /**
   * Look up display names for collected mention IDs in one parallel wave.
   */
  private async lookupMentionNames(
    userIds: Set<string>,
    channelIds: Set<string>,
    usergroupIds: Set<string>
  ): Promise<SlackMentionNames> {
    if (
      userIds.size === 0 &&
      channelIds.size === 0 &&
      usergroupIds.size === 0
    ) {
      return { channels: new Map(), usergroups: new Map(), users: new Map() };
    }

    const [userLookups, channelLookups, usergroups] = await Promise.all([
      Promise.all(
        [...userIds].map(async (uid) => {
          const info = await this.lookupUser(uid);
          return [uid, info?.displayName ?? uid] as const;
        })
      ),
      Promise.all(
        [...channelIds].map(async (cid) => {
          const name = await this.lookupChannel(cid);
          return [cid, name] as const;
        })
      ),
      this.lookupUsergroups(usergroupIds),
    ]);
    const userNameMap = new Map(userLookups);
    return {
      channels: new Map(channelLookups),
      usergroups,
      users: userNameMap,
    };
  }

  /**
   * Extract link URLs from a Slack event.
   * Uses the `blocks` field (rich_text blocks with link elements) when available,
   * falling back to parsing `<url>` patterns from the body's mrkdwn: layout
   * block text when it forms the body, otherwise the text field.
   */
  protected extractLinks(event: SlackEvent): LinkPreview[] {
    const urls = new Set<string>();
    let hasSectionLink = false;

    // Try blocks first - they contain structured link elements
    if (event.blocks) {
      for (const block of event.blocks) {
        if (block.type === "rich_text" && block.elements) {
          for (const section of block.elements) {
            if (section.elements) {
              for (const element of section.elements) {
                if (element.type === "link" && element.url) {
                  urls.add(element.url);
                  hasSectionLink = true;
                } else if (section.type === "rich_text_list") {
                  for (const child of element.elements ?? []) {
                    if (child.type === "link" && child.url) {
                      urls.add(child.url);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    // Fallback: parse <url> and <url|label> from the mrkdwn the body renders,
    // which is the layout block text when it replaces `text`. List links
    // alone keep this fallback, which also finds `message_mention` links.
    if (!hasSectionLink) {
      urls.clear();
      const body = layoutBlockBody(event);
      const sources = body
        ? body.flatMap((item) => ("mrkdwn" in item ? [item.mrkdwn] : []))
        : [event.text ?? ""];
      for (const source of sources) {
        for (const match of source.matchAll(BRACKETED_URL_PATTERN)) {
          const raw = match[1] as string;
          const pipeIdx = raw.indexOf("|");
          urls.add(pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw);
        }
      }
    }

    // Build unfurl metadata index from legacy attachments
    const unfurls = new Map<
      string,
      {
        title?: string;
        description?: string;
        imageUrl?: string;
        siteName?: string;
      }
    >();
    if (event.attachments) {
      for (const att of event.attachments) {
        const attUrl = att.from_url || att.original_url;
        if (attUrl && (att.title || att.text)) {
          unfurls.set(attUrl, {
            title: att.title,
            description: att.text,
            imageUrl: att.image_url || att.thumb_url,
            siteName: att.service_name,
          });
          urls.add(attUrl);
        }
        // Alert attachments link their title (e.g. the Sentry issue URL);
        // surface it so handlers can reach what the Slack UI links to.
        if (att.title_link && !isForeignAttachment(att)) {
          urls.add(att.title_link);
        }
      }
    }

    return [...urls].map((url) => {
      const preview = this.createLinkPreview(url);
      const unfurl =
        unfurls.get(url) ||
        unfurls.get(url.replace(TRAILING_SLASH_PATTERN, "")) ||
        unfurls.get(`${url}/`);
      if (unfurl) {
        return { ...preview, ...unfurl };
      }
      return preview;
    });
  }

  /**
   * Create a LinkPreview for a URL. If the URL points to a Slack message,
   * includes a `fetchMessage` callback that fetches and parses the linked message.
   */
  protected createLinkPreview(url: string): LinkPreview {
    const match = SLACK_MESSAGE_URL_PATTERN.exec(url);
    if (!match) {
      return { url };
    }

    const channel = match[1] as string;
    const rawTs = match[2] as string;
    // Convert URL timestamp to Slack ts format: insert dot before last 6 digits
    const ts = `${rawTs.slice(0, rawTs.length - 6)}.${rawTs.slice(rawTs.length - 6)}`;
    const threadId = this.encodeThreadId({ channel, threadTs: ts });

    return {
      url,
      fetchMessage: async () => {
        const result = await this._client.conversations.history(
          await this.withToken({
            channel,
            latest: ts,
            inclusive: true,
            limit: 1,
          })
        );

        const messages = (result.messages || []) as SlackEvent[];
        const target = messages.find((msg) => msg.ts === ts);
        if (!target) {
          throw new Error(`Message not found: ${url}`);
        }

        return this.parseSlackMessage(target, threadId);
      },
    };
  }

  /**
   * Whether the message invokes the bot.
   *
   * Slack fires `app_mention` for a bot id that only appears inside code, so the
   * invocation is classified from the message content: a `user` element for the
   * bot outside code, or a `<@U…>` token outside code in mrkdwn content, is a
   * mention. Inline (`style.code`) and preformatted content renders literally,
   * so a bot id there is not.
   *
   * With a `rich_text` block present, the blocks are the rendered copy of
   * `text`, and a bot token in `text` they do not render refers to the bot
   * literally. Other blocks are separate from `text`: a bot reference in them
   * decides, and otherwise `text` is classified as mrkdwn. An attachment is
   * classified from its blocks when it has any, otherwise from its legacy
   * fields.
   *
   * Returns `true` for an invocation and `false` when the content refers to
   * the bot only literally, or not at all on an ordinary message. An
   * `app_mention` with no reference to the known bot id is trusted only when
   * the rendered content shows a mention of some user outside code: Slack saw
   * a mention under an id the adapter does not know, such as the `W…` form an
   * Enterprise Grid workspace emits for a `U…` bot. A reference to the bot
   * beside another user's mention is indistinguishable from that case. Without
   * a bot id, `app_mention` follows the same rule and other messages stay
   * undetermined for the SDK's text-based fallback.
   */
  protected detectSelfMention(
    event: SlackEvent,
    rawText: string,
    attachments: SlackAttachmentContent[]
  ): boolean | undefined {
    return classifySelfMention(event, rawText, attachments, this.botUserId);
  }

  protected async parseSlackMessage(
    event: SlackEvent,
    threadId: string,
    unfurlWaitMs = this.unfurlWaitMs
  ): Promise<Message<unknown>> {
    const isMe = this.isMessageFromSelf(event);

    const rawText = event.text || "";

    // Get user info - for human users we need to look up the display name
    // since Slack events only include the user ID, not the username
    let userName = event.username || "unknown";
    let fullName = event.username || "unknown";
    let email: string | undefined;

    // If we have a user ID but no username, look up the user info
    if (event.user && !event.username) {
      const userInfo = await this.lookupUser(event.user);
      userName = userInfo?.displayName ?? event.user;
      fullName = userInfo?.realName ?? userName;
      email = userInfo?.email;
    }

    // Track thread participants for outgoing mention resolution (skip dupes)
    if (event.user && this.chat) {
      try {
        const participantKey = `slack:thread-participants:${threadId}`;
        const participants = await this.chat
          .getState()
          .getList<string>(participantKey);
        if (!participants.includes(event.user)) {
          await this.chat.getState().appendToList(participantKey, event.user, {
            maxLength: 100,
            ttlMs: SlackAdapter.REVERSE_INDEX_TTL_MS,
          });
        }
      } catch (error) {
        this.logger.warn("Failed to track thread participant", {
          threadId,
          userId: event.user,
          error,
        });
      }
    }

    // Classify the bot's own mention from the raw event before resolution
    // replaces the id markup with display names.
    const attachments = authorAttachments(event).map(attachmentContent);
    const isMention = this.detectSelfMention(event, rawText, attachments);

    const formatted = await this.resolvedContent(event, rawText, attachments);

    return new Message({
      id: event.ts || "",
      threadId,
      text: toPlainText(formatted),
      formatted,
      raw: event,
      isMention,
      author: {
        userId:
          event.user || event.bot_profile?.user_id || event.bot_id || "unknown",
        userName,
        fullName,
        email,
        isBot: !!event.bot_id,
        isSystem: event.user === SLACK_SYSTEM_USER_ID,
        isMe,
      },
      metadata: {
        dateSent: new Date(Number.parseFloat(event.ts || "0") * 1000),
        edited: !!event.edited,
        editedAt: event.edited
          ? new Date(Number.parseFloat(event.edited.ts) * 1000)
          : undefined,
      },
      attachments: (event.files || []).map((file) =>
        this.createAttachment(file, event.team_id ?? event.team)
      ),
      // Chat never passes the bot's own messages to handlers, so they skip
      // the preview lookup.
      links: isMe
        ? this.extractLinks(event)
        : await this.enrichLinks(
            this.extractLinks(event),
            event.channel,
            event.ts,
            unfurlWaitMs
          ),
    });
  }

  protected parseSlackTimestamp(ts: string | undefined): Date | undefined {
    if (!ts) {
      return undefined;
    }
    const value = Number.parseFloat(ts);
    if (Number.isNaN(value)) {
      return undefined;
    }
    return new Date(value * 1000);
  }

  protected async enrichLinks(
    links: LinkPreview[],
    channelId?: string,
    messageTs?: string,
    waitMs = this.unfurlWaitMs
  ): Promise<LinkPreview[]> {
    if (!(this.chat && channelId && messageTs) || links.length === 0) {
      return links;
    }

    const allHaveMetadata = links.every(
      (link) => hasUnfurlMetadata(link) || link.fetchMessage
    );
    if (allHaveMetadata) {
      return links;
    }

    // slack delivers unfurled attachments via a separate message_changed event
    // that lands ~100-2000ms after the original event. poll briefly so the
    // handler sees enriched links instead of bare urls.
    // performance.now() is monotonic, so a system clock change can't extend
    // the wait.
    const deadline = performance.now() + waitMs;
    const state = this.chat.getState();
    let stored: Record<string, SlackUnfurl> | null = null;
    while (true) {
      try {
        stored = await state.get<Record<string, SlackUnfurl>>(
          this.unfurlCacheKey(channelId, messageTs)
        );
      } catch (error) {
        this.logger.warn("Failed to read cached link previews", {
          channelId,
          messageTs,
          error,
        });
        return links;
      }
      const remaining = deadline - performance.now();
      if (stored || remaining <= 0) {
        break;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(UNFURL_POLL_MS, remaining))
      );
    }
    if (!stored) {
      return links;
    }

    return links.map((link) => {
      if (hasUnfurlMetadata(link)) {
        return link;
      }
      const unfurl =
        stored[link.url] ||
        stored[link.url.replace(TRAILING_SLASH_PATTERN, "")] ||
        stored[`${link.url}/`];
      if (unfurl) {
        return { ...link, ...unfurl };
      }
      return link;
    });
  }

  /**
   * Create an Attachment object from a Slack file.
   * Only Slack-hosted files use the bot token for downloads.
   */
  protected createAttachment(
    file: NonNullable<SlackEvent["files"]>[number],
    teamId?: string
  ): Attachment {
    const url = file.url_private;
    const slackHosted = isSlackHostedFile(file);
    // Capture per-request context (token + Enterprise Grid info) from the
    // active webhook context so fetchData can run later without being inside
    // the AsyncLocalStorage frame, and rehydrateAttachment can resolve tokens
    // through the same lookup logic on a different process invocation.
    const reqCtx = this.requestContext.getStore();
    const ctxToken = reqCtx?.token;
    const ctxEnterpriseId = reqCtx?.enterpriseId;
    const ctxIsEnterpriseInstall = reqCtx?.isEnterpriseInstall;

    // Determine type based on mimetype
    let type: Attachment["type"] = "file";
    if (file.mimetype?.startsWith("image/")) {
      type = "image";
    } else if (file.mimetype?.startsWith("video/")) {
      type = "video";
    } else if (file.mimetype?.startsWith("audio/")) {
      type = "audio";
    }

    const fetchMeta: Record<string, string> = {};
    if (url) {
      fetchMeta.url = url;
      fetchMeta.slackHosted = String(slackHosted);
    }
    if (teamId) {
      fetchMeta.teamId = teamId;
    }
    if (ctxEnterpriseId) {
      fetchMeta.enterpriseId = ctxEnterpriseId;
    }
    if (ctxIsEnterpriseInstall) {
      fetchMeta.isEnterpriseInstall = "true";
    }

    return {
      type,
      url,
      name: file.name,
      mimeType: file.mimetype,
      size: file.size,
      width: file.original_w,
      height: file.original_h,
      fetchMetadata: Object.keys(fetchMeta).length > 0 ? fetchMeta : undefined,
      fetchData: url
        ? async () =>
            this.fetchSlackFile(
              url,
              slackHosted ? () => ctxToken ?? this.getToken() : undefined
            )
        : undefined,
    };
  }

  protected async fetchSlackFile(
    url: string,
    token?: SlackBotToken
  ): Promise<Buffer> {
    let value: string | undefined;
    if (token && isSlackAuthUrl(url, this.slackApiUrl)) {
      value = typeof token === "function" ? await token() : token;
    }
    try {
      return await downloadAttachment(url, {
        adapter: "slack",
        // The bot token is sent only on hops to trusted Slack origins, so a
        // redirect cannot carry it to another host.
        headers: (target) =>
          value && isSlackAuthUrl(target.href, this.slackApiUrl)
            ? { authorization: `Bearer ${value}` }
            : undefined,
        transport: this.createFileTransport(),
        onResponse: (response) => {
          const contentType = response.headers["content-type"] ?? "";
          if (contentType.includes("text/html")) {
            throw new NetworkError(
              "slack",
              "Failed to download file from Slack: received HTML login page instead of file data. " +
                `Ensure your Slack app has the "files:read" OAuth scope. ` +
                `URL: ${url}`
            );
          }
        },
      });
    } catch (error) {
      if (error instanceof NetworkError) {
        throw error;
      }
      throw new NetworkError(
        "slack",
        "Failed to fetch Slack file",
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * Transport used for guarded file downloads. Subclasses can return a
   * custom AttachmentTransport, overriding the configured fileTransport.
   */
  protected createFileTransport(): AttachmentTransport | undefined {
    return this.configuredFileTransport;
  }

  rehydrateAttachment(
    attachment: Attachment,
    context?: { raw: unknown; index: number }
  ): Attachment {
    const url = attachment.fetchMetadata?.url ?? attachment.url;
    const marker = attachment.fetchMetadata?.slackHosted;
    // Older queue entries retain the original files in attachment order.
    const file =
      context &&
      (context.raw as SlackEvent | undefined)?.files?.[context.index];
    const slackHosted =
      marker === "true" ||
      (marker === undefined &&
        file &&
        file.url_private === url &&
        isSlackHostedFile(file));
    const teamId = attachment.fetchMetadata?.teamId;
    const enterpriseId = attachment.fetchMetadata?.enterpriseId;
    const isEnterpriseInstall =
      attachment.fetchMetadata?.isEnterpriseInstall === "true";
    if (!url) {
      return attachment;
    }
    return {
      ...attachment,
      fetchData: async () => {
        if (!slackHosted) {
          return this.fetchSlackFile(url);
        }
        return this.fetchSlackFile(url, async () => {
          const installationId = isEnterpriseInstall ? enterpriseId : teamId;
          if (installationId) {
            // Route through resolveTokenForTeam so installationProvider (when
            // configured) is honored — otherwise this falls back to internal
            // state via getInstallation, matching the prior behavior.
            const ctx = await this.resolveTokenForTeam(
              installationId,
              isEnterpriseInstall
            );
            if (!ctx) {
              throw new AuthenticationError(
                "slack",
                `Installation not found for ${
                  isEnterpriseInstall ? "enterprise" : "team"
                } ${installationId}`
              );
            }
            return ctx.token;
          }
          return this.getToken();
        });
      },
    };
  }

  /**
   * Resolve @name mentions in text to Slack <@USER_ID> format using the
   * reverse user cache. When multiple users share a display name, prefers
   * the one who is a participant in the given thread.
   */
  protected async resolveOutgoingMentions(
    text: string,
    threadId: string
  ): Promise<string> {
    if (!this.chat) {
      return text;
    }
    const state = this.chat.getState();
    const mentions = new Map<string, string[]>();

    replaceBareMentions(text, (mention, name) => {
      if (SLACK_USER_ID_EXACT_PATTERN.test(name)) {
        return mention;
      }
      if (!mentions.has(name.toLowerCase())) {
        mentions.set(name.toLowerCase(), []);
      }
      return mention;
    });

    if (mentions.size === 0) {
      return text;
    }

    // Look up user IDs for each mentioned name
    for (const name of mentions.keys()) {
      const userIds = await state.getList<string>(
        `slack:user-by-name:${this.installationCacheScope()}${name}`
      );
      // Dedup
      const unique = [...new Set(userIds)];
      mentions.set(name, unique);
    }

    // Load thread participants only if needed (ambiguous mentions)
    let participants: Set<string> | null = null;
    const needsParticipants = [...mentions.values()].some(
      (ids) => ids.length > 1
    );
    if (needsParticipants) {
      const participantList = await state.getList<string>(
        `slack:thread-participants:${threadId}`
      );
      participants = new Set(participantList);
    }

    return replaceBareMentions(text, (mention, name) => {
      if (SLACK_USER_ID_EXACT_PATTERN.test(name)) {
        return mention;
      }

      const userIds = mentions.get(name.toLowerCase());
      if (!userIds || userIds.length === 0) {
        return mention;
      }
      if (userIds.length === 1) {
        return `<@${userIds[0]}>`;
      }
      // Disambiguate using thread participants
      if (participants) {
        const inThread = userIds.filter((id) => participants.has(id));
        if (inThread.length === 1) {
          return `<@${inThread[0]}>`;
        }
      }
      return mention;
    });
  }

  /**
   * Pre-process an outgoing message to resolve @name mentions before rendering.
   */
  protected async resolveMessageMentions(
    message: AdapterPostableMessage,
    threadId: string
  ): Promise<AdapterPostableMessage> {
    if (!this.chat) {
      return message;
    }
    if (typeof message === "string") {
      return this.resolveOutgoingMentions(message, threadId);
    }
    if (typeof message === "object" && message !== null) {
      if (
        "raw" in message &&
        typeof (message as { raw: unknown }).raw === "string"
      ) {
        return {
          ...message,
          raw: await this.resolveOutgoingMentions(
            (message as { raw: string }).raw,
            threadId
          ),
        };
      }
      if (
        "markdown" in message &&
        typeof (message as { markdown: unknown }).markdown === "string"
      ) {
        return {
          ...message,
          markdown: await this.resolveOutgoingMentions(
            (message as { markdown: string }).markdown,
            threadId
          ),
        };
      }
    }
    // AST, Card, or other formats — pass through unchanged
    return message;
  }

  private async sendReply<T>(
    threadId: string,
    message: AdapterPostableMessage,
    send: (body: ReplyPayload, unchanged?: boolean) => Promise<T>,
    resolved?: ContextBlock | null
  ): Promise<T> {
    const card = extractCard(message);
    const payload = card
      ? {
          blocks: cardToBlockKit(card),
          text: resolveCardFallbackText(message, card),
        }
      : this.formatConverter.toSlackPayload(message);
    const stream =
      typeof message === "object" && "streamMetadata" in message
        ? message.streamMetadata
        : undefined;
    const body =
      this.footer && stream !== "pending" && resolved !== null
        ? replyBlocks(payload)
        : undefined;
    if (
      this.footer &&
      body &&
      body.blocks.length < LIMITS.blocks &&
      stream !== "pending"
    ) {
      const footer =
        resolved ??
        (await resolveFooter(this.footer, { ...stream?.usage, threadId }));
      if (footer) {
        try {
          return await send({
            text: body.text,
            blocks: [...body.blocks, { ...footer }],
          });
        } catch (error) {
          // Retry only an explicit block rejection, never an ambiguous network failure.
          if (
            !BLOCKS_REJECTED_ERRORS.has(slackPlatformErrorCode(error) ?? "")
          ) {
            throw error;
          }
        }
      }
    }
    try {
      return await send(
        payload,
        typeof stream === "object" && stream.unchanged
      );
    } catch (error) {
      throw "blocks" in payload
        ? enrichInvalidBlocksError(error, payload.blocks, this.logger)
        : error;
    }
  }

  postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<unknown>> {
    return this.postReply(threadId, message);
  }

  private async postReply(
    threadId: string,
    _message: AdapterPostableMessage,
    resolved?: ContextBlock | null
  ): Promise<RawMessage<unknown>> {
    const message = await this.resolveMessageMentions(_message, threadId);
    const { channel, threadTs: rawThreadTs } = this.decodeThreadId(threadId);
    this.assertCodeTurnRunning(channel);
    const threadTs =
      rawThreadTs || this.codeChannels?.replyThread(channel) || undefined;

    try {
      let uploadedFileIds: string[] | undefined;

      // Check for files to upload
      const files = extractFiles(message);
      if (files.length > 0) {
        // Upload files first (they're shared to the channel automatically)
        uploadedFileIds = await this.uploadFiles(files, channel, threadTs);

        // If message only has files (no text/card), return early
        const hasText =
          typeof message === "string" ||
          (typeof message === "object" &&
            message !== null &&
            (("raw" in message && message.raw) ||
              ("markdown" in message && message.markdown) ||
              ("ast" in message && message.ast)));
        const card = extractCard(message);

        if (!(hasText || card)) {
          // Return a synthetic message ID since files.uploadV2 handles sharing
          return {
            id: `file-${Date.now()}`,
            threadId,
            raw: { files, uploadedFileIds },
          };
        }
      }

      const result = await this.sendReply(
        threadId,
        message,
        async (body) => {
          this.assertCodeTurnRunning(channel);
          return this._client.chat.postMessage(
            await this.withWriteToken({
              channel,
              thread_ts: threadTs,
              ...body,
              unfurl_links: false,
              unfurl_media: false,
            })
          );
        },
        resolved
      );

      this.logger.debug("Slack API: chat.postMessage response", {
        messageId: result.ts,
        ok: result.ok,
      });

      return {
        id: result.ts as string,
        threadId,
        raw:
          uploadedFileIds === undefined
            ? result
            : { ...result, uploadedFileIds },
      };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  async postEphemeral(
    threadId: string,
    userId: string,
    _message: AdapterPostableMessage
  ): Promise<EphemeralMessage> {
    const message = await this.resolveMessageMentions(_message, threadId);
    const { channel, threadTs: rawThreadTs } = this.decodeThreadId(threadId);
    this.assertCodeTurnRunning(channel);
    const threadTs =
      rawThreadTs || this.codeChannels?.replyThread(channel) || undefined;

    try {
      // Check if message contains a card
      const card = extractCard(message);

      if (card) {
        // Render card as Block Kit
        const blocks = cardToBlockKit(card);
        const fallbackText = resolveCardFallbackText(message, card);

        this.logger.debug("Slack API: chat.postEphemeral (blocks)", {
          channel,
          threadTs,
          userId,
          blockCount: blocks.length,
        });

        const result = await this._client.chat.postEphemeral(
          await this.withWriteToken({
            channel,
            thread_ts: threadTs,
            user: userId,
            text: fallbackText,
            blocks,
          })
        );

        this.logger.debug("Slack API: chat.postEphemeral response", {
          messageTs: result.message_ts,
          ok: result.ok,
        });

        return {
          id: result.message_ts || "",
          threadId,
          usedFallback: false,
          raw: result,
        };
      }

      const payload = this.formatConverter.toSlackPayload(message);

      this.logger.debug("Slack API: chat.postEphemeral", {
        channel,
        threadTs,
        userId,
        payloadKey: "markdown_text" in payload ? "markdown_text" : "text",
      });

      const result = await this._client.chat.postEphemeral(
        await this.withWriteToken({
          channel,
          thread_ts: threadTs,
          user: userId,
          ...payload,
        })
      );

      this.logger.debug("Slack API: chat.postEphemeral response", {
        messageTs: result.message_ts,
        ok: result.ok,
      });

      return {
        id: result.message_ts || "",
        threadId,
        usedFallback: false,
        raw: result,
      };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  async scheduleMessage(
    threadId: string,
    _message: AdapterPostableMessage,
    options: { postAt: Date }
  ): Promise<ScheduledMessage> {
    const message = await this.resolveMessageMentions(_message, threadId);
    const { channel, threadTs: rawThreadTs } = this.decodeThreadId(threadId);
    this.assertCodeTurnRunning(channel);
    const threadTs =
      rawThreadTs || this.codeChannels?.replyThread(channel) || undefined;
    const postAtUnix = Math.floor(options.postAt.getTime() / 1000);

    if (postAtUnix <= Math.floor(Date.now() / 1000)) {
      throw new ValidationError("slack", "postAt must be in the future");
    }

    // File uploads are not supported by chat.scheduleMessage
    const files = extractFiles(message);
    if (files.length > 0) {
      throw new ValidationError(
        "slack",
        "File uploads are not supported in scheduled messages"
      );
    }

    // For multi-workspace mode, snapshot the per-team token from the active
    // request context — cancel() may run outside the AsyncLocalStorage frame.
    // For single-workspace mode, defer resolution so cancel() picks up the
    // current token (supporting rotation).
    const ctxToken = this.requestContext.getStore()?.token;
    const resolveCancelToken = ctxToken
      ? () => Promise.resolve(ctxToken)
      : () => this.getToken();
    const token = ctxToken ?? (await this.getToken());
    this.assertCodeTurnRunning(channel);
    const cancel = async (scheduledMessageId: string) => {
      try {
        await this._client.chat.deleteScheduledMessage({
          token: await resolveCancelToken(),
          channel,
          scheduled_message_id: scheduledMessageId,
        });
      } catch (error) {
        this.handleSlackError(error);
      }
    };

    try {
      const card = extractCard(message);

      if (card) {
        const blocks = cardToBlockKit(card);
        const fallbackText = resolveCardFallbackText(message, card);

        this.logger.debug("Slack API: chat.scheduleMessage (blocks)", {
          channel,
          threadTs,
          postAt: postAtUnix,
          blockCount: blocks.length,
        });

        const result = await this._client.chat.scheduleMessage({
          token,
          channel,
          thread_ts: threadTs,
          post_at: postAtUnix,
          text: fallbackText,
          blocks,
          unfurl_links: false,
          unfurl_media: false,
        });

        const scheduledMessageId = result.scheduled_message_id as string;

        return {
          scheduledMessageId,
          channelId: channel,
          postAt: options.postAt,
          raw: result,
          cancel: () => cancel(scheduledMessageId),
        };
      }

      const payload = this.formatConverter.toSlackPayload(message);

      this.logger.debug("Slack API: chat.scheduleMessage", {
        channel,
        threadTs,
        postAt: postAtUnix,
        payloadKey: "markdown_text" in payload ? "markdown_text" : "text",
      });

      const result = await this._client.chat.scheduleMessage({
        token,
        channel,
        thread_ts: threadTs,
        post_at: postAtUnix,
        ...payload,
        unfurl_links: false,
        unfurl_media: false,
      });

      const scheduledMessageId = result.scheduled_message_id as string;

      return {
        scheduledMessageId,
        channelId: channel,
        postAt: options.postAt,
        raw: result,
        cancel: () => cancel(scheduledMessageId),
      };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  async openModal(
    triggerId: string,
    modal: ModalElement,
    contextId?: string
  ): Promise<{ viewId: string }> {
    const metadata = encodeModalMetadata({
      contextId,
      privateMetadata: modal.privateMetadata,
    });
    const view = modalToSlackView(modal, metadata);

    this.logger.debug("Slack API: views.open", {
      triggerId,
      callbackId: modal.callbackId,
    });

    try {
      const result = await this._client.views.open(
        await this.withToken({
          trigger_id: triggerId,
          view,
        })
      );

      this.logger.debug("Slack API: views.open response", {
        viewId: result.view?.id,
        ok: result.ok,
      });

      return { viewId: result.view?.id as string };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  async updateModal(
    viewId: string,
    modal: ModalElement
  ): Promise<{ viewId: string }> {
    const view = modalToSlackView(modal);

    this.logger.debug("Slack API: views.update", {
      viewId,
      callbackId: modal.callbackId,
    });

    try {
      const result = await this._client.views.update(
        await this.withToken({
          view_id: viewId,
          view,
        })
      );

      this.logger.debug("Slack API: views.update response", {
        viewId: result.view?.id,
        ok: result.ok,
      });

      return { viewId: result.view?.id as string };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  /**
   * Upload files to Slack and share them to a channel.
   * Returns the file IDs of uploaded files.
   */
  protected async uploadFiles(
    files: FileUpload[],
    channel: string,
    threadTs?: string
  ): Promise<string[]> {
    const bufferResults = await Promise.all(
      files.map(async (file) => {
        try {
          const fileBuffer = await toBuffer(file.data, { platform: "slack" });
          if (!fileBuffer) {
            return null;
          }
          return { file: fileBuffer, filename: file.filename };
        } catch (error) {
          this.logger.error("Failed to convert file to buffer", {
            filename: file.filename,
            error,
          });
          return null;
        }
      })
    );
    const fileUploads = bufferResults.filter(
      (result): result is NonNullable<typeof result> => result !== null
    );
    if (fileUploads.length === 0) {
      return [];
    }
    this.logger.debug("Slack API: files.uploadV2 (batch)", {
      fileCount: fileUploads.length,
      filenames: fileUploads.map((f) => f.filename),
    });

    // biome-ignore lint/suspicious/noExplicitAny: Slack API types don't match actual usage
    const uploadArgs: any = { channel_id: channel, file_uploads: fileUploads };
    if (threadTs) {
      uploadArgs.thread_ts = threadTs;
    }
    uploadArgs.token = await this.getToken();
    this.assertCodeTurnRunning(channel);
    const result = (await this._client.files.uploadV2(uploadArgs)) as {
      ok: boolean;
      files?: Array<{ files?: Array<{ id?: string }> }>;
    };
    this.logger.debug("Slack API: files.uploadV2 response", { ok: result.ok });
    const fileIds: string[] = [];
    if (result.files?.[0]?.files) {
      for (const uploadedFile of result.files[0].files) {
        if (uploadedFile.id) {
          fileIds.push(uploadedFile.id);
        }
      }
    }

    return fileIds;
  }

  async editMessage(
    threadId: string,
    messageId: string,
    _message: AdapterPostableMessage
  ): Promise<RawMessage<unknown>> {
    const message = await this.resolveMessageMentions(_message, threadId);
    this.assertCodeTurnRunning(this.decodeThreadId(threadId).channel);
    const ephemeral = this.decodeEphemeralMessageId(messageId);
    if (ephemeral) {
      const { threadTs } = this.decodeThreadId(threadId);
      const result = await this.sendToResponseUrl(
        ephemeral.responseUrl,
        "replace",
        {
          message,
          threadTs,
        }
      );
      return {
        id: ephemeral.messageTs,
        threadId,
        raw: { ephemeral: true, ...result },
      };
    }
    if (messageId.startsWith("ephemeral:")) {
      throw new ValidationError("slack", "Invalid Slack ephemeral message ID");
    }

    const { channel } = this.decodeThreadId(threadId);

    try {
      const result = await this.sendReply(
        threadId,
        message,
        async (body, unchanged) => {
          this.assertCodeTurnRunning(channel);
          if (unchanged) {
            return;
          }
          return this._client.chat.update(
            await this.withWriteToken({ channel, ts: messageId, ...body })
          );
        }
      );

      // A metadata-only edit didn't produce a footer. Keep the delivered text.
      if (!result) {
        return { id: messageId, threadId, raw: null };
      }
      this.logger.debug("Slack API: chat.update response", {
        messageId: result.ts,
        ok: result.ok,
      });

      return {
        id: result.ts as string,
        threadId,
        raw: result,
      };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  // ===========================================================================
  // PostableObject (Plan, etc.) support
  // ===========================================================================

  async postObject(
    threadId: string,
    kind: string,
    data: unknown
  ): Promise<RawMessage<unknown>> {
    if (kind !== "plan") {
      // Unsupported kind — post as plain text fallback
      return this.postMessage(threadId, `[${kind}]`);
    }

    const plan = data as PlanModel;
    const { channel, threadTs: rawThreadTs } = this.decodeThreadId(threadId);
    this.assertCodeTurnRunning(channel);
    const threadTs =
      rawThreadTs || this.codeChannels?.replyThread(channel) || undefined;
    const text = this.renderPlanFallbackText(plan);
    const blocks = this.planToBlockKit(plan);

    try {
      this.logger.debug("Slack API: chat.postMessage (plan)", {
        channel,
        threadTs,
        blockCount: blocks.length,
      });
      const result = await this._client.chat.postMessage(
        await this.withWriteToken({
          channel,
          thread_ts: threadTs,
          text,
          // biome-ignore lint/suspicious/noExplicitAny: Block Kit blocks are platform-specific
          blocks: blocks as any[],
          unfurl_links: false,
          unfurl_media: false,
        })
      );
      return { id: result.ts as string, threadId, raw: result };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  async editObject(
    threadId: string,
    messageId: string,
    kind: string,
    data: unknown
  ): Promise<RawMessage<unknown>> {
    if (kind !== "plan") {
      // Unsupported kind — edit as plain text fallback
      return this.editMessage(threadId, messageId, `[${kind}]`);
    }

    const plan = data as PlanModel;
    const { channel } = this.decodeThreadId(threadId);
    this.assertCodeTurnRunning(channel);
    const text = this.renderPlanFallbackText(plan);
    const blocks = this.planToBlockKit(plan);

    try {
      this.logger.debug("Slack API: chat.update (plan)", {
        channel,
        messageId,
        blockCount: blocks.length,
      });
      const result = await this._client.chat.update(
        await this.withWriteToken({
          channel,
          ts: messageId,
          text,
          // biome-ignore lint/suspicious/noExplicitAny: Block Kit blocks are platform-specific
          blocks: blocks as any[],
        })
      );

      return { id: result.ts as string, threadId, raw: result };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  protected renderPlanFallbackText(plan: PlanModel): string {
    const lines: string[] = [];
    lines.push(plan.title || "Plan");
    for (const task of plan.tasks) {
      lines.push(`- (${task.status}) ${task.title}`);
    }
    return lines.join("\n");
  }

  protected planToBlockKit(plan: PlanModel): unknown[] {
    const tasks = plan.tasks.map((task: PlanModel["tasks"][number]) => {
      const details = this.planContentToRichText(task.details);
      const output = this.planContentToRichText(task.output);
      return {
        type: "task_card",
        task_id: task.id,
        title: task.title,
        status: task.status,
        ...(details ? { details } : null),
        ...(output ? { output } : null),
      };
    });
    return [
      {
        type: "plan",
        title: plan.title || "Plan",
        tasks,
      },
    ];
  }

  protected planContentToPlainText(content: PlanContent | undefined): string {
    if (!content) {
      return "";
    }
    if (Array.isArray(content)) {
      return content.join("\n");
    }
    if (typeof content === "string") {
      return content;
    }
    if ("markdown" in content) {
      return toPlainText(parseMarkdown(content.markdown));
    }
    if ("ast" in content) {
      return toPlainText(content.ast);
    }
    return "";
  }

  protected planContentToRichText(
    content: PlanContent | undefined
  ): { type: "rich_text"; elements: unknown[] } | undefined {
    if (!content) {
      return undefined;
    }
    if (Array.isArray(content)) {
      return {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_list",
            style: "bullet",
            elements: content.map((item) => ({
              type: "rich_text_section",
              elements: [{ type: "text", text: String(item) }],
            })),
          },
        ],
      };
    }
    const text = this.planContentToPlainText(content);
    if (!text) {
      return undefined;
    }
    return {
      type: "rich_text",
      elements: [
        {
          type: "rich_text_section",
          elements: [{ type: "text", text }],
        },
      ],
    };
  }

  // ===========================================================================
  // Message deletion and reactions
  // ===========================================================================

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const ephemeral = this.decodeEphemeralMessageId(messageId);
    if (ephemeral) {
      await this.sendToResponseUrl(ephemeral.responseUrl, "delete");
      return;
    }
    if (messageId.startsWith("ephemeral:")) {
      throw new ValidationError("slack", "Invalid Slack ephemeral message ID");
    }
    const { channel } = this.decodeThreadId(threadId);

    try {
      this.logger.debug("Slack API: chat.delete", { channel, messageId });

      await this._client.chat.delete(
        await this.withToken({
          channel,
          ts: messageId,
        })
      );

      this.logger.debug("Slack API: chat.delete response", { ok: true });
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  async addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    const { channel } = this.decodeThreadId(threadId);
    // Convert emoji (EmojiValue or string) to Slack format, strip colons
    const slackEmoji = defaultEmojiResolver.toSlack(emoji);
    const name = slackEmoji.replace(/:/g, "");

    try {
      this.logger.debug("Slack API: reactions.add", {
        channel,
        messageId,
        emoji: name,
      });

      await this._client.reactions.add(
        await this.withToken({
          channel,
          timestamp: messageId,
          name,
        })
      );

      this.logger.debug("Slack API: reactions.add response", { ok: true });
    } catch (error) {
      if (slackPlatformErrorCode(error) === "already_reacted") {
        return;
      }
      this.handleSlackError(error);
    }
  }

  async removeReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    const { channel } = this.decodeThreadId(threadId);
    // Convert emoji (EmojiValue or string) to Slack format, strip colons
    const slackEmoji = defaultEmojiResolver.toSlack(emoji);
    const name = slackEmoji.replace(/:/g, "");

    try {
      this.logger.debug("Slack API: reactions.remove", {
        channel,
        messageId,
        emoji: name,
      });

      await this._client.reactions.remove(
        await this.withToken({
          channel,
          timestamp: messageId,
          name,
        })
      );

      this.logger.debug("Slack API: reactions.remove response", { ok: true });
    } catch (error) {
      if (slackPlatformErrorCode(error) === "no_reaction") {
        return;
      }
      this.handleSlackError(error);
    }
  }

  /**
   * Show typing indicator with optional custom status.
   *
   * When status is provided, uses Slack's assistant.threads.setStatus API
   * to show custom loading text (requires Agents & AI Apps feature and assistant:write scope).
   * The status auto-clears when a message is posted to the thread.
   *
   * When status is not provided, defaults to "Typing..." with default loading messages.
   *
   * @param threadId - The thread to show the indicator in
   * @param status - Optional custom status message (e.g., "Searching documents...")
   */
  async startTyping(
    threadId: string,
    status?: string,
    options?: TypingOptions
  ): Promise<void> {
    const decoded = this.decodeThreadId(threadId);
    const { channel, threadTs } = decoded;
    if (this.codeChannels?.isStopped(channel)) {
      return;
    }
    const isCode = await this.isCodeSession(decoded);
    if (!(threadTs || isCode)) {
      this.logger.debug("Slack: startTyping skipped - no thread context");
      return;
    }
    if (isCode || (this.agentView && !status)) {
      const sessionStatus = status === "" ? "active" : "processing";
      this.logger.debug("Slack API: agents.sessions.setStatus", {
        channel,
        threadTs,
        status: sessionStatus,
        // Slack accepts only lifecycle states for a code channel.
        ...(isCode && status ? { ignoredStatusText: status } : {}),
      });
      try {
        await this.setSessionStatus(channel, threadTs, sessionStatus, {
          initiatorUserId: options?.initiatorUserId,
        });
      } catch (error) {
        this.logger.warn("Slack API: agents.sessions.setStatus failed", {
          channel,
          threadTs,
          error,
        });
      }
      return;
    }

    // A custom status is surfaced through the legacy Assistants API: its
    // compatibility bridge renders the text in the agent-session loading UX,
    // while `agents.sessions.setStatus` only supports lifecycle states.
    this.logger.debug("Slack API: assistant.threads.setStatus", {
      channel,
      threadTs,
      status,
    });
    try {
      const loadingMessages = status
        ? [status]
        : (this.loadingMessages ?? ["Typing..."]);
      await this._client.assistant.threads.setStatus(
        await this.withWriteToken({
          channel_id: channel,
          thread_ts: threadTs,
          status: status ?? this.loadingMessages?.[0] ?? "Typing...",
          loading_messages: loadingMessages,
        })
      );
      if (this.agentView) {
        this.codeChannels?.trackProcessing(channel, threadTs, true);
      }
    } catch (error) {
      this.logger.warn("Slack API: assistant.threads.setStatus failed", {
        channel,
        threadTs,
        error,
      });
    }
  }

  async endTyping(
    threadId: string,
    status: AgentSessionStatus = "active"
  ): Promise<void> {
    if (!(this.agentView || this.codeChannels)) {
      return;
    }
    const decoded = this.decodeThreadId(threadId);
    const { channel, threadTs } = decoded;
    if (this.codeChannels?.isStopped(channel)) {
      return;
    }
    if (
      !((await this.isCodeSession(decoded)) || (this.agentView && threadTs))
    ) {
      return;
    }
    try {
      await this.setSessionStatus(channel, threadTs, status);
    } catch (error) {
      this.logger.warn("Slack API: agents.sessions.setStatus failed", {
        channel,
        threadTs,
        error,
      });
    }
  }

  /**
   * Stream a message using Slack's native streaming API.
   *
   * Consumes an async iterable of text chunks and/or structured StreamChunk
   * objects (task_update, plan_update, markdown_text) and streams them to Slack.
   *
   * Plain strings are rendered through StreamingMarkdownRenderer for safe
   * incremental markdown. StreamChunk objects are passed directly to Slack's
   * streaming API as chunk payloads, enabling native task progress cards
   * and plan displays in the Slack AI Assistant UI.
   *
   * Slack finalizes a native stream 10 minutes after it starts, so a reply
   * that streams longer than `streamSegmentMaxAgeMs` is finalized and
   * continued in a new message, as is one that would pass Slack's
   * 12,000-character limit on a stream's text or 100-row limit on a table.
   * The returned `id` is the last message of the reply, and `messageIds`
   * lists every message of the reply in order.
   *
   * Falls back to post-and-edit when the thread lacks native stream context.
   */
  async stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<SlackStreamResult | null> {
    const open: StreamCleanup = {};
    try {
      return await this.streamSegments(threadId, textStream, options, open);
    } catch (error) {
      await open.close?.();
      throw open.userStop?.(error) ?? error;
    }
  }

  private async streamSegments(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options: StreamOptions | undefined,
    open: StreamCleanup
  ): Promise<SlackStreamResult | null> {
    const started = Date.now();
    const metadata =
      options?.getStreamMetadata ??
      (() => ({ durationMs: Date.now() - started }));
    const decoded = this.decodeThreadId(threadId);
    const { channel, threadTs: rawThreadTs } = decoded;
    const threadTs =
      rawThreadTs || this.codeChannels?.replyThread(channel) || undefined;
    const isCodeChannel = await this.isCodeSession(decoded);
    const managesSession = this.agentView || isCodeChannel;
    const codeSignal = this.codeChannels?.signal(channel);
    // Slack owns the final status after a Code session stops. Returning null
    // would let the caller post a fallback, even if the source ended cleanly.
    const checkCodeAbort = () => {
      if (isCodeChannel) {
        this.assertCodeTurnRunning(channel);
        options?.signal?.throwIfAborted();
      }
    };
    checkCodeAbort();
    if (!(threadTs || isCodeChannel)) {
      this.logger.debug("Slack: using fallback stream - no thread context");
      return null;
    }
    if (
      !(
        channel.startsWith("D") ||
        (options?.recipientUserId && options?.recipientTeamId)
      )
    ) {
      this.logger.debug("Slack: using fallback stream - no recipient context");
      return null;
    }
    if (!this.nativeStreaming || this.nativeStreamingBroken) {
      this.logger.debug(
        "Slack: using fallback stream - native streaming disabled",
        {
          configured: this.nativeStreaming,
          broken: this.nativeStreamingBroken,
        }
      );
      return null;
    }
    this.logger.debug("Slack: starting stream", { channel, threadTs });

    const token = await this.getToken();
    checkCodeAbort();
    // @slack/web-api 7.18 still requires thread_ts in its types, but Slack
    // Code supports top-level streams when the field is absent.
    const createStreamer = () =>
      this._client.chatStream({
        channel,
        ...(threadTs && { thread_ts: threadTs }),
        ...(options?.recipientUserId && {
          recipient_user_id: options.recipientUserId,
        }),
        ...(options?.recipientTeamId && {
          recipient_team_id: options.recipientTeamId,
        }),
        ...(options?.taskDisplayMode && {
          task_display_mode: options.taskDisplayMode,
        }),
      } as Parameters<WebClient["chatStream"]>[0]);
    // One native Slack stream (a "segment") is open at a time. Slack finalizes
    // a stream 10 minutes after it starts, however often it is appended to,
    // so a long reply is finalized earlier and continued in a fresh segment
    // (see rotateSegment). `startedAt` is
    // stamped by the first API call that succeeds on the segment, which is
    // when Slack's expiry clock starts; until then the ChatStreamer only
    // buffers text locally.
    const segment: {
      streamer: ReturnType<typeof createStreamer>;
      closed: boolean;
      startedAt: number | undefined;
      /** Prefix of `text` that Slack has accepted. */
      confirmedMarkdown: string;
      /** Blocks Slack accepted from `blocks` chunks, in order. */
      blocks: StreamedBlocks[];
      /**
       * Upper bound on what `blocks` use of Slack's character limit. Slack
       * counts the text inside them, which their JSON always covers.
       */
      blocksLength: number;
      /**
       * Flush the next text append immediately instead of buffering it, so a
       * segment opened by rotation becomes visible with its first text.
       */
      flushNextAppend: boolean;
      /**
       * Code fence opening line to send before the segment's first text,
       * when the previous segment was cut inside a fenced block.
       */
      reopenFence: string;
      /**
       * Table header and separator rows to send before the segment's first
       * text if that text continues the table cut by the previous segment.
       */
      tableHeader: string;
      /**
       * The markdown_text handed to the streamer, including text still in its
       * buffer, which a later append or stop sends.
       */
      text: string;
    } = {
      streamer: createStreamer(),
      closed: false,
      startedAt: undefined,
      confirmedMarkdown: "",
      blocks: [],
      blocksLength: 0,
      flushNextAppend: false,
      reopenFence: "",
      tableHeader: "",
      text: "",
    };
    // Slack rejects appends once the user presses Stop, which can reach this
    // call before the stop event aborts the turn.
    open.userStop = (error) =>
      isCodeChannel && slackPlatformErrorCode(error) === STREAM_STOPPED_ERROR
        ? this.codeChannels?.userStopped(channel)
        : undefined;
    // Slack finalizes the stream for a stop pressed in the code channel. Any
    // other stop of the turn leaves the stream open until it expires.
    open.close = async () => {
      const turnStopped = [codeSignal, options?.signal].some(
        (signal) => abortSource(signal)?.type === "turn"
      );
      if (
        segment.closed ||
        !(isCodeChannel && turnStopped && segment.streamer.ts)
      ) {
        return;
      }
      try {
        // The SDK's stop() would also send the text it still buffers.
        await this._client.chat.stopStream({
          token,
          channel,
          ts: segment.streamer.ts,
          session_status: "active",
        } as ChatStopStreamArguments & { session_status: AgentSessionStatus });
      } catch (error) {
        this.logger.warn(
          "Slack: could not close the stream of a stopped turn",
          {
            channel,
            error,
          }
        );
      }
    };
    let rotations = 0;
    let rotateBeforeNextChunk = false;
    /** Message IDs of the segments finalized so far, in order. */
    const finalizedMessageIds: string[] = [];
    const toStreamResult = (
      message: RawMessage<unknown> | null
    ): SlackStreamResult | null =>
      message && {
        ...message,
        messageIds: [...finalizedMessageIds, message.id],
      };

    /** Prefix of `resolvedCommitted` handed to the current segment's streamer. */
    let lastAppended = "";
    /**
     * Prefix of `resolvedCommitted` Slack has confirmed. Text between here
     * and `lastAppended` sits in the streamer's local buffer and has to be
     * resent if the segment turns out to have expired.
     */
    let lastFlushed = "";
    let lastExpiredOffset: number | undefined;
    const renderer = new StreamingMarkdownRenderer({
      wrapTablesForAppend: false,
    });

    // Outgoing @name mention resolution state for the native streaming path.
    // The post-and-edit fallback resolves mentions on every postMessage/
    // editMessage call, so the committed renderer text is resolved here too
    // before deltas are calculated. `resolvedSourceDone` indexes into the
    // renderer's committable text; `resolvedCommitted` is its resolved
    // counterpart and the coordinate space `lastAppended` tracks.
    let resolvedCommitted = "";
    let resolvedSourceDone = 0;
    const fences = new FenceTracker();

    /**
     * Extend `resolvedCommitted` with newly committed renderer text, applying
     * outgoing @name mention resolution. Works line by line, tracking code
     * fence state: the renderer only commits partial lines inside fences
     * (where mentions stay literal, matching resolveOutgoingMentions) or at
     * inline-marker holdback cuts (which never split a bare mention), so
     * every bare mention reaches the resolver whole even when it spans
     * source chunks.
     */
    const resolveCommitted = async (
      committable: string,
      holdPartialFence: boolean
    ): Promise<void> => {
      while (resolvedSourceDone < committable.length) {
        const lineStart =
          committable.lastIndexOf("\n", resolvedSourceDone - 1) + 1;
        const newlineAt = committable.indexOf("\n", resolvedSourceDone);
        const lineEnd = newlineAt === -1 ? committable.length : newlineAt + 1;
        const piece = committable.slice(resolvedSourceDone, lineEnd);
        const line = committable.slice(
          lineStart,
          newlineAt === -1 ? lineEnd : newlineAt
        );
        // Inside a fence the renderer exposes incomplete lines. Wait until we
        // can distinguish a closer from indentation or a literal backtick.
        if (
          holdPartialFence &&
          fences.open &&
          newlineAt === -1 &&
          lineStart === resolvedSourceDone &&
          PARTIAL_FENCE_PATTERN.test(line)
        ) {
          break;
        }
        if (fences.open || FENCE_LINE_PATTERN.test(line)) {
          // Fence delimiters and fenced content are literal.
          resolvedCommitted += piece;
        } else {
          resolvedCommitted += linkBareMentionNames(
            await this.resolveOutgoingMentions(piece, threadId)
          );
        }
        if (newlineAt !== -1) {
          fences.feed(line);
        }
        resolvedSourceDone = lineEnd;
      }
    };

    // In-stream fallback state. If the very first native call is rejected
    // (streaming methods unavailable — e.g. GovSlack — or the feature is off
    // for the workspace), nothing has rendered yet, so the rest of the stream
    // is delivered via throttled post-and-edit instead. The already-consumed
    // text lives in the renderer, so nothing is lost. Failures after content
    // has rendered natively still propagate — mixing the two modes would
    // duplicate output.
    // Held in an object because the mode flips inside closures, which
    // TypeScript's control-flow narrowing can't track on a plain `let`.
    const fallback: {
      message: RawMessage<unknown> | null;
      mode: "fallback" | "native";
      /**
       * True once any native append has succeeded (chat.startStream fired and
       * content is rendering in Slack). Tracked here rather than via the
       * ChatStreamer `ts` accessor, which has not been public in every
       * @slack/web-api release.
       */
      nativeRendered: boolean;
    } = { message: null, mode: "native", nativeRendered: false };
    const updateIntervalMs = options?.updateIntervalMs ?? 1000;
    let fallbackSent = "";
    let lastFallbackEditAt = 0;

    const flushFallback = async (
      force: boolean,
      resolved?: ContextBlock | null
    ): Promise<void> => {
      checkCodeAbort();
      const committable = renderer.getCommittableText();
      const unchanged = committable === fallbackSent;
      const final = force && !options?.signal?.aborted;
      if (committable.length === 0 || (unchanged && !(final && this.footer))) {
        return;
      }
      const now = Date.now();
      if (!(force || now - lastFallbackEditAt >= updateIntervalMs)) {
        return;
      }
      // Post through the markdown field, not the plain-text one. `getCommittableText()`
      // already yields append-safe markdown, and a bare string resolves to Slack's `text`,
      // which only renders legacy mrkdwn (and caps at 4,000 chars instead of 12,000) — so
      // every intermediate edit showed raw `**`/`#` syntax to the user.
      const message = {
        markdown: committable,
        ...(this.footer
          ? {
              streamMetadata: final
                ? { usage: metadata(), unchanged }
                : ("pending" as const),
            }
          : {}),
      };
      if (fallback.message) {
        try {
          await this.editMessage(threadId, fallback.message.id, message);
        } catch (error) {
          if (!unchanged) {
            throw error;
          }
          this.logger.warn("Slack: footer-only edit failed", { channel });
        }
      } else if (resolved !== undefined) {
        // A short stream may first reach Slack at stop(). Reuse its formatter result.
        fallback.message = await this.postReply(threadId, message, resolved);
      } else {
        fallback.message = await this.postMessage(threadId, message);
      }
      fallbackSent = committable;
      lastFallbackEditAt = now;
    };

    const switchToFallback = (error: unknown): void => {
      checkCodeAbort();
      fallback.mode = "fallback";
      const platformError = slackPlatformErrorCode(error);
      if (
        platformError &&
        NATIVE_STREAMING_UNSUPPORTED_ERRORS.has(platformError)
      ) {
        // The workspace will reject every future attempt too — latch so
        // later streams skip straight to post-and-edit.
        this.nativeStreamingBroken = true;
      }
      this.logger.warn(
        "Slack native streaming unavailable, falling back to post-and-edit",
        {
          channel,
          error,
        }
      );
    };

    const isStreamExpired = (error: unknown): boolean =>
      slackPlatformErrorCode(error) === STREAM_EXPIRED_ERROR;

    // A turn can stop while an expired message is being repaired. Cleanup
    // should only close streams that Slack may still have open.
    const stopSegment = async (
      args: Parameters<typeof segment.streamer.stop>[0]
    ) => {
      try {
        const result = await segment.streamer.stop(args);
        segment.closed = true;
        return result;
      } catch (error) {
        if (isStreamExpired(error)) {
          segment.closed = true;
        }
        throw error;
      }
    };

    /**
     * Slack shows a stream it expired as "Something went wrong". Rewriting
     * the message with the text and blocks Slack had accepted turns it back into a
     * normal message. Best effort: the reply continues either way.
     */
    const repairExpiredSegment = async (): Promise<void> => {
      const ts = segment.streamer.ts;
      let markdown = segment.confirmedMarkdown;
      // Slack rejects whitespace-only markdown_text with no_text.
      if (!(ts && (markdown.trim() || segment.blocks.length > 0))) {
        return;
      }
      const fence = openFenceIn(markdown);
      if (fence) {
        const closer = `${markdown.endsWith("\n") ? "" : "\n"}${fence.marker}`;
        // An unclosed fence renders better than an update Slack rejects as
        // msg_too_long.
        if (markdown.length + closer.length <= SLACK_STREAM_MAX_CHARS) {
          markdown += closer;
        }
      }
      const blocks =
        segment.blocks.length > 0
          ? segmentToBlocks(markdown, segment.blocks)
          : undefined;
      try {
        const payload = await this.withWriteToken({
          channel,
          ts,
          ...(blocks
            ? {
                blocks: blocks as ChatStopStreamArguments["blocks"],
                text: markdown.trim() ? markdown : " ",
              }
            : { markdown_text: markdown }),
        });
        checkCodeAbort();
        await this.getStreamRepairClient().chat.update(payload);
      } catch (error) {
        checkCodeAbort();
        this.logger.warn("Slack: expired stream segment repair failed", {
          channel,
          messageId: ts,
          error,
        });
      }
    };

    /** Record that Slack accepted a call on the current segment. */
    const markSegmentStarted = (): void => {
      segment.confirmedMarkdown = segment.text;
      segment.startedAt ??= Date.now();
      segment.flushNextAppend = false;
      fallback.nativeRendered = true;
    };

    const segmentAgeMs = (): number =>
      segment.startedAt === undefined ? 0 : Date.now() - segment.startedAt;

    /**
     * Whether the current segment must be rotated before more content is
     * sent. Past the max age, rotation waits for a block boundary (a
     * paragraph break in the pending text, or a structured chunk) for up to
     * the grace window, then happens regardless. A segment Slack has not
     * started yet has no expiry clock and is never rotated.
     */
    const rotationDue = (atBlockBoundary: boolean): boolean => {
      if (segment.startedAt === undefined) {
        return false;
      }
      const age = segmentAgeMs();
      if (age < this.streamSegmentMaxAgeMs) {
        return false;
      }
      return (
        atBlockBoundary ||
        age >= this.streamSegmentMaxAgeMs + STREAM_SEGMENT_ROTATION_GRACE_MS
      );
    };

    // Structured chunk state, replayed into every new segment. Task cards
    // and the plan title belong to one Slack message, so without the replay
    // an update for a task first shown in an earlier segment would render
    // as a brand-new card. Structured chunks may fail if the app lacks the
    // Assistant scopes/features; they are then disabled for the rest of the
    // stream to avoid repeated failures, and logged once.
    let structuredChunksSupported = true;
    const openTasks = new Map<string, TaskUpdateChunk>();
    let currentPlan: PlanUpdateChunk | undefined;
    const rememberStructuredChunk = (chunk: StreamChunk): void => {
      if (chunk.type === "plan_update") {
        currentPlan = chunk;
      } else if (chunk.type === "task_update") {
        if (chunk.status === "complete" || chunk.status === "error") {
          openTasks.delete(chunk.id);
        } else {
          openTasks.set(chunk.id, chunk);
        }
      }
    };
    const disableStructuredChunks = (
      chunkType: string,
      error: unknown
    ): void => {
      structuredChunksSupported = false;
      this.logger.warn(
        "Structured streaming chunk failed, falling back to text-only streaming. " +
          "Ensure your Slack app manifest includes the agent/assistant feature " +
          "and the assistant:write scope",
        { chunkType, error }
      );
    };

    /**
     * Queue the prefix that lets the next text continue a code fence or table
     * left open at the end of `sent` (see `withSegmentPrefix`).
     */
    const queueContinuation = (sent: string): void => {
      const fence = openFenceIn(sent);
      // A long info string is dropped rather than repeated, and a prefix
      // still too long is left out.
      const reopenFence = fence
        ? `${
            fence.opening.length < STREAM_SEGMENT_MAX_PREFIX_CHARS
              ? fence.opening
              : fence.marker
          }\n`
        : "";
      segment.reopenFence =
        reopenFence.length <= STREAM_SEGMENT_MAX_PREFIX_CHARS
          ? reopenFence
          : "";
      const tableHeader = fence ? "" : tableContinuation(sent);
      segment.tableHeader =
        tableHeader.length <= STREAM_SEGMENT_MAX_PREFIX_CHARS
          ? tableHeader
          : "";
    };

    /**
     * Open a new segment that continues from `sent`, the resolved text Slack
     * holds so far. Open task cards and the plan title are replayed right
     * away; when `sent` ends inside a code fence or a table, the fence
     * opening or the table header is queued to precede the segment's first
     * text (see `withSegmentPrefix`) rather than sent on its own.
     */
    const startNextSegment = async (sent: string): Promise<void> => {
      checkCodeAbort();
      // A segment that expired before Slack accepted any call has no message.
      if (segment.streamer.ts) {
        finalizedMessageIds.push(segment.streamer.ts);
      }
      segment.streamer = createStreamer();
      segment.closed = false;
      segment.startedAt = undefined;
      segment.confirmedMarkdown = "";
      segment.blocks = [];
      segment.blocksLength = 0;
      segment.flushNextAppend = true;
      segment.text = "";
      queueContinuation(sent);
      rotations++;
      const replay: StreamChunk[] = [
        ...(currentPlan ? [currentPlan] : []),
        ...openTasks.values(),
      ];
      if (replay.length > 0 && structuredChunksSupported) {
        try {
          await segment.streamer.append({
            chunks: replay as ChatAppendStreamArguments["chunks"],
            token,
          });
          markSegmentStarted();
        } catch (error) {
          disableStructuredChunks("replay", error);
        }
      }
    };

    /**
     * What a rotation queued for the segment's first text: the reopened code
     * fence always (fenced content is literal), the repeated table header
     * only when `text` starts with a table row.
     */
    const segmentPrefix = (text: string): string => {
      const firstLine = text.slice(
        0,
        text.includes("\n") ? text.indexOf("\n") : text.length
      );
      const row = firstLine.trim();
      // The renderer can commit the start of a row before the rest of it.
      const startsWithRow =
        TABLE_ROW_PATTERN.test(row) ||
        (firstLine === text && row.startsWith("|"));
      const header = startsWithRow ? segment.tableHeader : "";
      return segment.reopenFence + header;
    };

    /**
     * Prepend and consume the prefix a rotation queued (see segmentPrefix).
     * `prefixSource` is the text the prefix was budgeted for, when `text` is
     * only its leading part.
     */
    const withSegmentPrefix = (text: string, prefixSource = text): string => {
      const prefixed = segmentPrefix(prefixSource) + text;
      segment.reopenFence = "";
      segment.tableHeader = "";
      return prefixed;
    };

    /**
     * Finalize the current segment and continue in a new one. `delta` is the
     * resolved text about to be sent: the part up to `cutAt` travels with the old
     * segment's stop call so the cut lands on a block boundary, and a code
     * fence still open there is closed. Returns the text to send on the new
     * segment.
     */
    const rotateSegment = async (
      delta: string,
      cutAt: number
    ): Promise<string> => {
      let head = delta.slice(0, cutAt);
      let tail = delta.slice(cutAt);
      let sent = lastAppended + head;
      let fence = openFenceIn(sent);
      const prefixLength = head.length > 0 ? segmentPrefix(delta).length : 0;
      /** Whether `text` still fits in the segment after `head`. */
      const fits = (text: string): boolean =>
        segment.text.length +
          segment.blocksLength +
          prefixLength +
          head.length +
          text.length <=
        SLACK_STREAM_MAX_CHARS;
      if (fence && sent.endsWith("\n") && tail.length > 0) {
        const lineEnd = tail.indexOf("\n");
        const closingLine = lineEnd === -1 ? tail : tail.slice(0, lineEnd + 1);
        if (
          closesFence(fence, lineEnd === -1 ? tail : tail.slice(0, lineEnd)) &&
          fits(closingLine)
        ) {
          // The next line is the closing delimiter: finish the block in the
          // old segment instead of reopening it in the new one.
          head += closingLine;
          sent += closingLine;
          tail = tail.slice(closingLine.length);
          fence = undefined;
        }
      }
      // Blocks close an open fence themselves, and it stays closed until more
      // text reopens it.
      const fenceClosed = head.length === 0 && segment.reopenFence.length > 0;
      const closer =
        fence && !fenceClosed
          ? `${sent.endsWith("\n") ? "" : "\n"}${fence.marker}`
          : "";
      // `head` may be this segment's first text, so it takes any prefix a
      // previous rotation queued for it. A closer too long to fit is left
      // out: Slack would reject the whole stop call.
      const finalText =
        (head.length > 0 ? withSegmentPrefix(head, delta) : "") +
        (fits(closer) ? closer : "");
      const ageMs = segmentAgeMs();
      const closingTaskChunks =
        structuredChunksSupported && openTasks.size > 0
          ? Array.from(openTasks.values(), (task) => ({
              ...task,
              status: "complete" as const,
            }))
          : undefined;
      // Keep the agent session marked busy: the reply continues in the next
      // segment, and chat.stopStream defaults to "active".
      const sessionArgs: { session_status?: AgentSessionStatus } =
        managesSession ? { session_status: "processing" } : {};
      checkCodeAbort();
      try {
        // A length rotation can be the first network call. Don't let the SDK
        // start and stop a Code stream without a cancellation check in between.
        if (isCodeChannel && !segment.streamer.ts) {
          await segment.streamer.append({ token, chunks: [] });
          markSegmentStarted();
          lastFlushed = lastAppended;
          checkCodeAbort();
        }
        let result: Awaited<ReturnType<typeof segment.streamer.stop>>;
        try {
          result = await stopSegment({
            token,
            ...(finalText.length > 0 ? { markdown_text: finalText } : {}),
            chunks: closingTaskChunks as ChatStopStreamArguments["chunks"],
            ...sessionArgs,
          } as ChatStopStreamArguments);
        } catch (error) {
          const platformError = slackPlatformErrorCode(error);
          if (
            !(closingTaskChunks && platformError) ||
            platformError === STREAM_EXPIRED_ERROR ||
            MAYBE_APPLIED_ERRORS.has(platformError)
          ) {
            throw error;
          }
          // Slack rejected the call, so the streamer still holds finalText
          // in its buffer; the retry sends it without the task chunks.
          checkCodeAbort();
          result = await stopSegment({
            token,
            ...sessionArgs,
          } as ChatStopStreamArguments);
          disableStructuredChunks("task_update", error);
        }
        lastFlushed = sent;
        // A length rotation can stop a segment Slack had not started yet,
        // so this may be the first text of the reply to render.
        fallback.nativeRendered = true;
        this.logger.debug("Slack: rotated stream segment", {
          channel,
          messageId: result.ts,
          ageMs,
        });
      } catch (error) {
        // stop() starts the stream first when Slack has not started it yet;
        // once that succeeded, the reply is rendering natively even if
        // stopping failed.
        if (segment.streamer.ts) {
          fallback.nativeRendered = true;
        }
        checkCodeAbort();
        // Retry once per confirmed offset. Otherwise a stream that expires
        // on every stop would keep rotating the same delta indefinitely.
        if (
          !isStreamExpired(error) ||
          lastExpiredOffset === lastFlushed.length
        ) {
          throw error;
        }
        lastExpiredOffset = lastFlushed.length;
        // Slack expired the segment during an idle gap. Nothing after the
        // last confirmed flush reached it, so that text moves to the new
        // segment instead of failing the reply.
        this.logger.warn(
          "Slack: stream segment expired before rotation, continuing in a new message",
          { channel, ageMs }
        );
        tail = lastAppended.slice(lastFlushed.length) + delta;
        sent = lastFlushed;
        await repairExpiredSegment();
      }
      lastAppended = sent;
      await startNextSegment(sent);
      return tail;
    };

    const segmentRoom = (text: string): number =>
      STREAM_SEGMENT_MAX_CHARS -
      segment.text.length -
      segment.blocksLength -
      segmentPrefix(text).length;

    /**
     * Prefer a paragraph or line break. Move a line that doesn't fit to
     * the next segment whole, unless it exceeds a fresh segment's budget.
     */
    const overflowCutIndex = (text: string, room: number): number => {
      let cut = segmentCutIndex(text.slice(0, Math.max(0, room)));
      if (
        cut === 0 &&
        segment.text.length === 0 &&
        segment.blocks.length === 0
      ) {
        // A fresh segment always has at least half its budget available,
        // even with a continuation prefix. Keep surrogate pairs whole.
        const code = text.charCodeAt(room - 1);
        cut = code >= 0xd800 && code <= 0xdbff ? room - 1 : room;
      }

      // Only spend the reserve on line endings or an actual closing fence.
      // Keep the stream open for the final stop if the whole delta fits.
      const limit = room + (SLACK_STREAM_MAX_CHARS - STREAM_SEGMENT_MAX_CHARS);
      const rest = text.slice(cut, limit);
      const breaks = LINE_ENDINGS_PATTERN.exec(rest)?.[0] ?? "";
      if (!(breaks || FENCE_LINE_PATTERN.test(rest.trimEnd()))) {
        return cut;
      }
      const sent = lastAppended + text.slice(0, cut);
      const fence = openFenceIn(sent);
      if (
        fence &&
        text.length <= limit &&
        (breaks || sent.endsWith("\n")) &&
        closesFence(fence, rest.slice(breaks.length).trimEnd())
      ) {
        return text.length;
      }
      // A still-open block needs its own synthetic closing marker.
      const available = limit - cut - (fence?.marker.length ?? 0);
      return breaks.length <= available ? cut + breaks.length : cut;
    };

    /**
     * Length of the closing fence at the start of `text` when blocks already
     * closed that fence. Reopening it there would show an empty code block.
     */
    const redundantCloserLength = (text: string): number => {
      const afterBlocks = segment.blocks.at(-1)?.at === segment.text.length;
      const fence =
        afterBlocks && segment.reopenFence
          ? openFenceIn(lastAppended)
          : undefined;
      if (!fence) {
        return 0;
      }
      const breaks = LINE_ENDINGS_PATTERN.exec(text)?.[0].length ?? 0;
      if (breaks === 0 && !lastAppended.endsWith("\n")) {
        return 0;
      }
      const lineEnd = text.indexOf("\n", breaks);
      const line = text.slice(breaks, lineEnd === -1 ? undefined : lineEnd);
      if (!closesFence(fence, line)) {
        return 0;
      }
      return lineEnd === -1 ? text.length : lineEnd + 1;
    };

    /**
     * Send a resolved-text delta to the native stream, rotating the segment
     * first when it is due for its age, or the delta would not fit in it or
     * would give a table more rows than Slack renders.
     * Rotation carries the leading part of the delta out with the old
     * segment, so only what it returns goes to the new one. `forceRotation`
     * rotates even when neither applies.
     */
    const sendDelta = async (
      delta: string,
      atBlockBoundary: boolean,
      forceRotation = false
    ): Promise<void> => {
      let text = delta;
      const closerLength = redundantCloserLength(text);
      if (closerLength > 0) {
        lastAppended += text.slice(0, closerLength);
        // Slack already accepted this closer with the blocks. Any text after
        // it may still be buffered when the segment expires.
        lastFlushed = lastAppended;
        text = text.slice(closerLength);
        segment.reopenFence = "";
      }
      const rowOverflow = (): number | undefined =>
        tableOverflowIndex(segment.text + segmentPrefix(text), text);
      // A delta that does not fit rotates in the loop below instead, at a cut
      // that fits.
      if (rotateBeforeNextChunk) {
        rotateBeforeNextChunk = false;
        text = await rotateSegment(text, 0);
      } else if (
        forceRotation ||
        ((text.length === 0 || text.length <= segmentRoom(text)) &&
          rotationDue(atBlockBoundary || delta.includes("\n\n")) &&
          rowOverflow() === undefined)
      ) {
        // Keep the last paragraph open for its footer. If more content
        // arrives, rotate before it instead of starting an empty message.
        const cut = segmentCutIndex(text);
        if (this.footer && text.length > 0 && cut === text.length) {
          rotateBeforeNextChunk = true;
        } else {
          text = await rotateSegment(text, cut);
        }
      }
      while (text.length > 0) {
        const room = segmentRoom(text);
        const lengthCut =
          text.length <= room ? text.length : overflowCutIndex(text, room);
        const cut = Math.min(lengthCut, rowOverflow() ?? text.length);
        if (cut === text.length) {
          break;
        }
        text = await rotateSegment(text, cut);
      }
      if (text.length > 0) {
        // append() buffers small deltas in memory and returns null until it
        // actually calls the API — only a non-null response proves content
        // is rendering natively. An empty chunks array makes it flush right
        // away, so a segment opened by rotation is visible immediately.
        checkCodeAbort();
        const markdownText = withSegmentPrefix(text);
        segment.text += markdownText;
        const response = await segment.streamer.append({
          markdown_text: markdownText,
          token,
          ...(segment.flushNextAppend ? { chunks: [] } : {}),
        });
        if (response) {
          markSegmentStarted();
          lastFlushed = resolvedCommitted;
        }
      }
      lastAppended = resolvedCommitted;
    };

    /**
     * Flush committed renderer text: as a mention-resolved markdown_text
     * delta on the native stream, or as a throttled post/edit in fallback
     * mode (postMessage/editMessage resolve mentions themselves). A failure
     * of the FIRST native flush (chat.startStream) switches to fallback mode.
     */
    const flushCommitted = async (
      trigger: "text" | "structured" | "blocks" | "end" = "text"
    ): Promise<void> => {
      const force = trigger === "end";
      if (fallback.mode === "fallback") {
        await flushFallback(force);
        return;
      }
      await resolveCommitted(
        // Blocks end the line before them, so nothing on it is held back.
        trigger === "blocks"
          ? renderer.getText()
          : renderer.getCommittableText(),
        trigger === "text" && !rotationDue(false)
      );
      const delta = resolvedCommitted.slice(lastAppended.length);
      if (delta.length === 0) {
        return;
      }
      try {
        await sendDelta(delta, false);
      } catch (error) {
        checkCodeAbort();
        if (rotateBeforeNextChunk && isStreamExpired(error)) {
          // The deferred age cut appended to an expired segment. Replay only
          // what Slack hadn't confirmed, including the SDK's buffered text.
          rotateBeforeNextChunk = false;
          segment.closed = true;
          await repairExpiredSegment();
          lastAppended = lastFlushed;
          await startNextSegment(lastFlushed);
          await sendDelta(resolvedCommitted.slice(lastFlushed.length), false);
          return;
        }
        if (fallback.nativeRendered) {
          // A native call succeeded earlier; content is already rendering
          // natively, so a mid-stream failure can't be recovered here.
          throw error;
        }
        switchToFallback(error);
        await flushFallback(force);
      }
    };

    /**
     * Helper to send a structured chunk (task_update, plan_update, etc.)
     * directly to Slack's streaming API. Any buffered markdown text is
     * flushed first to maintain correct ordering. In fallback mode
     * structured chunks are skipped — task cards only exist on the native
     * streaming surface.
     */
    const sendStructuredChunk = async (chunk: StreamChunk): Promise<void> => {
      // Flush any buffered markdown before sending the structured chunk
      await flushCommitted("structured");

      if (fallback.mode === "fallback" || !structuredChunksSupported) {
        this.logger.debug("Slack: structured chunk skipped", {
          chunkType: chunk.type,
          mode: fallback.mode,
        });
        return;
      }

      // A structured chunk is a block boundary, so a segment past its max
      // age rotates here instead of waiting for a paragraph break.
      await sendDelta("", true);
      checkCodeAbort();

      try {
        await segment.streamer.append({
          chunks: [chunk] as ChatAppendStreamArguments["chunks"],
          token,
        });
        markSegmentStarted();
        // Sending chunks flushes the streamer's text buffer as well.
        lastFlushed = lastAppended;
        // A new task or plan is progress even without text. Replaying old
        // cards in startNextSegment must not reset the expiry guard.
        lastExpiredOffset = undefined;
        rememberStructuredChunk(chunk);
      } catch (error) {
        if (slackPlatformErrorCode(error) === STREAM_STOPPED_ERROR) {
          throw error;
        }
        disableStructuredChunks(chunk.type, error);
      }
    };

    /** Whether the current segment has room for `blocks`. */
    const blocksFit = (blocks: unknown[]): boolean => {
      const inserts = [...segment.blocks, { at: segment.text.length, blocks }];
      return (
        segmentToBlocks(segment.text, inserts).length <=
          STREAM_SEGMENT_MAX_BLOCKS &&
        // Without text this leaves only the blocks, minus the replaced ones,
        // which Slack does not count.
        JSON.stringify(segmentToBlocks("", inserts)).length <=
          segmentRoom("") + segment.blocksLength
      );
    };

    /** Send blocks on the current segment, closing an open code fence first. */
    const appendBlocks = async (blocks: unknown[]): Promise<void> => {
      const fence = openFenceIn(segment.text);
      const closer = fence
        ? `${segment.text.endsWith("\n") ? "" : "\n"}${fence.marker}\n`
        : "";
      try {
        await segment.streamer.append({
          chunks: [
            ...(closer ? [{ type: "markdown_text", text: closer }] : []),
            { type: "blocks", blocks },
          ] as ChatAppendStreamArguments["chunks"],
          token,
        });
      } catch (error) {
        checkCodeAbort();
        const code = slackPlatformErrorCode(error);
        if (!(code && BLOCKS_REJECTED_ERRORS.has(code))) {
          throw error;
        }
        this.logger.warn("Slack: streamed blocks skipped", { channel, error });
        return;
      }
      segment.text += closer;
      markSegmentStarted();
      lastFlushed = lastAppended;
      lastExpiredOffset = undefined;
      queueContinuation(lastAppended);
      segment.blocks.push({ at: segment.text.length, blocks });
      segment.blocksLength = JSON.stringify(
        segmentToBlocks("", segment.blocks)
      ).length;
    };

    /**
     * Send Block Kit blocks at the current point in the reply. Blocks that
     * would pass a limit of the current message go to a new segment. A
     * rejection only skips the blocks it applies to.
     */
    const sendBlocks = async (allBlocks: unknown[]): Promise<void> => {
      await flushCommitted("blocks");
      let rest = allBlocks;
      while (rest.length > 0) {
        if (fallback.mode === "fallback") {
          this.logger.warn(
            "Slack: streamed blocks skipped - post-and-edit fallback cannot show them",
            { channel }
          );
          return;
        }
        await sendDelta("", true);
        checkCodeAbort();
        const limit = Math.min(rest.length, SLACK_STREAM_MAX_BLOCKS_PER_CHUNK);
        let count = 0;
        while (count < limit && blocksFit(rest.slice(0, count + 1))) {
          count++;
        }
        // Keep the blocks together when a message of their own can hold them.
        const fitOnOwn =
          rest.length <= STREAM_SEGMENT_MAX_BLOCKS &&
          JSON.stringify(rest).length <= STREAM_SEGMENT_MAX_CHARS;
        const isEmpty =
          segment.text.length === 0 && segment.blocks.length === 0;
        if (!isEmpty && count < rest.length && (count === 0 || fitOnOwn)) {
          await sendDelta("", true, true);
          checkCodeAbort();
          continue;
        }
        // A block too long for any message is sent alone for Slack to judge.
        const blocks = rest.slice(0, Math.max(count, 1));
        rest = rest.slice(blocks.length);
        try {
          await appendBlocks(blocks);
        } catch (error) {
          if (!fallback.nativeRendered) {
            // Nothing has rendered, so the text can still be delivered.
            switchToFallback(error);
            await flushFallback(false);
            continue;
          }
          if (!isStreamExpired(error)) {
            throw error;
          }
          await sendDelta("", true, true);
          checkCodeAbort();
          await appendBlocks(blocks);
        }
      }
    };

    for await (const chunk of textStream) {
      checkCodeAbort();
      if (options?.signal?.aborted) {
        break;
      }
      if (typeof chunk === "string") {
        renderer.push(chunk);
        await flushCommitted();
      } else if (chunk.type === "markdown_text") {
        renderer.push(chunk.text);
        await flushCommitted();
      } else if (chunk.type === "reasoning") {
        // Reasoning is never posted as text, and Slack's streaming API has
        // no reasoning chunk type. A rejected append would also disable task
        // and plan chunks for the rest of the stream.
      } else if (chunk.type === "blocks") {
        await sendBlocks(chunk.blocks);
      } else {
        // Structured chunk (task_update, plan_update) — send directly to Slack
        await sendStructuredChunk(chunk);
      }
    }

    // Flush any remaining buffered content (e.g. held table rows at end of stream).
    checkCodeAbort();
    renderer.finish();
    await flushCommitted("end");
    checkCodeAbort();

    if (fallback.mode === "fallback") {
      if (options?.stopBlocks || this.feedbackButtons) {
        this.logger.warn(
          "Slack: stream-end blocks (stopBlocks/feedbackButtons) skipped - post-and-edit fallback cannot attach stream blocks",
          { channel }
        );
      }
      this.logger.debug("Slack: fallback stream complete", {
        messageId: fallback.message?.id,
      });
      await this.endTyping(threadId, options?.sessionStatus ?? "active");
      return toStreamResult(fallback.message);
    }

    // Caller blocks first, then the footer, then feedback buttons. Never displace a block.
    const stopBlocks = [...(options?.stopBlocks ?? [])];
    const resolved =
      this.footer &&
      !options?.signal?.aborted &&
      stopBlocks.length < LIMITS.blocks - (this.feedbackButtons ? 1 : 0)
        ? ((await resolveFooter(this.footer, { ...metadata(), threadId })) ??
          null)
        : undefined;
    const footer = options?.signal?.aborted ? undefined : resolved;
    if (footer) {
      stopBlocks.push(footer);
    }
    if (this.feedbackButtons) {
      stopBlocks.push(buildFeedbackButtonsBlock(this.feedbackButtons));
    }
    const stopArgs = {
      token,
      ...(managesSession
        ? { session_status: options?.sessionStatus ?? "active" }
        : {}),
      ...(stopBlocks.length > 0
        ? { blocks: stopBlocks as ChatStopStreamArguments["blocks"] }
        : {}),
    } as ChatStopStreamArguments & {
      session_status?: AgentSessionStatus;
    };
    const finishStream = async (remaining?: string) => {
      let text = remaining;
      checkCodeAbort();
      // On short streams the SDK's stop() calls startStream and stopStream
      // back to back. Start explicitly so a stop event between them wins.
      if (isCodeChannel && !segment.streamer.ts) {
        await segment.streamer.append({
          token,
          chunks: [],
          markdown_text: text,
        });
        markSegmentStarted();
        lastFlushed = lastAppended;
        checkCodeAbort();
        text = undefined;
      }
      try {
        return await stopSegment(
          text ? { ...stopArgs, markdown_text: text } : stopArgs
        );
      } catch (error) {
        if (
          !(
            footer &&
            segment.streamer.ts &&
            BLOCKS_REJECTED_ERRORS.has(slackPlatformErrorCode(error) ?? "")
          )
        ) {
          throw error;
        }
        checkCodeAbort();
        // ChatStreamer retains its buffer on rejection. Don't append the text twice.
        const baseBlocks = stopBlocks.filter((block) => block !== footer);
        return stopSegment({
          ...stopArgs,
          blocks: baseBlocks.length
            ? (baseBlocks as ChatStopStreamArguments["blocks"])
            : undefined,
        });
      }
    };
    const lastFinalizedId = finalizedMessageIds.at(-1);
    if (
      lastFinalizedId &&
      segment.startedAt === undefined &&
      segment.text.length === 0 &&
      stopBlocks.length === (footer ? 1 : 0)
    ) {
      // A footer alone doesn't justify a continuation. Preserve caller actions and feedback.
      finalizedMessageIds.pop();
      await this.endTyping(threadId, options?.sessionStatus ?? "active");
      return toStreamResult({
        id: lastFinalizedId,
        threadId,
        raw: { ts: lastFinalizedId },
      });
    }
    let result: Awaited<ReturnType<typeof segment.streamer.stop>>;
    try {
      result = await finishStream();
    } catch (error) {
      checkCodeAbort();
      if (segment.streamer.ts) {
        fallback.nativeRendered = true;
      }
      if (!fallback.nativeRendered) {
        // Short streams can buffer every delta in the streamer, making stop()
        // the FIRST real API call — on an unsupported workspace this is where
        // the failure lands, so the post-and-edit fallback must engage here
        // too. Stream-end blocks are skipped, as in any fallback.
        switchToFallback(error);
        await flushFallback(true, footer);
        checkCodeAbort();
        this.logger.debug("Slack: fallback stream complete", {
          messageId: fallback.message?.id,
        });
        await this.endTyping(threadId, options?.sessionStatus ?? "active");
        return toStreamResult(fallback.message);
      }
      if (!isStreamExpired(error)) {
        throw error;
      }
      // Slack expired the last segment during a trailing idle gap and has
      // already finalized that message.
      await repairExpiredSegment();
      checkCodeAbort();
      const unconfirmed = lastAppended.slice(lastFlushed.length);
      if (unconfirmed.length === 0) {
        // Every delta was delivered, so the reply is complete; only the
        // stream-end blocks are lost. Report the finalized message rather
        // than posting an empty one just to carry the blocks.
        const expiredTs = segment.streamer.ts;
        if (!expiredTs) {
          throw error;
        }
        this.logger.warn(
          "Slack: stream expired before stop, stream-end blocks skipped",
          {
            channel,
            messageId: expiredTs,
            skippedBlocks: stopBlocks.length,
          }
        );
        await this.endTyping(threadId, options?.sessionStatus ?? "active");
        return toStreamResult({
          id: expiredTs,
          threadId,
          raw: { ts: expiredTs },
        });
      }
      this.logger.warn(
        "Slack: stream expired before stop, delivering the rest in a new message",
        {
          channel,
        }
      );
      await startNextSegment(lastFlushed);
      result = await finishStream(withSegmentPrefix(unconfirmed));
    }
    const messageTs = (result.message?.ts ??
      result.ts ??
      segment.streamer.ts) as string;

    this.logger.debug("Slack: stream complete", {
      messageId: messageTs,
      segments: rotations + 1,
    });
    if (threadTs && managesSession) {
      // chat.stopStream moved the thread session out of processing.
      this.codeChannels?.trackProcessing(
        channel,
        threadTs,
        options?.sessionStatus === "processing"
      );
    }

    return toStreamResult({
      id: messageTs,
      threadId,
      raw: result,
    });
  }

  /**
   * Open a direct message conversation with a user.
   * Returns a thread ID that can be used to post messages.
   */
  async openDM(userId: string): Promise<string> {
    try {
      this.logger.debug("Slack API: conversations.open", { userId });

      const result = await this._client.conversations.open(
        await this.withToken({ users: userId })
      );

      if (!result.channel?.id) {
        throw new NetworkError(
          "slack",
          "Failed to open DM - no channel returned"
        );
      }

      const channelId = result.channel.id;

      this.logger.debug("Slack API: conversations.open response", {
        channelId,
        ok: result.ok,
      });

      // Encode as thread ID (no threadTs for new DM - messages will start new threads)
      return this.encodeThreadId({
        channel: channelId,
        threadTs: "", // Empty threadTs indicates top-level channel messages
      });
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<unknown>> {
    const { channel, threadTs: rawThreadTs } = this.decodeThreadId(threadId);
    // Channel history holds top-level messages only. A turn that answers a
    // reply under a message reads that Slack thread instead.
    const threadTs =
      rawThreadTs || this.codeChannels?.replyThread(channel) || "";
    if (!threadTs && this.codeChannels && !channel.startsWith("D")) {
      return this.fetchChannelMessages(
        this.channelIdFromThreadId(threadId),
        options
      );
    }
    const direction = options.direction ?? "backward";
    const limit = options.limit || 100;

    try {
      if (direction === "forward") {
        // Forward direction: fetch oldest messages first, cursor moves to newer
        // Uses native Slack cursor pagination which is efficient
        return await this.fetchMessagesForward(
          channel,
          threadTs,
          threadId,
          limit,
          options.cursor
        );
      }
      // Backward direction: fetch most recent messages first, cursor moves to older
      // Slack API returns oldest-first, so we need to work around this
      return await this.fetchMessagesBackward(
        channel,
        threadTs,
        threadId,
        limit,
        options.cursor,
        options.singleNativePage
      );
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  /**
   * Fetch messages in forward direction (oldest first, efficient).
   * Uses native Slack cursor pagination.
   */
  protected async fetchMessagesForward(
    channel: string,
    threadTs: string,
    threadId: string,
    limit: number,
    cursor?: string
  ): Promise<FetchResult<unknown>> {
    this.logger.debug("Slack API: conversations.replies (forward)", {
      channel,
      threadTs,
      limit,
      cursor,
    });

    const result = await this._client.conversations.replies(
      await this.withToken({
        channel,
        ts: threadTs,
        limit,
        cursor,
      })
    );

    const slackMessages = (result.messages || []) as SlackEvent[];
    const nextCursor = (
      result as { response_metadata?: { next_cursor?: string } }
    ).response_metadata?.next_cursor;

    this.logger.debug("Slack API: conversations.replies response", {
      messageCount: slackMessages.length,
      ok: result.ok,
      hasNextCursor: !!nextCursor,
    });

    const messages = await Promise.all(
      slackMessages.map((msg) => this.parseSlackMessage(msg, threadId))
    );

    return {
      messages,
      nextCursor: nextCursor || undefined,
    };
  }

  /**
   * Fetch messages in backward direction (most recent first).
   *
   * Slack's API returns oldest-first, so for backward direction we:
   * 1. Use `latest` parameter to fetch messages before a timestamp (cursor)
   * 2. Follow Slack's native cursors to the end, retaining the last N plus one
   * 3. Return messages in chronological order (oldest first within the page)
   */
  protected async fetchMessagesBackward(
    channel: string,
    threadTs: string,
    threadId: string,
    limit: number,
    cursor?: string,
    singleNativePage = false
  ): Promise<FetchResult<unknown>> {
    // Cursor is a timestamp - fetch messages before this time
    // For the initial call (no cursor), we want the most recent messages
    const latest = cursor || undefined;

    this.logger.debug("Slack API: conversations.replies (backward)", {
      channel,
      threadTs,
      limit,
      latest,
    });

    let slackMessages: SlackEvent[] = [];
    let slackCursor: string | undefined;
    let threadParentSeen = false;
    do {
      const result = await this._client.conversations.replies(
        await this.withToken({
          channel,
          ts: threadTs,
          // Full history walks every page. A bounded read only needs one
          // page large enough to cover ordinary threads.
          limit: singleNativePage ? Math.max(100, limit) : 1000,
          latest,
          cursor: slackCursor,
          inclusive: false, // Don't include the cursor message itself
        })
      );
      // Slack returns the oldest replies first, even with `latest` set.
      // Don't mistake a truncated first page for the end of the thread.
      if (
        singleNativePage &&
        (result.has_more || result.response_metadata?.next_cursor)
      ) {
        return { messages: [] };
      }
      const page = (result.messages || []) as SlackEvent[];
      // Keep the parent once, even if earlier pages were empty.
      const pageMessages = page.filter((message) => {
        if (message.ts === threadTs) {
          if (threadParentSeen) {
            return false;
          }
          threadParentSeen = true;
        }
        return !latest || (message.ts !== undefined && message.ts < latest);
      });
      // One extra older message tells us whether a backward page remains.
      slackMessages = [...slackMessages, ...pageMessages].slice(-(limit + 1));
      slackCursor = result.response_metadata?.next_cursor || undefined;

      this.logger.debug(
        "Slack API: conversations.replies response (backward)",
        {
          messageCount: page.length,
          ok: result.ok,
          hasMore: result.has_more,
        }
      );
    } while (slackCursor);

    // If we have more messages than requested, take the last `limit`
    // This gives us the most recent messages
    const startIndex = Math.max(0, slackMessages.length - limit);
    const selectedMessages = slackMessages.slice(startIndex);

    const messages = await Promise.all(
      selectedMessages.map((msg) => this.parseSlackMessage(msg, threadId))
    );

    // Older messages remain, so the next call reads before the oldest returned one.
    let nextCursor: string | undefined;
    if (startIndex > 0) {
      const oldestSelected = selectedMessages[0];
      if (oldestSelected?.ts) {
        nextCursor = oldestSelected.ts;
      }
    }

    return {
      messages,
      nextCursor,
    };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { channel, threadTs } = this.decodeThreadId(threadId);

    try {
      this.logger.debug("Slack API: conversations.info", { channel });

      const result = await this._client.conversations.info(
        await this.withToken({ channel })
      );
      const channelInfo = result.channel as
        | {
            name?: string;
            is_ext_shared?: boolean;
            is_private?: boolean;
          }
        | undefined;

      // Update external channel cache from API response
      if (channelInfo?.is_ext_shared) {
        this._externalChannels.add(channel);
      }

      this.logger.debug("Slack API: conversations.info response", {
        channelName: channelInfo?.name,
        ok: result.ok,
      });

      // Determine channel visibility
      let channelVisibility: ChannelVisibility = "unknown";
      if (channelInfo?.is_ext_shared) {
        channelVisibility = "external";
      } else if (channelInfo?.is_private || channel.startsWith("D")) {
        channelVisibility = "private";
      } else if (channel.startsWith("C")) {
        channelVisibility = "workspace";
      }

      return {
        id: threadId,
        channelId: channel,
        channelName: channelInfo?.name,
        channelVisibility,
        metadata: {
          threadTs,
          channel: result.channel,
        },
      };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  /**
   * Fetch a single message by ID (timestamp).
   */
  async fetchMessage(
    threadId: string,
    messageId: string
  ): Promise<Message<unknown> | null> {
    const { channel, threadTs } = this.decodeThreadId(threadId);

    try {
      const result = await this._client.conversations.replies(
        await this.withToken({
          channel,
          ts:
            !threadTs && this.codeChannels && !channel.startsWith("D")
              ? messageId
              : threadTs,
          oldest: messageId,
          inclusive: true,
          limit: 1,
        })
      );

      const messages = (result.messages || []) as SlackEvent[];
      const target = messages.find((msg) => msg.ts === messageId);
      if (!target) {
        return null;
      }

      return this.parseSlackMessage(target, threadId);
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  encodeThreadId(platformData: SlackThreadId): string {
    if (platformData.code && this.codeChannels) {
      return this.codeChannels.threadId(platformData.channel);
    }
    return `slack:${platformData.channel}:${platformData.threadTs}`;
  }

  /**
   * Thread ID for a message-shaped event. Single source of truth for how
   * message, edit, and delete events map onto a thread: they must agree, or
   * an edit dispatches to a different thread than the message it edits.
   *
   * For DMs under assistant_view (legacy): top-level messages use empty
   * threadTs (matches openDM subscriptions); thread replies use thread_ts for
   * per-conversation isolation.
   * Under agent_view the Messages-tab conversation is threaded per Slack's
   * model, each user message being a thread root, so reply in-thread using
   * `thread_ts ?? ts`.
   * Ordinary channels use thread_ts or ts. Confirmed code channels override
   * this ID at dispatch so edits, deletes and messages share one session.
   */
  protected threadIdForMessageEvent(event: {
    channel?: string;
    channel_type?: string;
    thread_ts?: string;
    ts?: string;
  }): string {
    const isDM = event.channel_type === "im";
    const threadTs =
      isDM && !this.agentView
        ? event.thread_ts || ""
        : event.thread_ts || event.ts || "";
    return this.encodeThreadId({ channel: event.channel ?? "", threadTs });
  }

  /**
   * Check if a thread is a direct message conversation.
   * Slack DM channel IDs start with 'D'.
   */
  isDM(threadId: string): boolean {
    const { channel } = this.decodeThreadId(threadId);
    return channel.startsWith("D");
  }

  /**
   * Get the visibility scope of a channel containing the thread.
   *
   * - `external`: Slack Connect channel shared with external organizations
   * - `private`: Private channel (starts with G) or DM (starts with D)
   * - `workspace`: Public channel visible to all workspace members
   * - `unknown`: Visibility cannot be determined (not yet cached)
   */
  getChannelVisibility(threadId: string): ChannelVisibility {
    const { channel } = this.decodeThreadId(threadId);

    // Check for external channel first (Slack Connect)
    if (this._externalChannels.has(channel)) {
      return "external";
    }

    // Private channels start with G, DMs start with D
    if (channel.startsWith("G") || channel.startsWith("D")) {
      return "private";
    }

    // Public channels start with C
    if (channel.startsWith("C")) {
      return "workspace";
    }

    return "unknown";
  }

  decodeThreadId(threadId: string): SlackThreadId {
    const parts = threadId.split(":");
    // Decoded by shape, so a stored ID resolves without installation context.
    if (
      this.codeChannels &&
      parts.length === 4 &&
      parts[0] === "slack" &&
      parts[1] &&
      parts[2] === "" &&
      CODE_THREAD_SUFFIX_PATTERN.test(parts[3] as string)
    ) {
      return { channel: parts[1], code: true, threadTs: "" };
    }
    if (parts.length < 2 || parts.length > 3 || parts[0] !== "slack") {
      throw new ValidationError(
        "slack",
        `Invalid Slack thread ID: ${threadId}`
      );
    }
    return {
      channel: parts[1] as string,
      threadTs: parts.length === 3 ? (parts[2] as string) : "",
    };
  }

  parseMessage(raw: SlackEvent): Message<unknown> {
    const event = raw;
    const threadTs = event.thread_ts || event.ts || "";
    const threadId = this.encodeThreadId({
      channel: event.channel || "",
      threadTs,
    });
    // Use synchronous version without user lookup for interface compliance
    return this.parseSlackMessageSync(event, threadId);
  }

  /**
   * Synchronous message parsing without user lookup.
   * Used for parseMessage interface - falls back to user ID for username.
   */
  protected parseSlackMessageSync(
    event: SlackEvent,
    threadId: string
  ): Message<unknown> {
    const isMe = this.isMessageFromSelf(event);

    const text = event.text || "";
    const attachments = authorAttachments(event).map(attachmentContent);
    // Classify the mention the same way the async path does, so an edit's
    // pre-edit snapshot cannot disagree with the edited message about it.
    const isMention = this.detectSelfMention(event, text, attachments);
    const formatted = this.content(event, text, attachments);
    // Without async lookup, fall back to user ID for human users
    const userName = event.username || event.user || "unknown";
    const fullName = event.username || event.user || "unknown";

    return new Message({
      id: event.ts || "",
      threadId,
      text: toPlainText(formatted),
      formatted,
      raw: event,
      isMention,
      author: {
        userId:
          event.user || event.bot_profile?.user_id || event.bot_id || "unknown",
        userName,
        fullName,
        isBot: !!event.bot_id,
        isSystem: event.user === SLACK_SYSTEM_USER_ID,
        isMe,
      },
      metadata: {
        dateSent: new Date(Number.parseFloat(event.ts || "0") * 1000),
        edited: !!event.edited,
        editedAt: event.edited
          ? new Date(Number.parseFloat(event.edited.ts) * 1000)
          : undefined,
      },
      attachments: (event.files || []).map((file) =>
        this.createAttachment(file, event.team_id ?? event.team)
      ),
      links: this.extractLinks(event),
    });
  }

  protected content(
    event: SlackEvent,
    text: string,
    attachments = authorAttachments(event).map(attachmentContent)
  ): FormattedContent {
    const body = layoutBlockBody(event);
    return this.assembleContent(
      body
        ? { body }
        : { text: richTextBody(event) ?? text, tables: eventTables(event) },
      attachments
    );
  }

  /**
   * Like `content`, but resolves user and channel mentions in `rawText` with
   * `resolveInlineMentions`, and inside table cells, layout block text, and
   * attachment content the same way. Mention IDs outside `rawText` are
   * collected up front and looked up in a single parallel wave so no ID is
   * fetched twice. Like `content`, a composer list replaces `rawText` with the
   * body rendered from its `rich_text` blocks.
   */
  protected async resolvedContent(
    event: SlackEvent,
    rawText: string,
    attachments = authorAttachments(event).map(attachmentContent)
  ): Promise<FormattedContent> {
    const body = layoutBlockBody(event);
    const { leading, trailing } = body
      ? { leading: [], trailing: [] }
      : eventTables(event);
    const tables = [...leading, ...trailing];
    const parts: SlackAttachmentPart[] = [];
    for (const item of body ?? []) {
      if ("table" in item) {
        tables.push(item.table);
      } else {
        parts.push(item);
      }
    }
    for (const attachment of attachments) {
      tables.push(...attachment.tables);
      parts.push(...attachment.parts);
    }
    const { channelIds, usergroupIds, userIds } = mentionIds(tables, parts);
    const names = await this.lookupMentionNames(
      userIds,
      channelIds,
      usergroupIds
    );

    const resolveTable = (data: SlackTableData): SlackTableData => ({
      ...data,
      rows: data.rows.map((row) =>
        row.map((cell) => (cell ? applyMentionNames(cell, names) : cell))
      ),
    });
    const resolvePart = (part: SlackAttachmentPart): SlackAttachmentPart =>
      "mrkdwn" in part
        ? { mrkdwn: applyMentionNames(part.mrkdwn, names) }
        : { literal: applyMentionNames(part.literal, names) };

    return this.assembleContent(
      body
        ? {
            body: body.map((item) =>
              "table" in item
                ? { table: resolveTable(item.table) }
                : resolvePart(item)
            ),
          }
        : {
            text: await this.resolveInlineMentions(
              richTextBody(event) ?? rawText
            ),
            tables: {
              leading: leading.map(resolveTable),
              trailing: trailing.map(resolveTable),
            },
          },
      attachments.map((attachment) => ({
        ...attachment,
        parts: attachment.parts.map(resolvePart),
        tables: attachment.tables.map(resolveTable),
      }))
    );
  }

  /**
   * Render a message body and its attachments. All of the message's mrkdwn
   * shares one parse budget (see `incomingPartsParser`).
   */
  private assembleContent(
    source: SlackContentSource,
    attachments: SlackAttachmentContent[]
  ): FormattedContent {
    const parse = this.formatConverter.incomingPartsParser(
      contentParts(source, attachments)
    );
    return {
      type: "root",
      children: [
        ...("body" in source
          ? this.bodyNodes(source.body, parse)
          : this.textNodes(source.text, source.tables, parse)),
        ...attachments.flatMap((attachment) =>
          this.attachmentNodes(attachment, parse)
        ),
      ],
    };
  }

  /** Render `text` as the message body, between its leading and trailing tables. */
  private textNodes(
    text: string,
    tables: SlackEventTables,
    parse: SlackMrkdwnParser
  ): SlackContentNode[] {
    return [
      ...tables.leading.map((data) => this.tableNode(data, parse)),
      ...parse(text).children,
      ...tables.trailing.map((data) => this.tableNode(data, parse)),
    ];
  }

  /**
   * Render a layout block body. Each text object becomes its own block, the
   * way Slack lays out headers, fields, and context elements separately.
   */
  private bodyNodes(
    items: SlackBodyItem[],
    parse: SlackMrkdwnParser
  ): SlackContentNode[] {
    return items.flatMap((item): SlackContentNode[] => {
      if ("table" in item) {
        return [this.tableNode(item.table, parse)];
      }
      if ("mrkdwn" in item) {
        return parse(item.mrkdwn).children;
      }
      return literalParagraphs(item.literal);
    });
  }

  /**
   * Render one attachment's content to block nodes. Literal lines share a
   * paragraph (separated by hard breaks) so an attachment reads as one block;
   * mrkdwn parts are parsed in isolation so an unclosed code fence in the
   * message body or another attachment can't swallow this one's content.
   * Tables from the attachment's blocks follow its text, keeping each
   * attachment's content adjacent.
   */
  private attachmentNodes(
    content: SlackAttachmentContent,
    parse: SlackMrkdwnParser
  ): SlackContentNode[] {
    const nodes: SlackContentNode[] = [];
    let literals: string[] = [];
    const flush = () => {
      nodes.push(...literalParagraphs(literals.join("\n")));
      literals = [];
    };

    for (const part of content.parts) {
      if ("mrkdwn" in part) {
        flush();
        nodes.push(...parse(part.mrkdwn).children);
      } else {
        literals.push(part.literal);
      }
    }
    flush();
    nodes.push(...content.tables.map((data) => this.tableNode(data, parse)));
    return nodes;
  }

  private tableNode(
    data: SlackTableData,
    parse: SlackMrkdwnParser
  ): SlackTable {
    const rows: SlackTableRow[] = data.rows.map((row) => ({
      type: "tableRow",
      children: row.map((cell) => ({
        type: "tableCell",
        children: this.cellChildren(cell, parse),
      })),
    }));
    if (data.headerless) {
      const width = Math.max(...data.rows.map((row) => row.length));
      rows.unshift({
        type: "tableRow",
        children: Array.from({ length: width }, () => ({
          type: "tableCell",
          children: [],
        })),
      });
    }
    return { type: "table", children: rows };
  }

  /**
   * Convert a cell's mrkdwn text to table cell (phrasing) content via the
   * same format converter used for body text, so mentions, links, and emoji
   * render consistently.
   */
  private cellChildren(
    cell: string,
    parse: SlackMrkdwnParser
  ): SlackTableCell["children"] {
    if (!cell) {
      return [];
    }
    const children: SlackTableCell["children"] = [];
    for (const node of parse(cell).children) {
      if (children.length > 0) {
        children.push({ type: "text", value: "\n" });
      }
      if (node.type === "paragraph") {
        children.push(...node.children);
      } else {
        children.push({
          type: "text",
          value: toPlainText({ type: "root", children: [node] }),
        });
      }
    }
    return children;
  }

  // =========================================================================
  // Channel-level methods
  // =========================================================================

  /**
   * Derive channel ID from a Slack thread ID.
   * Slack thread IDs are "slack:CHANNEL:THREAD_TS", channel ID is "slack:CHANNEL".
   */
  channelIdFromThreadId(threadId: string): string {
    const { channel } = this.decodeThreadId(threadId);
    return `slack:${channel}`;
  }

  /**
   * Fetch channel-level messages (conversations.history, not thread replies).
   */
  async fetchChannelMessages(
    channelId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<unknown>> {
    // Channel ID format: "slack:CHANNEL"
    const channel = channelId.split(":")[1];
    if (!channel) {
      throw new ValidationError(
        "slack",
        `Invalid Slack channel ID: ${channelId}`
      );
    }

    const direction = options.direction ?? "backward";
    const limit = options.limit || 100;

    try {
      const sessionThreadId = await this.codeSessionThreadId(channel);
      if (direction === "forward") {
        return await this.fetchChannelMessagesForward(
          channel,
          limit,
          options.cursor,
          sessionThreadId
        );
      }
      return await this.fetchChannelMessagesBackward(
        channel,
        limit,
        options.cursor,
        sessionThreadId
      );
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  protected async fetchChannelMessagesForward(
    channel: string,
    limit: number,
    cursor?: string,
    sessionThreadId?: string
  ): Promise<FetchResult<unknown>> {
    this.logger.debug("Slack API: conversations.history (forward)", {
      channel,
      limit,
      cursor,
    });

    const result = await this._client.conversations.history(
      await this.withToken({
        channel,
        limit,
        oldest: cursor,
        inclusive: cursor ? false : undefined,
      })
    );

    const slackMessages = ((result.messages || []) as SlackEvent[]).reverse(); // Slack returns newest-first, we want oldest-first

    const messages = await Promise.all(
      slackMessages.map((msg) => {
        const threadTs = msg.thread_ts || msg.ts || "";
        const threadId = sessionThreadId ?? `slack:${channel}:${threadTs}`;
        return this.parseSlackMessage(msg, threadId);
      })
    );

    // For forward pagination, cursor points to newer messages
    let nextCursor: string | undefined;
    if (result.has_more && slackMessages.length > 0) {
      const newest = slackMessages.at(-1);
      if (newest?.ts) {
        nextCursor = newest.ts;
      }
    }

    return {
      messages,
      nextCursor,
    };
  }

  protected async fetchChannelMessagesBackward(
    channel: string,
    limit: number,
    cursor?: string,
    sessionThreadId?: string
  ): Promise<FetchResult<unknown>> {
    this.logger.debug("Slack API: conversations.history (backward)", {
      channel,
      limit,
      cursor,
    });

    const result = await this._client.conversations.history(
      await this.withToken({
        channel,
        limit,
        latest: cursor,
        inclusive: cursor ? false : undefined,
      })
    );

    const slackMessages = (result.messages || []) as SlackEvent[];
    // Slack returns newest-first for conversations.history; reverse for chronological
    const chronological = [...slackMessages].reverse();

    const messages = await Promise.all(
      chronological.map((msg) => {
        const threadTs = msg.thread_ts || msg.ts || "";
        const threadId = sessionThreadId ?? `slack:${channel}:${threadTs}`;
        return this.parseSlackMessage(msg, threadId);
      })
    );

    // For backward pagination, cursor points to older messages
    let nextCursor: string | undefined;
    if (result.has_more && chronological.length > 0) {
      const oldest = chronological[0];
      if (oldest?.ts) {
        nextCursor = oldest.ts;
      }
    }

    return {
      messages,
      nextCursor,
    };
  }

  /**
   * List threads in a Slack channel.
   * Fetches channel history and filters for messages with replies.
   */
  async listThreads(
    channelId: string,
    options: ListThreadsOptions = {}
  ): Promise<ListThreadsResult<unknown>> {
    const channel = channelId.split(":")[1];
    if (!channel) {
      throw new ValidationError(
        "slack",
        `Invalid Slack channel ID: ${channelId}`
      );
    }

    // Slack's cursor advances past the entire history page. Request only as
    // many messages as we can return, even if every message has replies.
    const limit = Math.min(options.limit || 50, 200);

    try {
      this.logger.debug("Slack API: conversations.history (listThreads)", {
        channel,
        limit,
        cursor: options.cursor,
      });

      const result = await this._client.conversations.history(
        await this.withToken({
          channel,
          limit,
          cursor: options.cursor,
        })
      );

      const slackMessages = (result.messages || []) as SlackEvent[];

      // Filter messages that have replies (they are thread parents)
      const threadMessages = slackMessages.filter(
        (msg) => (msg.reply_count ?? 0) > 0
      );

      const threads: ThreadSummary[] = await Promise.all(
        threadMessages.map(async (msg) => {
          const threadTs = msg.ts || "";
          const threadId = `slack:${channel}:${threadTs}`;
          const rootMessage = await this.parseSlackMessage(msg, threadId);

          return {
            id: threadId,
            rootMessage,
            replyCount: msg.reply_count,
            lastReplyAt: msg.latest_reply
              ? new Date(Number.parseFloat(msg.latest_reply) * 1000)
              : undefined,
          };
        })
      );

      const nextCursor = (
        result as { response_metadata?: { next_cursor?: string } }
      ).response_metadata?.next_cursor;

      return {
        threads,
        nextCursor: nextCursor || undefined,
      };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  /**
   * Fetch Slack channel info/metadata.
   */
  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const channel = channelId.split(":")[1];
    if (!channel) {
      throw new ValidationError(
        "slack",
        `Invalid Slack channel ID: ${channelId}`
      );
    }

    try {
      this.logger.debug("Slack API: conversations.info (channel)", { channel });

      const result = await this._client.conversations.info(
        await this.withToken({ channel, include_num_members: true })
      );

      const info = result.channel as {
        id?: string;
        name?: string;
        is_im?: boolean;
        is_mpim?: boolean;
        is_private?: boolean;
        is_ext_shared?: boolean;
        num_members?: number;
        purpose?: { value?: string };
        topic?: { value?: string };
      };

      // Update external channel cache from API response
      if (info?.is_ext_shared) {
        this._externalChannels.add(channel);
      }

      // Determine channel visibility
      let channelVisibility: ChannelVisibility = "unknown";
      if (info?.is_ext_shared) {
        channelVisibility = "external";
      } else if (
        info?.is_im ||
        info?.is_mpim ||
        info?.is_private ||
        channel.startsWith("D")
      ) {
        channelVisibility = "private";
      } else if (channel.startsWith("C")) {
        channelVisibility = "workspace";
      }

      return {
        id: channelId,
        name: info?.name ? `#${info.name}` : undefined,
        isDM: Boolean(info?.is_im || info?.is_mpim),
        channelVisibility,
        memberCount: info?.num_members,
        metadata: {
          purpose: info?.purpose?.value,
          topic: info?.topic?.value,
        },
      };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  /**
   * Post a top-level message to a channel (not in a thread).
   */
  async postChannelMessage(
    channelId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<unknown>> {
    const channel = channelId.split(":")[1];
    if (!channel) {
      throw new ValidationError(
        "slack",
        `Invalid Slack channel ID: ${channelId}`
      );
    }

    // Use the existing postMessage logic but with no threadTs
    // Build a synthetic thread ID with empty threadTs
    const syntheticThreadId = `slack:${channel}:`;
    const post = () => this.postMessage(syntheticThreadId, message);
    const result = await (this.codeChannels
      ? this.codeChannels.atRoot(post)
      : post());

    if (
      typeof result.raw !== "object" ||
      result.raw === null ||
      !("ts" in result.raw) ||
      typeof result.raw.ts !== "string"
    ) {
      return result;
    }

    return {
      ...result,
      threadId:
        (await this.codeSessionThreadId(channel)) ??
        this.encodeThreadId({ channel, threadTs: result.raw.ts }),
    };
  }

  /**
   * Whether a decoded thread ID addresses a code channel session. A failed
   * cache read counts as no, so it cannot fail a post, a status update, or an
   * incoming event.
   */
  private async isCodeSession({
    channel,
    code,
    threadTs,
  }: SlackThreadId): Promise<boolean> {
    if (!this.codeChannels) {
      return false;
    }
    if (code) {
      return true;
    }
    try {
      return await this.codeChannels.isSession(channel, threadTs);
    } catch (error) {
      this.logger.warn("Could not read Slack Code channel state", {
        channel,
        error,
      });
      return false;
    }
  }

  /** The session thread ID when the channel is a known code channel. */
  private async codeSessionThreadId(
    channel: string
  ): Promise<string | undefined> {
    return (await this.isCodeSession({ channel, threadTs: "" }))
      ? this.codeChannels?.threadId(channel)
      : undefined;
  }

  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  /**
   * Check if a Slack event is from this bot.
   *
   * Slack messages can come from:
   * - User messages: have `user` field (U_xxx format)
   * - Bot messages: have `bot_id` and may include a bot user ID
   *
   * We check both because:
   * - _botUserId is the user ID (U_xxx) - matches event.user or bot_profile.user_id
   * - _botId is the bot ID (B_xxx) - matches event.bot_id
   */
  protected isMessageFromSelf(event: SlackEvent): boolean {
    const userId = event.user || event.bot_profile?.user_id;

    // Check request context first (multi-workspace)
    const ctx = this.requestContext.getStore();
    if (ctx?.botUserId && userId === ctx.botUserId) {
      return true;
    }

    // Primary check: user ID match (for messages sent as the bot user)
    if (this._botUserId && userId === this._botUserId) {
      return true;
    }

    // Secondary check: bot ID match (for bot_message subtypes)
    if (this._botId && event.bot_id === this._botId) {
      return true;
    }

    return false;
  }

  protected handleSlackError(error: unknown): never {
    const slackError = error as
      | {
          code?: string;
          data?: {
            error?: string;
            response_metadata?: { retryAfter?: unknown };
          };
          retryAfter?: unknown;
        }
      | null
      | undefined;

    // WebClient rejects a 429 with this code when `rejectRateLimitedCalls` is
    // set. Its other 429 errors carry no code and pass through unchanged.
    if (slackError?.code === "slack_webapi_rate_limited_error") {
      throw new AdapterRateLimitError(
        "slack",
        retryAfterSeconds(slackError.retryAfter)
      );
    }

    if (
      slackError?.code === "slack_webapi_platform_error" &&
      slackError.data?.error === "ratelimited"
    ) {
      throw new AdapterRateLimitError(
        "slack",
        retryAfterSeconds(slackError.data.response_metadata?.retryAfter)
      );
    }

    throw error;
  }

  /**
   * Encode response_url and userId into messageId for ephemeral messages.
   * This allows edit/delete operations to work via response_url.
   */
  protected encodeEphemeralMessageId(
    messageTs: string,
    responseUrl: string,
    userId: string
  ): string {
    if (!isTrustedSlackResponseUrl(responseUrl)) {
      throw new ValidationError(
        "slack",
        "Refusing to encode an untrusted Slack response_url"
      );
    }
    const data = JSON.stringify({ responseUrl, userId });
    return `ephemeral:${messageTs}:${btoa(data)}`;
  }

  /**
   * Decode ephemeral messageId to extract messageTs, responseUrl, and userId.
   * Returns null if the messageId is not an ephemeral encoding.
   */
  protected decodeEphemeralMessageId(
    messageId: string
  ): { messageTs: string; responseUrl: string; userId: string } | null {
    if (!messageId.startsWith("ephemeral:")) {
      return null;
    }
    const parts = messageId.split(":");
    if (parts.length < 3) {
      return null;
    }
    const messageTs = parts[1];
    const encodedData = parts.slice(2).join(":");
    try {
      const decoded = atob(encodedData);
      try {
        const data: unknown = JSON.parse(decoded);
        if (
          data &&
          typeof data === "object" &&
          "responseUrl" in data &&
          typeof data.responseUrl === "string" &&
          isTrustedSlackResponseUrl(data.responseUrl) &&
          "userId" in data &&
          typeof data.userId === "string" &&
          data.userId.length > 0
        ) {
          return {
            messageTs,
            responseUrl: data.responseUrl,
            userId: data.userId,
          };
        }
      } catch {
        return null;
      }
      return null;
    } catch {
      this.logger.warn("Failed to decode ephemeral messageId", { messageId });
      return null;
    }
  }

  /**
   * Send a request to Slack's response_url to modify an ephemeral message.
   */
  protected async sendToResponseUrl(
    responseUrl: string,
    action: "replace" | "delete",
    options?: { message?: AdapterPostableMessage; threadTs?: string }
  ): Promise<Record<string, unknown>> {
    if (!isTrustedSlackResponseUrl(responseUrl)) {
      throw new ValidationError(
        "slack",
        "Refusing to send content to an untrusted Slack response_url"
      );
    }

    let payload: Record<string, unknown>;

    if (action === "delete") {
      payload = { delete_original: true };
    } else {
      const message = options?.message;
      if (!message) {
        throw new ValidationError(
          "slack",
          "Message required for replace action"
        );
      }
      const card = extractCard(message);
      if (card) {
        payload = {
          replace_original: true,
          text: resolveCardFallbackText(message, card),
          blocks: cardToBlockKit(card),
        };
      } else {
        payload = {
          replace_original: true,
          text: this.formatConverter.toResponseUrlText(message),
        };
      }
      if (options?.threadTs) {
        payload.thread_ts = options.threadTs;
      }
    }
    this.logger.debug("Slack response_url request", {
      action,
      threadTs: options?.threadTs,
    });
    const response = await this.postJson(responseUrl, payload);

    if (!response.ok) {
      const errorText = await response.text();
      this.logger.error("Slack response_url failed", {
        action,
        status: response.status,
        body: errorText,
      });
      throw new NetworkError(
        "slack",
        `Failed to ${action} via response_url: ${errorText}`
      );
    }
    const responseText = await response.text();
    if (responseText) {
      try {
        return JSON.parse(responseText) as Record<string, unknown>;
      } catch {
        return { raw: responseText };
      }
    }
    return {};
  }
}

export function createSlackAdapter(config?: SlackAdapterConfig): SlackAdapter {
  const mode = config?.mode ?? "webhook";
  const appToken = config?.appToken ?? process.env.SLACK_APP_TOKEN;

  if (mode === "socket") {
    if (!appToken) {
      throw new ValidationError(
        "slack",
        "appToken is required for socket mode. Set SLACK_APP_TOKEN or provide it in config."
      );
    }
    if (config?.clientId || config?.clientSecret) {
      throw new ValidationError(
        "slack",
        "Multi-workspace (clientId/clientSecret) is not supported in socket mode."
      );
    }
  }

  const webhookVerifier = config?.webhookVerifier;
  // webhookVerifier takes precedence over signingSecret (config) and the
  // SLACK_SIGNING_SECRET env var. When the caller wires up a verifier we
  // ignore both so an env-configured deployment can't silently shadow it.
  const signingSecret = webhookVerifier
    ? undefined
    : (config?.signingSecret ?? process.env.SLACK_SIGNING_SECRET);
  if (mode === "webhook" && !(signingSecret || webhookVerifier)) {
    throw new ValidationError(
      "slack",
      "signingSecret or webhookVerifier is required. Set SLACK_SIGNING_SECRET, provide signingSecret in config, or provide a webhookVerifier."
    );
  }

  // Auth fields (botToken, clientId, clientSecret, installationProvider) are
  // modal: botToken's presence selects single-workspace mode, its absence
  // selects multi-workspace (per-team token lookup via installations). Fall
  // back to env vars only when the caller passed no auth or verification
  // field, so an explicit auth setup (including signingSecret-only
  // multi-workspace configs) can't be silently mixed with ambient env auth —
  // while non-auth options (agentView, mode, logger, …) keep env auth
  // detection working.
  const noAuthConfig = !(
    config?.botToken ||
    config?.clientId ||
    config?.clientSecret ||
    config?.installationProvider ||
    config?.signingSecret ||
    config?.webhookVerifier
  );

  const resolved: SlackAdapterConfig = {
    agentView: config?.agentView,
    code: config?.code,
    apiUrl: config?.apiUrl,
    appToken,
    mode,
    signingSecret,
    botToken:
      config?.botToken ??
      (noAuthConfig ? process.env.SLACK_BOT_TOKEN : undefined),
    clientId:
      config?.clientId ??
      (noAuthConfig ? process.env.SLACK_CLIENT_ID : undefined),
    clientSecret:
      config?.clientSecret ??
      (noAuthConfig ? process.env.SLACK_CLIENT_SECRET : undefined),
    encryptionKey: config?.encryptionKey ?? process.env.SLACK_ENCRYPTION_KEY,
    installationKeyPrefix: config?.installationKeyPrefix,
    feedbackButtons: config?.feedbackButtons,
    footer: config?.footer,
    fetch: config?.fetch,
    fileTransport: config?.fileTransport,
    installationProvider: config?.installationProvider,
    loadingMessages: config?.loadingMessages,
    logger: config?.logger ?? new ConsoleLogger("info").child("slack"),
    nativeStreaming: config?.nativeStreaming,
    streamSegmentMaxAgeMs: config?.streamSegmentMaxAgeMs,
    sessionTitle: config?.sessionTitle,
    suggestedPrompts: config?.suggestedPrompts,
    socketForwardingSecret:
      config?.socketForwardingSecret ??
      process.env.SLACK_SOCKET_FORWARDING_SECRET,
    userName: config?.userName,
    unfurlWaitMs: config?.unfurlWaitMs,
    botUserId: config?.botUserId,
    webClientOptions: config?.webClientOptions,
    webhookVerifier,
  };
  return new SlackAdapter(resolved);
}

export type {
  SlackAppContext,
  SlackAppContextChangedEvent,
  SlackAppContextEntity,
} from "./agent-context";
// Re-export agent active-view context helpers for advanced use
export { getAppContext, normalizeAppContextEntities } from "./agent-context";
// Re-export card converter for advanced use
export { cardToBlockKit, cardToFallbackText } from "./cards";
export type { EncryptedTokenData } from "./crypto";
// Re-export crypto utilities for advanced use
export { decodeKey } from "./crypto";
export type { SlackBlock, SlackEvent, SlackMessageBlock } from "./event";
// Re-export format converter for advanced use
export {
  SlackFormatConverter,
  SlackFormatConverter as SlackMarkdownConverter,
} from "./markdown";
export { isBotMention } from "./mention";
