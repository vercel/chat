import { cardToMarkdown, extractCard } from "@chat-adapter/shared";
import { type AdapterPostableMessage, convertEmojiPlaceholders } from "chat";
import type { GitHubFormatConverter } from "./markdown";

export function renderGitHubComment(
  message: AdapterPostableMessage,
  converter: GitHubFormatConverter
): string {
  const card = extractCard(message);
  const body = card ? cardToMarkdown(card) : converter.renderPostable(message);
  return convertEmojiPlaceholders(body, "github");
}
