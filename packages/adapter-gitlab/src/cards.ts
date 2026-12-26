import { cardToMarkdown } from "@chat-adapter/shared";
import type { CardElement } from "chat";

const URL_UNSAFE_PATTERN = /[\p{Cc}\s<>\\]/gu;
const ENTITY_START = /&(?=#?[a-z0-9]+;)/gi;

/** Render a card as GitLab Flavored Markdown. */
export function cardToGitLabMarkdown(card: CardElement): string {
  return cardToMarkdown(card, escapeUrl);
}

// Encode whitespace as UTF-8. encodeURIComponent leaves parentheses alone,
// so keep GitLab's existing percent-encoding for those two delimiters.
function escapeUrl(url: string): string {
  return url
    .replace(URL_UNSAFE_PATTERN, encodeURIComponent)
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replace(ENTITY_START, "&amp;");
}
