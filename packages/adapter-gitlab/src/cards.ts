import { cardToMarkdown } from "@chat-adapter/shared";
import type { CardElement } from "chat";

const URL_UNSAFE_PATTERN = /[\s()<>]/g;

/** Render a card as GitLab Flavored Markdown. */
export function cardToGitLabMarkdown(card: CardElement): string {
  return cardToMarkdown(card, escapeUrl);
}

/**
 * Percent-encode characters that would end a markdown link destination early.
 */
function escapeUrl(url: string): string {
  return url.replace(
    URL_UNSAFE_PATTERN,
    (char) =>
      `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
  );
}
