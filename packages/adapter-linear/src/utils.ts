import { extractCard, ValidationError } from "@chat-adapter/shared";
import type { PageInfo } from "@linear/sdk";
import type { AdapterPostableMessage, FetchOptions } from "chat";
import { convertEmojiPlaceholders } from "chat";
import { cardToLinearMarkdown } from "./cards";
import type { LinearFormatConverter } from "./markdown";
import type { LinearAgentSessionThreadId, LinearThreadId } from "./types";

export function renderMessageToLinearMarkdown(
  message: AdapterPostableMessage,
  formatConverter: LinearFormatConverter
): string {
  const card = extractCard(message);
  const rendered = card
    ? cardToLinearMarkdown(card)
    : formatConverter.renderPostable(message);

  return convertEmojiPlaceholders(rendered, "linear");
}

/**
 * Narrow a decoded thread to the agent-session case before session-only work.
 */
export function assertAgentSessionThread(
  thread: LinearThreadId
): asserts thread is LinearAgentSessionThreadId {
  if (!thread.agentSessionId) {
    throw new ValidationError(
      "linear",
      "Expected a Linear agent session thread"
    );
  }
}

const PROFILE_URL_REGEX = /^https:\/\/linear\.app\/\S+\/profiles\/([^/?#]+)/;

/**
 * Get a user display name from its profile URL.
 * Bit of a hack to avoid fetching the user just to get the display name.
 */
export function getUserNameFromProfileUrl(url: string): string {
  const match = url.match(PROFILE_URL_REGEX);
  if (!match) {
    return "";
  }

  return match[1];
}

/**
 * Calculate an expiry timestamp given an optional expiresIn duration in seconds.
 */
export function calculateExpiry(expiresIn?: number): number | null {
  return typeof expiresIn === "number" ? Date.now() + expiresIn * 1000 : null;
}

// See PaginationOrderBy and comments(orderBy:) in the Linear GraphQL schema.
// Linear returns newest first with `first` and oldest first with `last`.
// Both continue from the end of the returned page, before we reorder it.
export function linearPageArgs(options?: FetchOptions) {
  const limit = options?.limit ?? 50;
  const cursor = options?.cursor;
  return options?.direction === "forward"
    ? { last: limit, ...(cursor && { before: cursor }) }
    : { first: limit, ...(cursor && { after: cursor }) };
}

export function nextLinearCursor(page: PageInfo, options?: FetchOptions) {
  const more =
    options?.direction === "forward" ? page.hasPreviousPage : page.hasNextPage;
  return more && page.endCursor !== options?.cursor
    ? (page.endCursor ?? undefined)
    : undefined;
}
