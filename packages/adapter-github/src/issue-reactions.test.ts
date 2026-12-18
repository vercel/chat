import { afterEach, expect, it, vi } from "vitest";
import { createGitHubAdapter } from "./index";

const threadId = "github:acme/app:issue:42";
const reactions = "https://github.test/repos/acme/app/issues/42/reactions";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  true,
  false,
])("follows issue reaction pages and stops at the bot's match (found: %s)", async (found) => {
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
  await adapter.removeReaction(threadId, threadId, "eyes");
  expect(requests).toEqual([
    "GET /repos/acme/app/issues/42/reactions",
    "GET /repos/acme/app/issues/42/reactions?page=2",
    found
      ? "DELETE /repos/acme/app/issues/42/reactions/32"
      : "GET /repos/acme/app/issues/42/reactions?page=3",
  ]);
});
