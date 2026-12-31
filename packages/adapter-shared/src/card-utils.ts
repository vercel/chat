/**
 * Shared card conversion utilities for adapters.
 *
 * These utilities reduce duplication across adapter implementations
 * for card-to-platform-format conversions.
 */

import type {
  ActionsElement,
  ButtonElement,
  CardChild,
  CardElement,
  ChartElement,
  TableElement,
} from "chat";
import {
  convertEmojiPlaceholders,
  cardChildToFallbackText as coreCardChildToFallbackText,
  tableElementToAscii,
} from "chat";

/**
 * Supported platform names for adapter utilities.
 */
export type PlatformName = "slack" | "gchat" | "teams" | "discord";

/**
 * Find the first actions element in card children, searching sections
 * depth-first.
 */
export function findCardActions(children: CardChild[]): ActionsElement | null {
  for (const child of children) {
    if (child.type === "actions") {
      return child;
    }
    if (child.type === "section") {
      const nested = findCardActions(child.children);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

/**
 * Truncate text to at most `maxLength` UTF-16 code units without splitting a
 * surrogate pair. End truncated text with an ellipsis (`…`) if it fits.
 */
export function truncateWithEllipsis(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  if (maxLength < 1) {
    return "";
  }

  let end = Math.trunc(maxLength) - 1;
  // A code point above U+FFFF needs both UTF-16 code units.
  if ((text.codePointAt(end - 1) ?? 0) > 0xffff) {
    end--;
  }
  return `${text.slice(0, end)}\u2026`;
}

/**
 * Button style mappings per platform.
 *
 * Maps our standard button styles ("primary", "danger") to
 * platform-specific values.
 */
export const BUTTON_STYLE_MAPPINGS: Record<
  PlatformName,
  Record<string, string>
> = {
  slack: { primary: "primary", danger: "danger" },
  gchat: { primary: "primary", danger: "danger" }, // Colors handled via buttonColor
  teams: { primary: "positive", danger: "destructive" },
  discord: { primary: "primary", danger: "danger" },
};

/**
 * Create a platform-specific emoji converter function.
 *
 * Returns a function that converts emoji placeholders (e.g., `{{emoji:wave}}`)
 * to the platform's native format.
 *
 * @example
 * ```typescript
 * const convertEmoji = createEmojiConverter("slack");
 * convertEmoji("{{emoji:wave}} Hello"); // ":wave: Hello"
 * ```
 */
export function createEmojiConverter(
  platform: PlatformName
): (text: string) => string {
  return (text: string) => convertEmojiPlaceholders(text, platform);
}

/**
 * Map a button style to the platform-specific value.
 *
 * @example
 * ```typescript
 * mapButtonStyle("primary", "teams"); // "positive"
 * mapButtonStyle("danger", "slack");  // "danger"
 * mapButtonStyle(undefined, "teams"); // undefined
 * ```
 */
export function mapButtonStyle(
  style: ButtonElement["style"],
  platform: PlatformName
): string | undefined {
  if (!style) {
    return undefined;
  }
  return BUTTON_STYLE_MAPPINGS[platform][style];
}

/**
 * Options for fallback text generation.
 */
export interface FallbackTextOptions {
  /** Bold format string (default: "*" for mrkdwn, "**" for markdown) */
  boldFormat?: "*" | "**";
  /** Line break between sections (default: "\n") */
  lineBreak?: "\n" | "\n\n";
  /** Platform for emoji conversion (optional) */
  platform?: PlatformName;
}

/**
 * Generate fallback plain text from a card element.
 *
 * Used when the platform can't render rich cards or for notification previews.
 * Consolidates duplicate implementations from individual adapters.
 *
 * @example
 * ```typescript
 * // Slack-style (mrkdwn)
 * cardToFallbackText(card, { boldFormat: "*", platform: "slack" });
 *
 * // Teams-style (markdown with double line breaks)
 * cardToFallbackText(card, { boldFormat: "**", lineBreak: "\n\n", platform: "teams" });
 * ```
 */
export function cardToFallbackText(
  card: CardElement,
  options: FallbackTextOptions = {}
): string {
  const { boldFormat = "*", lineBreak = "\n", platform } = options;

  const convertText = platform
    ? createEmojiConverter(platform)
    : (t: string) => t;

  const parts: string[] = [];

  if (card.title) {
    parts.push(`${boldFormat}${convertText(card.title)}${boldFormat}`);
  }

  if (card.subtitle) {
    parts.push(convertText(card.subtitle));
  }

  for (const child of card.children) {
    const text = childToFallbackText(child, convertText);
    if (text) {
      parts.push(text);
    }
  }

  return parts.join(lineBreak);
}

/**
 * Convert a card child element to fallback text.
 * Internal helper for cardToFallbackText.
 */
function childToFallbackText(
  child: CardChild,
  convertText: (t: string) => string
): string | null {
  switch (child.type) {
    case "text":
      return convertText(child.content);
    case "link":
      return `${convertText(child.label)} (${child.url})`;
    case "fields":
      return child.children
        .map((f) => `${convertText(f.label)}: ${convertText(f.value)}`)
        .join("\n");
    case "actions":
      // Actions are interactive-only — exclude from fallback text.
      // Fallback text is used for notifications and screen readers where buttons aren't actionable.
      // See: https://docs.slack.dev/reference/methods/chat.postMessage
      return null;
    case "section":
      return child.children
        .map((c) => childToFallbackText(c, convertText))
        .filter(Boolean)
        .join("\n");
    case "table":
      return tableElementToAscii(
        child.headers.map(convertText),
        child.rows.map((row) => row.map(convertText))
      );
    case "chart":
      return chartToFallbackText(child, convertText);
    case "divider":
      return "---";
    case "text_input":
      return convertText(child.label);
    default: {
      const fallback = coreCardChildToFallbackText(child);
      return fallback ? convertText(fallback) : null;
    }
  }
}

function chartToFallbackText(
  element: ChartElement,
  convertText: (t: string) => string
): string {
  const title = convertText(element.title);
  const { chart } = element;

  if (chart.type === "pie") {
    const table = tableElementToAscii(
      ["Label", "Value"],
      chart.segments.map((segment) => [
        convertText(segment.label),
        String(segment.value),
      ])
    );
    return `${title}\n${table}`;
  }

  const headers = [
    convertText(chart.xLabel ?? ""),
    ...chart.series.map((series) => convertText(series.name)),
  ];
  const rows = chart.categories.map((category) => [
    convertText(category),
    ...chart.series.map((series) => {
      const point = series.data.find((entry) => entry.label === category);
      return point ? String(point.value) : "";
    }),
  ]);
  return `${title}\n${tableElementToAscii(headers, rows)}`;
}

/**
 * Escape a cell value for use in a GFM pipe table.
 * Escapes `|` to `\|` and replaces newlines with spaces.
 */
export function escapeTableCell(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r\n|[\r\n]/g, " ");
}

const GFM_ALIGNMENT = { left: ":---", center: ":---:", right: "---:" } as const;

/**
 * Render a TableElement as a GFM markdown table with properly escaped cells.
 * Shared by adapters that support native GFM table rendering (GitHub, Linear, Discord).
 */
export function renderGfmTable(table: TableElement): string[] {
  const headers = table.headers.map(escapeTableCell);
  const lines: string[] = [];
  lines.push(`| ${headers.join(" | ")} |`);
  const separators = headers.map((_, index) => {
    const align = table.align?.[index];
    return align ? GFM_ALIGNMENT[align] : "---";
  });
  lines.push(`| ${separators.join(" | ")} |`);
  for (const row of table.rows) {
    const cells = row.map(escapeTableCell);
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines;
}
