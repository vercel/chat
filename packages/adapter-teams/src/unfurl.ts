import { createEmojiConverter } from "@chat-adapter/shared";
import type {
  MessagingExtensionAttachment,
  MessagingExtensionResponse,
  ThumbnailCard,
} from "@microsoft/teams.api";
import { type CardElement, isCardElement, isJSX, toCardElement } from "chat";
import { cardToAdaptiveCard } from "./cards";
import type { TeamsLinkUnfurlPreview, TeamsLinkUnfurlResult } from "./types";

const convertEmoji = createEmojiConverter("teams");

const CARD_VERSION = /^\d+\.\d+$/;
const ADAPTIVE_CARD_CONTENT_TYPE = "application/vnd.microsoft.card.adaptive";
const THUMBNAIL_CARD_CONTENT_TYPE = "application/vnd.microsoft.card.thumbnail";

/**
 * How long an `onLinkUnfurl` handler may run before the adapter answers the
 * `composeExtension/queryLink` invoke with an empty result. Microsoft Teams
 * enforces a 5-second timeout on messaging extension invokes, so 4 seconds
 * leaves headroom for SDK overhead and transport.
 */
export const LINK_UNFURL_TIMEOUT_MS = 4000;

/**
 * Extracts a safe hostname for debug/error logs so query parameters or tokens
 * on shared URLs are never written to logs.
 */
export function urlHostForLog(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds Microsoft Teams' synchronous `composeExtension/queryLink` response.
 * Returning a valid 200 result (even with empty `attachments`) prevents Teams
 * from showing "Unable to reach app".
 */
export function unfurlInvokeResponse(
  attachments: MessagingExtensionAttachment[] = []
): MessagingExtensionResponse {
  return {
    composeExtension: {
      attachmentLayout: "list",
      attachments,
      type: "result",
    },
  };
}

/**
 * Converts a `TeamsLinkUnfurlResult` into Teams messaging extension
 * attachments (an Adaptive Card plus an optional thumbnail preview).
 *
 * Returns `[]` for `null` or `undefined`, and `null` when a value is not a
 * valid card or raw Adaptive Card object.
 */
export function linkUnfurlResultToAttachments(
  result: TeamsLinkUnfurlResult | null | undefined
): MessagingExtensionAttachment[] | null {
  if (result == null) {
    return [];
  }

  const resolved = resolveUnfurlContent(result);
  if (!resolved) {
    return null;
  }

  const preview = resolved.preview
    ? linkUnfurlPreviewToAttachment(resolved.preview)
    : undefined;

  return [
    {
      content: resolved.adaptiveCard,
      contentType: ADAPTIVE_CARD_CONTENT_TYPE,
      ...(preview ? { preview } : {}),
    },
  ];
}

function resolveCardElement(value: unknown): CardElement | null {
  if (isCardElement(value)) {
    return value;
  }
  if (isJSX(value)) {
    return toCardElement(value);
  }
  return null;
}

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRawAdaptiveCard(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    "type" in value &&
    value.type === "AdaptiveCard" &&
    "version" in value &&
    typeof value.version === "string" &&
    CARD_VERSION.test(value.version) &&
    (!("body" in value) || Array.isArray(value.body)) &&
    (!("actions" in value) || Array.isArray(value.actions))
  );
}

function resolveUnfurlContent(
  result: TeamsLinkUnfurlResult
): { adaptiveCard: object; preview?: TeamsLinkUnfurlPreview } | null {
  if (!isPlainObject(result)) {
    return null;
  }

  const directCard = resolveCardElement(result);
  if (directCard) {
    return { adaptiveCard: cardToAdaptiveCard(directCard) };
  }

  if ("adaptiveCard" in result) {
    if ("card" in result || !isRawAdaptiveCard(result.adaptiveCard)) {
      return null;
    }
    return {
      adaptiveCard: result.adaptiveCard,
      ...(result.preview ? { preview: result.preview } : {}),
    };
  }

  if ("card" in result) {
    const card = resolveCardElement(result.card);
    if (!card) {
      return null;
    }
    return {
      adaptiveCard: cardToAdaptiveCard(card),
      ...(result.preview ? { preview: result.preview } : {}),
    };
  }

  return null;
}

function linkUnfurlPreviewToAttachment(
  preview: TeamsLinkUnfurlPreview
): MessagingExtensionAttachment | undefined {
  const content: ThumbnailCard = {
    ...(preview.title ? { title: convertEmoji(preview.title) } : {}),
    ...(preview.subtitle ? { subtitle: convertEmoji(preview.subtitle) } : {}),
    ...(preview.text ? { text: convertEmoji(preview.text) } : {}),
    ...(preview.imageUrl ? { images: [{ url: preview.imageUrl }] } : {}),
  };

  if (Object.keys(content).length === 0) {
    return undefined;
  }

  return {
    content,
    contentType: THUMBNAIL_CARD_CONTENT_TYPE,
  };
}
