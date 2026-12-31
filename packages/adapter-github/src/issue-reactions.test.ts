import { afterEach, expect, it, vi } from "vitest";
import { createGitHubAdapter } from "./index";

const issue = "github:acme/app:issue:42";
const targets = [
  { threadId: issue, messageId: issue, path: "issues/42" },
  { threadId: issue, messageId: "100", path: "issues/comments/100" },
  {
    threadId: "github:acme/app:42:rc:200",
    messageId: "201",
    path: "pulls/comments/201",
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each(
  targets.flatMap((target) =>
    [true, false].map((found) => ({ ...target, found }))
  )
)("follows $path reaction pages and stops at the bot's match (found: $found)", async ({
  threadId,
  messageId,
  path,
  found,
}) => {
  const endpoint = `/repos/acme/app/${path}/reactions`;
  const reactions = `https://github.test${endpoint}`;
  // Exercise Octokit's real Link handling, including a page after the match.
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const page = Number(url.searchParams.get("page") ?? 1);
    requests.push(`${init.method} ${url.pathname}${url.search}`);
    if (init.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (page === 1) {
      return Response.json(
        Array.from({ length: 30 }, (_, i) => ({
          id: i + 1,
          content: "eyes",
          user: { id: i + 1 },
        })),
        { headers: { link: `<${reactions}?page=2>; rel="next"` } }
      );
    }
    if (page === 2) {
      return Response.json(
        [
          { id: 31, content: "heart", user: { id: 777 } },
          { id: 32, content: "eyes", user: { id: found ? 777 : 888 } },
        ],
        { headers: { link: `<${reactions}?page=3>; rel="next"` } }
      );
    }
    return Response.json([]);
  });
  const adapter = createGitHubAdapter({
    apiUrl: "https://github.test",
    token: "test-token",
    webhookSecret: "test-secret",
    botUserId: 777,
  });
  await adapter.removeReaction(threadId, messageId, "eyes");
  expect(requests).toEqual([
    `GET ${endpoint}`,
    `GET ${endpoint}?page=2`,
    found ? `DELETE ${endpoint}/32` : `GET ${endpoint}?page=3`,
  ]);
});
