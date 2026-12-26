import { cardToMarkdown, extractCard } from "@chat-adapter/shared";
import { type AdapterPostableMessage, convertEmojiPlaceholders } from "chat";
import type { GitHubFormatConverter } from "./markdown";

const URL_UNSAFE_PATTERN = /[\p{Cc}\s<>\\]/gu;
const ENTITY_START = /&(?=#?[a-z0-9]+;)/gi;
const PARENTHESES = /[()]/g;

// Backslash-escape parentheses so GitHub keeps them in the URL, even when
// unbalanced. Protect literal character references such as &copy; as well.
function escapeUrl(url: string): string {
  return url
    .replace(URL_UNSAFE_PATTERN, encodeURIComponent)
    .replace(PARENTHESES, "\\$&")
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
