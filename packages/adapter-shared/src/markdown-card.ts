import {
  type CardChild,
  type CardElement,
  cardChildToFallbackText,
} from "chat";
import { renderGfmTable } from "./card-utils";

const MARKDOWN_SPECIAL = /[\\*_[\]]/g;
// Children that need a blank line around them: "---" right after text makes
// that text a heading, and text right after a table becomes a table row.
const BLOCK_CHILD_TYPES = new Set(["chart", "divider", "section", "table"]);

type EscapeUrl = (url: string) => string;

/**
 * Render a card for Markdown comments. Link and image URLs pass through
 * unchanged unless the adapter supplies an escape function.
 */
export function cardToMarkdown(
  card: CardElement,
  escapeUrl: EscapeUrl = (url) => url
): string {
  const lines: string[] = [];
  if (card.title) {
    lines.push(`**${escapeMarkdown(card.title)}**`);
  }
  if (card.subtitle) {
    lines.push(escapeMarkdown(card.subtitle));
  }
  if (lines.length && card.children.length) {
    lines.push("");
  }
  if (card.imageUrl) {
    lines.push(`![](${escapeUrl(card.imageUrl)})`, "");
  }

  for (const [index, child] of card.children.entries()) {
    const childLines = renderChild(child, escapeUrl);
    if (childLines.length === 0) {
      continue;
    }
    lines.push(...childLines);
    if (index < card.children.length - 1) {
      lines.push("");
    }
  }
  return lines.join("\n");
}

function renderChild(child: CardChild, escapeUrl: EscapeUrl): string[] {
  switch (child.type) {
    case "text":
      if (child.style === "bold") {
        return [`**${child.content}**`];
      }
      if (child.style === "muted") {
        return [`_${child.content}_`];
      }
      return [child.content];
    case "fields":
      return child.children.map(
        (field) =>
          `**${escapeMarkdown(field.label)}:** ${escapeMarkdown(field.value)}`
      );
    case "actions": {
      const buttons = child.children.map((button) => {
        const label = escapeMarkdown(button.label);
        return button.type === "link-button"
          ? `[${label}](${escapeUrl(button.url)})`
          : `**[${label}]**`;
      });
      return [buttons.join(" • ")];
    }
    case "section":
      return child.children.flatMap((item, index) => {
        const lines = renderChild(item, escapeUrl);
        const previous = child.children[index - 1];
        const separate =
          previous &&
          lines.length > 0 &&
          (BLOCK_CHILD_TYPES.has(item.type) ||
            BLOCK_CHILD_TYPES.has(previous.type));
        return separate ? ["", ...lines] : lines;
      });
    case "image":
      return [`![${escapeMarkdown(child.alt ?? "")}](${escapeUrl(child.url)})`];
    case "link":
      return [`[${escapeMarkdown(child.label)}](${escapeUrl(child.url)})`];
    case "divider":
      return ["---"];
    case "table":
      return renderGfmTable(child);
    default: {
      const text = cardChildToFallbackText(child);
      return text ? [text] : [];
    }
  }
}

function escapeMarkdown(text: string): string {
  return text.replace(MARKDOWN_SPECIAL, "\\$&");
}
