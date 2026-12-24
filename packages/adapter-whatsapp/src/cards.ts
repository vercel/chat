/**
 * Convert CardElement to WhatsApp interactive messages or text fallback.
 *
 * Two interactive shapes are produced:
 * - Reply buttons: the first 3 buttons, with titles truncated to 20 chars
 * - CTA URL: a single link button mapped to interactive.type "cta_url"
 *
 * Cards that match neither shape become formatted text messages. List
 * messages are not produced.
 *
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-messages
 */

import {
  decodeCallbackData,
  encodeCallbackData,
  findCardActions,
  truncateWithEllipsis,
} from "@chat-adapter/shared";
import type {
  ActionsElement,
  ButtonElement,
  CardChild,
  CardElement,
  ChartElement,
  FieldsElement,
  LinkButtonElement,
  TableElement,
  TextElement,
} from "chat";
import { chartElementToFallbackText, tableElementToAscii } from "chat";
import type { WhatsAppInteractiveMessage } from "./types";

/** cta_url URLs must be web links — Meta rejects other schemes. */
const HTTP_URL_REGEX = /^https?:\/\//i;

/** Maximum number of reply buttons WhatsApp allows */
const MAX_REPLY_BUTTONS = 3;

/** Maximum character length for a button title */
const MAX_BUTTON_TITLE_LENGTH = 20;

/** Maximum character length for the body text */
const MAX_BODY_LENGTH = 1024;

/** Maximum character length for a text header */
const MAX_HEADER_LENGTH = 60;

/**
 * Result of converting a CardElement. Either an interactive message
 * (when buttons fit WhatsApp constraints) or a text fallback.
 */
export type WhatsAppCardResult =
  | { interactive: WhatsAppInteractiveMessage; type: "interactive" }
  | { text: string; type: "text" };

/**
 * Encode an action ID and optional value into a callback data string.
 * Format: "chat:{json}" where json is { a: actionId, v?: value }
 */
export function encodeWhatsAppCallbackData(
  actionId: string,
  value?: string
): string {
  return encodeCallbackData(actionId, value);
}

/**
 * Decode callback data from a WhatsApp interactive reply.
 * Returns the actionId and optional value.
 */
export function decodeWhatsAppCallbackData(data?: string): {
  actionId: string;
  value: string | undefined;
} {
  return decodeCallbackData(data, "whatsapp_callback");
}

/** Options for {@link cardToWhatsApp}. */
export interface CardToWhatsAppOptions {
  /**
   * Allow promoting a lone LinkButton to a native cta_url message.
   * Disabled when media accompanies the card, where the text fallback
   * doubles as the media caption and an extra interactive send would
   * change the delivery shape. Defaults to true.
   */
  allowCtaUrl?: boolean;
}

/**
 * Convert a CardElement to a WhatsApp message payload.
 *
 * If the card has reply buttons, produces an interactive button message
 * from the first 3, with titles truncated to 20 chars. A card whose only interactive element is a single
 * LinkButton with an http(s) URL — and whose content the interactive
 * body can carry without loss — becomes a native cta_url message.
 * Otherwise, produces a text fallback.
 */
export function cardToWhatsApp(
  card: CardElement,
  options?: CardToWhatsAppOptions
): WhatsAppCardResult {
  const actions = findCardActions(card.children);
  const actionButtons = actions ? extractReplyButtons(actions) : null;

  if (actionButtons) {
    // Link buttons can't be WhatsApp reply buttons and cta_url can't mix
    // with them — keep their URLs reachable by appending them to the body.
    const bodyText = buildBodyText(card, cardLinkButtonLines(card));

    return {
      type: "interactive",
      interactive: {
        type: "button",
        ...buildInteractiveEnvelope(
          card,
          bodyText || "Please choose an option"
        ),
        action: {
          buttons: actionButtons.map((btn) => ({
            type: "reply" as const,
            reply: {
              id: encodeWhatsAppCallbackData(btn.id, btn.value),
              title: truncateWithEllipsis(btn.label, MAX_BUTTON_TITLE_LENGTH),
            },
          })),
        },
      },
    };
  }

  if (options?.allowCtaUrl !== false) {
    const ctaLink = findPromotableCtaLink(card);
    if (ctaLink) {
      return {
        type: "interactive",
        interactive: {
          type: "cta_url",
          ...buildInteractiveEnvelope(card, buildBodyText(card) || "Open link"),
          action: {
            name: "cta_url",
            parameters: {
              display_text: truncateWithEllipsis(
                ctaLink.label,
                MAX_BUTTON_TITLE_LENGTH
              ),
              url: ctaLink.url,
            },
          },
        },
      };
    }
  }

  // Fallback to text
  return {
    type: "text",
    text: cardToWhatsAppText(card),
  };
}

