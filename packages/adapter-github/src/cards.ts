import { cardToMarkdown, extractCard } from "@chat-adapter/shared";
import { type AdapterPostableMessage, convertEmojiPlaceholders } from "chat";
import type { GitHubFormatConverter } from "./markdown";

const URL_DELIMITERS = /[\p{Cc}\s<>\\()]/gu;
const ENTITY_START = /&(?=#?[a-z0-9]+;)/gi;

// Escape parentheses for Markdown without changing the URL. Encode literal
// backslashes in the same pass so they can't escape a closing delimiter.
function escapeUrl(url: string): string {
  return url
    .replace(URL_DELIMITERS, (char) =>
      char === "(" || char === ")" ? `\\${char}` : encodeURIComponent(char)
    )
    .replace(ENTITY_START, "&amp;");
}

export function renderGitHubComment(
  message: AdapterPostableMessage,
  converter: GitHubFormatConverter
): string {
  const card = extractCard(message);
  const body = card
    ? cardToMarkdown(card, escapeUrl)
    : converter.renderPostable(message);
  return convertEmojiPlaceholders(body, "github");
}
