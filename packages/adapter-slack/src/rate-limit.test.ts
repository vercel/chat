import { once } from "node:events";
import { createServer } from "node:http";
import { AdapterRateLimitError } from "@chat-adapter/shared";
import { mockLogger } from "@chat-adapter/tests";
import { expect, it, onTestFinished } from "vitest";
import { createSlackAdapter, type SlackAdapterConfig } from "./index";

const THREAD = "slack:C123:1234567890.000000";

interface Reply {
  body?: Record<string, unknown>;
  retryAfter?: string;
  status: number;
}

/**
 * The installed Slack WebClient against a loopback server, so each test sees
 * the error the client builds from a real HTTP response.
 */
async function slackReplying(
  reply: Reply,
  webClientOptions: SlackAdapterConfig["webClientOptions"]
) {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    request.resume();
    request.on("end", () => {
      response.writeHead(reply.status, {
        "Content-Type": "application/json",
        ...(reply.retryAfter === undefined
          ? {}
          : { "Retry-After": reply.retryAfter }),
      });
      response.end(
        JSON.stringify(reply.body ?? { ok: false, error: "ratelimited" })
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing loopback port");
  }
  const adapter = createSlackAdapter({
    apiUrl: `http://127.0.0.1:${address.port}/api/`,
    botToken: "xoxb-test-token",
    signingSecret: "test-signing-secret",
    logger: mockLogger,
    webClientOptions: { retryConfig: { retries: 0 }, ...webClientOptions },
  });
  return { adapter, paths };
}

it.each([
  ["30", 30, "Rate limited by slack, retry after 30s"],
  ["0", undefined, "Rate limited by slack"],
])("reports a rejected 429 with retry delay %j as a rate limit with retryAfter %j", async (retryAfter, expected, message) => {
  const { adapter, paths } = await slackReplying(
    { status: 429, retryAfter },
    { rejectRateLimitedCalls: true }
  );
  const failure = await adapter
    .postMessage(THREAD, "test")
    .catch((error) => error);
  expect(failure).toBeInstanceOf(AdapterRateLimitError);
  expect(failure).toMatchObject({
    adapter: "slack",
    code: "RATE_LIMITED",
    message,
  });
  expect(failure.retryAfter).toBe(expected);
  expect(paths).toEqual(["/api/chat.postMessage"]);
});

it.each([
  ["7", 7],
  ["0", undefined],
  [undefined, undefined],
])("reports a ratelimited API error with retry delay %j as %j", async (retryAfter, expected) => {
  const { adapter, paths } = await slackReplying(
    { status: 200, retryAfter },
    {}
  );
  const failure = await adapter
    .postMessage(THREAD, "test")
    .catch((error) => error);
  expect(failure).toBeInstanceOf(AdapterRateLimitError);
  expect(failure.retryAfter).toBe(expected);
  expect(paths).toEqual(["/api/chat.postMessage"]);
});

it("leaves other API errors as the client's own error", async () => {
  const { adapter } = await slackReplying(
    {
      status: 200,
      retryAfter: "7",
      body: { ok: false, error: "channel_not_found" },
    },
    { rejectRateLimitedCalls: true }
  );
  const failure = await adapter
    .postMessage(THREAD, "test")
    .catch((error) => error);
  expect(failure).not.toBeInstanceOf(AdapterRateLimitError);
  expect(failure).toMatchObject({
    code: "slack_webapi_platform_error",
    data: { error: "channel_not_found" },
  });
});