/**
 * Convert a CardElement to WhatsApp-formatted text.
 *
 * Used as fallback when interactive messages can't represent the card.
 * Uses WhatsApp markdown: *bold*, _italic_, ~strikethrough~.
 */
export function cardToWhatsAppText(card: CardElement): string {
  const lines: string[] = [];

  if (card.title) {
    lines.push(`*${escapeWhatsApp(card.title)}*`);
  }

  if (card.subtitle) {
    lines.push(escapeWhatsApp(card.subtitle));
  }

  if ((card.title || card.subtitle) && card.children.length > 0) {
    lines.push("");
  }

  if (card.imageUrl) {
    lines.push(card.imageUrl);
    lines.push("");
  }

  for (let i = 0; i < card.children.length; i++) {
    const child = card.children[i];
    const childLines = renderChild(child);

    if (childLines.length > 0) {
      lines.push(...childLines);

      if (i < card.children.length - 1) {
        lines.push("");
      }
    }
  }

  return lines.join("\n");
}

/**
 * Render "Label: url" lines for every LinkButton in a card, including
 * those nested inside sections. Caption/fallback text excludes action
 * elements, so these lines keep link URLs reachable.
 */
export function cardLinkButtonLines(card: CardElement): string[] {
  return collectLinkButtons(card.children).map(
    (link) => `${link.label}: ${link.url}`
  );
}

/**
 * Generate plain text fallback from a card. The only formatting is the code
 * block around each table and chart.
 */
export function cardToPlainText(card: CardElement): string {
  return [
    card.title,
    card.subtitle,
    ...card.children
      .flatMap(childToBodyParts)
      .map((part) => (typeof part === "string" ? part : renderAscii(part))),
  ]
    .filter(Boolean)
    .join("\n");
}

// =============================================================================
// Private helpers
// =============================================================================

function renderChild(child: CardChild): string[] {
  switch (child.type) {
    case "text":
      return renderText(child);

    case "fields":
      return renderFields(child);

    case "actions":
      return renderActions(child);

    case "section":
      return child.children.flatMap(renderChild);

    case "image":
      if (child.alt) {
        return [`${child.alt}: ${child.url}`];
      }
      return [child.url];

    case "divider":
      return ["---"];

    case "link":
      return [`${escapeWhatsApp(child.label)}: ${child.url}`];

    case "table":
    case "chart":
      return [renderAscii(child)].filter(Boolean);

    case "text_input":
      // WhatsApp cards can't take typed input.
      return [];

    default:
      child satisfies never;
      return [];
  }
}

/**
 * Render a table or chart as an ASCII table in a code block, which keeps the
 * columns aligned. Drops rows from the end when the block would be longer than
 * `maxLength`, and returns an empty string when not even one line fits.
 */
function renderAscii(
  element: ChartElement | TableElement,
  maxLength = Number.POSITIVE_INFINITY
): string {
  const ascii =
    element.type === "table"
      ? tableElementToAscii(element.headers, element.rows)
      : chartElementToFallbackText(element);
  if (!ascii) {
    return "";
  }
  const block = codeBlock(ascii);
  if (block.length <= maxLength) {
    return block;
  }

  const omitted = "\n…";
  const end = ascii.lastIndexOf("\n", maxLength - codeBlock(omitted).length);
  return end > 0 ? codeBlock(ascii.slice(0, end) + omitted) : "";
}

function codeBlock(text: string): string {
  return `\`\`\`\n${text}\n\`\`\``;
}

function renderText(text: TextElement): string[] {
  switch (text.style) {
    case "bold":
      return [`*${escapeWhatsApp(text.content)}*`];
    case "muted":
      return [`_${escapeWhatsApp(text.content)}_`];
    default:
      return [escapeWhatsApp(text.content)];
  }
}

function renderFields(fields: FieldsElement): string[] {
  return fields.children.map(
    (field) =>
      `*${escapeWhatsApp(field.label)}:* ${escapeWhatsApp(field.value)}`
  );
}

function renderActions(actions: ActionsElement): string[] {
  const buttonTexts = actions.children.map((button) => {
    if (button.type === "link-button") {
      return `${escapeWhatsApp(button.label)}: ${button.url}`;
    }
    return `[${escapeWhatsApp(button.label)}]`;
  });

  return [buttonTexts.join(" | ")];
}

/**
 * Flatten a card child into the parts of an interactive body. Tables and
 * charts stay unrendered so buildBodyText can fit them to the space left.
 */
