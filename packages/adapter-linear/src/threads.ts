import { ValidationError } from "@chat-adapter/shared";
import type { LinearClient } from "@linear/sdk";
import type { ListThreadsOptions } from "chat";

/** When listing started, then the time and ID of the last comment read. */
const CURSOR_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)_(\d{4}-\d{2}-\d{2}T[\d:.]+Z)_([\w-]+)$/;
const DEFAULT_LIMIT = 50;
const FEED_PAGE_SIZE = 50;
/**
 * Keeps one call short when an issue has very long discussions. It also caps
 * a call at 250 roots, the most Linear can load in one request.
 */
const MAX_FEED_PAGES = 5;

const FEED_QUERY = /* GraphQL */ `
  query LinearAdapterIssueThreads(
    $issueId: String!
    $first: Int!
    $after: String
    $comments: CommentFilter
    $replies: CommentFilter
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
          children(first: 1, filter: $replies, orderBy: createdAt) {
            nodes {
              id
            }
          }
          parent {
            id
            children(first: 1, filter: $replies, orderBy: createdAt) {
              nodes {
                id
              }
            }
          }
        }
        pageInfo {
          hasNextPage
        }
      }
    }
  }
`;

interface NewestReply {
  children: { nodes: { id: string }[] };
  id: string;
}

interface FeedResponse {
  issue: {
    comments: {
      nodes: (NewestReply & {
        createdAt: string;
        parent?: NewestReply | null;
      })[];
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
 * comments and replies together, newest first. A root is listed at its newest
 * reply, or at the root itself when it has none, so it appears only once.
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
  // Replies added after the first page don't move roots in later pages.
  let [, startedAt, readUntil, lastReadId] = cursor ?? [];
  // Resume by time, because Linear rejects the ID of a deleted comment.
  const comments = readUntil ? { createdAt: { lte: readUntil } } : undefined;
  const resumeFrom = { id: lastReadId, createdAt: readUntil };
  let resuming = Boolean(cursor);
  let after: string | undefined;
  let resolvedIssueId = issueId;

  // A page that only skips comments already read doesn't count, or the same
  // cursor would be returned again.
  for (
    let page = 0;
    page < MAX_FEED_PAGES || lastReadId === resumeFrom.id;
    page++
  ) {
    const { data } = await client.client.rawRequest<
      FeedResponse,
      Record<string, unknown>
    >(FEED_QUERY, {
      issueId,
      first: FEED_PAGE_SIZE,
      after,
      comments,
      replies: startedAt ? { createdAt: { lte: startedAt } } : undefined,
    });
    if (!data) {
      throw new Error("Linear returned no comments data for the issue");
    }
    const { id } = data.issue;
    const { nodes, pageInfo } = data.issue.comments;
    resolvedIssueId = id;
    startedAt ??= nodes[0]?.createdAt;

    for (const [index, comment] of nodes.entries()) {
      // Skip what was already read among comments with the same timestamp.
      if (resuming && comment.createdAt === resumeFrom.createdAt) {
        resuming = comment.id !== resumeFrom.id;
        continue;
      }
      resuming = false;
      const root = comment.parent ?? comment;
      const newestId = root.children.nodes[0]?.id ?? root.id;
      readUntil = comment.createdAt;
      lastReadId = comment.id;
      if (newestId !== comment.id) {
        continue;
      }
      roots.push({
        id: root.id,
        lastReplyAt: comment.parent ? new Date(comment.createdAt) : undefined,
      });
      if (roots.length === limit) {
        const hasMore = index < nodes.length - 1 || pageInfo.hasNextPage;
        return {
          issueId: id,
          nextCursor: hasMore
            ? `${startedAt}_${readUntil}_${lastReadId}`
            : undefined,
          roots,
        };
      }
    }
    if (!pageInfo.hasNextPage) {
      return { issueId: id, roots };
    }
    after = nodes.at(-1)?.id;
  }
  return {
    issueId: resolvedIssueId,
    nextCursor: `${startedAt}_${readUntil}_${lastReadId}`,
    roots,
  };
}
