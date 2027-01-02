import { ValidationError } from "@chat-adapter/shared";
import type { LinearClient } from "@linear/sdk";
import type { ListThreadsOptions } from "chat";

/** The last comment's time, then the roots listed. */
const CURSOR_PATTERN = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)_([\w,-]*)$/;
/** Enough of a UUID to tell an issue's roots apart in a short cursor. */
const ROOT_KEY_LENGTH = 12;
const DEFAULT_LIMIT = 50;
const FEED_PAGE_SIZE = 50;
/**
 * Keeps one call short on issues with long discussions, unless many comments
 * share a timestamp. It also caps a call at 250 roots, the most Linear can load in one request.
 */
const MAX_FEED_PAGES = 5;

const FEED_QUERY = /* GraphQL */ `
  query LinearAdapterIssueThreads(
    $issueId: String!
    $first: Int!
    $after: String
    $comments: CommentFilter
  ) {
    issue(id: $issueId) {
      id
      comments(
        first: $first
        after: $after
        filter: $comments
        orderBy: createdAt
      ) {
        nodes {
          id
          createdAt
          parent {
            id
          }
        }
        pageInfo {
          hasNextPage
        }
      }
    }
  }
`;

interface FeedResponse {
  issue: {
    comments: {
      nodes: {
        createdAt: string;
        id: string;
        parent?: { id: string } | null;
      }[];
      pageInfo: { hasNextPage: boolean };
    };
    id: string;
  };
}

export interface ActiveRoot {
  id: string;
  lastReplyAt?: Date;
}

/**
 * List an issue's root comments, most recently active first.
 *
 * Linear can't sort roots by their newest reply, so this reads the issue's
 * comments and replies together, newest first, and lists a root the first time
 * it or one of its replies appears. The cursor remembers the listed roots, so
 * changes between pages don't repeat or skip a thread.
 */
export async function listActiveRoots(
  client: LinearClient,
  issueId: string,
  options: ListThreadsOptions = {}
): Promise<{ issueId: string; nextCursor?: string; roots: ActiveRoot[] }> {
  const cursor = options.cursor
    ? CURSOR_PATTERN.exec(options.cursor)
    : undefined;
  if (cursor === null) {
    throw new ValidationError("linear", "Invalid Linear thread list cursor");
  }
  const limit = options.limit || DEFAULT_LIMIT;
  const roots: ActiveRoot[] = [];
  let readUntil = cursor?.[1];
  const listed = new Set(cursor?.[2].split(","));
  const nextCursor = () => `${readUntil}_${[...listed].join(",")}`;
  const resumedAt = readUntil;
  let after: string | undefined;
  let resolvedIssueId = issueId;

  // Keep reading past the page cap until something changes, or the same cursor
  // would be returned again.
  for (
    let page = 0;
    page < MAX_FEED_PAGES || (roots.length === 0 && readUntil === resumedAt);
    page++
  ) {
    const { data } = await client.client.rawRequest<
      FeedResponse,
      Record<string, unknown>
    >(FEED_QUERY, {
      issueId,
      first: FEED_PAGE_SIZE,
      after,
      comments: readUntil ? { createdAt: { lte: readUntil } } : undefined,
    });
    // The SDK throws when a response has no data.
    const { id, comments } = (data as FeedResponse).issue;
    const { nodes, pageInfo } = comments;
    resolvedIssueId = id;

    for (const [index, comment] of nodes.entries()) {
      const root = comment.parent ?? comment;
      readUntil = comment.createdAt;
      const key = root.id.slice(-ROOT_KEY_LENGTH);
      if (listed.has(key)) {
        continue;
      }
      listed.add(key);
      roots.push({
        id: root.id,
        lastReplyAt: comment.parent ? new Date(comment.createdAt) : undefined,
      });
      if (roots.length === limit) {
        const hasMore = index < nodes.length - 1 || pageInfo.hasNextPage;
        return {
          issueId: id,
          nextCursor: hasMore ? nextCursor() : undefined,
          roots,
        };
      }
    }
    if (!pageInfo.hasNextPage) {
      return { issueId: id, roots };
    }
    // Continue by time, because Linear rejects the ID of a deleted comment. Use
    // the ID only when the whole page has the same time.
    after = nodes[0]?.createdAt === readUntil ? nodes.at(-1)?.id : undefined;
  }
  return {
    issueId: resolvedIssueId,
    nextCursor: nextCursor(),
    roots,
  };
}