function childToBodyParts(
  child: CardChild
): (ChartElement | TableElement | string)[] {
  switch (child.type) {
    case "text":
      return [child.content];
    case "fields":
      return child.children.map((f) => `${f.label}: ${f.value}`);
    case "link":
      return [`${child.label}: ${child.url}`];
    case "section":
      return child.children.flatMap(childToBodyParts);
    case "table":
    case "chart":
      return [child];
    case "actions":
    case "divider":
    case "image":
    case "text_input":
      return [];
    default:
      child satisfies never;
      return [];
  }
}

/**
 * Extract reply buttons from an ActionsElement, only if they fit
 * WhatsApp constraints (max 3 buttons, each with an ID).
 */
function extractReplyButtons(actions: ActionsElement): ButtonElement[] | null {
  const buttons: ButtonElement[] = [];

  for (const child of actions.children) {
    if (child.type === "button" && child.id) {
      buttons.push(child);
    }
    // Link buttons can't be WhatsApp reply buttons — skip them
  }

  if (buttons.length === 0) {
    return null;
  }

  // WhatsApp allows max 3 reply buttons — take the first 3
  return buttons.slice(0, MAX_REPLY_BUTTONS);
}

/**
 * Build the header/body envelope shared by all interactive messages.
 */
function buildInteractiveEnvelope(
  card: CardElement,
  bodyText: string
): {
  body: { text: string };
  header?: { text: string; type: "text" };
} {
  return {
    ...(card.title
      ? {
          header: {
            type: "text" as const,
            text: truncateWithEllipsis(card.title, MAX_HEADER_LENGTH),
          },
        }
      : {}),
    body: {
      text: truncateWithEllipsis(bodyText, MAX_BODY_LENGTH),
    },
  };
}

/**
 * Find a LinkButton that can be promoted to a native cta_url message.
 *
 * Meta CTA URL messages support exactly one URL button and cannot mix
 * with reply buttons, selects, or radio selects, so promotion requires
 * the card's only interactive element (across every actions row) to be
 * a single LinkButton. The URL must be http(s) and the label non-empty,
 * or the Cloud API rejects the send with a 400 — anything else keeps
 * the always-deliverable text fallback.
 */
function findPromotableCtaLink(card: CardElement): LinkButtonElement | null {
  if (card.imageUrl) {
    return null;
  }

  const interactiveChildren = collectActions(card.children).flatMap(
    (actions) => actions.children
  );
  if (interactiveChildren.length !== 1) {
    return null;
  }

  const candidate = interactiveChildren[0];
  if (candidate.type !== "link-button") {
    return null;
  }

  if (!(HTTP_URL_REGEX.test(candidate.url) && candidate.label.trim())) {
    return null;
  }

  if (!childrenFitCtaBody(card.children)) {
    return null;
  }

  return candidate;
}

/**
 * Whether a card's children suit a cta_url body. An interactive body leaves
 * out images and may drop table and chart rows to fit its length limit, so
 * cards with those or inline links keep the text fallback.
 */
function childrenFitCtaBody(children: CardChild[]): boolean {
  return children.every((child) => {
    switch (child.type) {
      case "actions":
      case "divider":
      case "fields":
      case "text":
        return true;
      case "section":
        return childrenFitCtaBody(child.children);
      default:
        return false;
    }
  });
}

/**
 * Collect every ActionsElement in a list of card children, including
 * those nested inside sections.
 */
function collectActions(children: CardChild[]): ActionsElement[] {
  const found: ActionsElement[] = [];
  for (const child of children) {
    if (child.type === "actions") {
      found.push(child);
    } else if (child.type === "section") {
      found.push(...collectActions(child.children));
    }
  }
  return found;
}

/**
 * Collect every LinkButton across all actions rows in a card.
 */
function collectLinkButtons(children: CardChild[]): LinkButtonElement[] {
  return collectActions(children).flatMap((actions) =>
    actions.children.filter(
      (child): child is LinkButtonElement => child.type === "link-button"
    )
  );
}

/**
 * Build body text from card content (excluding actions), followed by
 * `extraLines`. Tables and charts get the space the other text leaves, so a
 * long table can't push out the question that the buttons answer.
 */
function buildBodyText(card: CardElement, extraLines: string[] = []): string {
  const parts = [
    card.subtitle ?? "",
    ...card.children.flatMap(childToBodyParts),
    ...extraLines,
  ].filter((part) => part !== "");

  let available = MAX_BODY_LENGTH;
  for (const part of parts) {
    if (typeof part === "string") {
      available -= part.length + 1;
    }
  }

  return parts
    .map((part) => {
      if (typeof part === "string") {
        return part;
      }
      const block = renderAscii(part, available);
      if (block) {
        available -= block.length + 1;
      }
      return block;
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Escape WhatsApp formatting characters.
 */
function escapeWhatsApp(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\*/g, "\\*")
    .replace(/_/g, "\\_")
    .replace(/~/g, "\\~")
    .replace(/`/g, "\\`");
}
