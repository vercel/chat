import { once } from "node:events";
import { createServer } from "node:http";
import { AdapterRateLimitError } from "@chat-adapter/shared";
import { mockLogger } from "@chat-adapter/tests";
import { Card } from "chat";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  createSlackAdapter,
  type SlackAdapter,
  type SlackAdapterConfig,
} from "./index";

const THREAD = "slack:C123:1234567890.000000";
const SCHEDULED = "Q1234ABCD";

interface Reply {
  body?: Record<string, unknown>;
  retryAfter?: string;
  status: number;
}

const limited = (retryAfter?: string): Reply => ({ status: 429, retryAfter });
const scheduled: Reply = {
  status: 200,
  body: { ok: true, scheduled_message_id: SCHEDULED },
};

/**
 * The installed Slack WebClient against a loopback server, so each test sees
 * the error the client builds from a real HTTP response.
 */
async function slackReplying(
  reply: Reply | ((method: string) => Reply),
  webClientOptions: SlackAdapterConfig["webClientOptions"] = {}
) {
  const requests: { method: string; body: Record<string, string> }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const method = (request.url ?? "").replace("/api/", "");
    requests.push({
      method,
      body: Object.fromEntries(
        new URLSearchParams(Buffer.concat(chunks).toString())
      ),
    });
    const { status, retryAfter, body } =
      typeof reply === "function" ? reply(method) : reply;
    response.writeHead(status, {
      "Content-Type": "application/json",
      ...(retryAfter === undefined ? {} : { "Retry-After": retryAfter }),
    });
    response.end(JSON.stringify(body ?? { ok: false, error: "ratelimited" }));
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
  const methods = () => requests.map((request) => request.method);
  return { adapter, methods, requests };
}

const postAt = () => new Date(Date.now() + 60_000);

const operations: [
  name: string,
  method: string,
  run: (adapter: SlackAdapter) => Promise<unknown>,
][] = [
  [
    "postMessage",
    "chat.postMessage",
    (adapter) => adapter.postMessage(THREAD, "test"),
  ],
  [
    "editMessage",
    "chat.update",
    (adapter) => adapter.editMessage(THREAD, "1234.000", "update"),
  ],
  [
    "deleteMessage",
    "chat.delete",
    (adapter) => adapter.deleteMessage(THREAD, "1234.000"),
  ],
  [
    "addReaction",
    "reactions.add",
    (adapter) => adapter.addReaction(THREAD, "1234.000", "thumbsup"),
  ],
  [
    "scheduleMessage",
    "chat.scheduleMessage",
    (adapter) => adapter.scheduleMessage(THREAD, "later", { postAt: postAt() }),
  ],
];

describe("Slack rate limits through the installed WebClient", () => {
  it.each([
    { failure: limited("0"), timeout: 0, repairTimeout: 2000 },
    { failure: { status: 503 }, timeout: 10_000, repairTimeout: 2000 },
    { failure: { status: 503 }, timeout: 1000, repairTimeout: 1000 },
  ])("limits an expired stream repair to one attempt ($failure.status, timeout $timeout)", async ({
    failure,
    timeout,
    repairTimeout,
  }) => {
    const timeouts: (number | undefined)[] = [];
    let starts = 0;
    let stops = 0;
    const { adapter, methods, requests } = await slackReplying(
      (method) => {
        if (method === "chat.startStream") {
          return { status: 200, body: { ok: true, ts: `100.${++starts}` } };
        }
        if (method === "chat.stopStream" && ++stops === 1) {
          return {
            status: 200,
            body: { ok: false, error: "message_not_in_streaming_state" },
          };
        }
        if (method === "chat.update") {
          return failure;
        }
        return { status: 200, body: { ok: true, ts: "100.2" } };
      },
      {
        timeout,
        retryConfig: { retries: 1, minTimeout: 0, maxTimeout: 0 },
        requestInterceptor: (config) => {
          timeouts.push(config.timeout);
          return config;
        },
      }
    );
    const confirmed = `${"x".repeat(255)}\n`;
    async function* reply() {
      yield confirmed;
      yield "pending\n";
    }
    const result = await adapter.stream("slack:D123:100.0", reply());
    expect(result?.messageIds).toEqual(["100.1", "100.2"]);
    expect(methods()).toEqual([
      "chat.startStream",
      "chat.stopStream",
      "chat.update",
      "chat.startStream",
      "chat.stopStream",
    ]);
    expect(requests[2].body).toMatchObject({
      ts: "100.1",
      markdown_text: confirmed,
    });
    expect(JSON.parse(requests[4].body.chunks)).toEqual([
      { type: "markdown_text", text: "pending\n" },
    ]);
    if (failure.status === 429) {
      // Exhausting a retry policy after waiting produces a plain Error.
      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Slack: expired stream segment repair failed",
        expect.objectContaining({
          error: expect.objectContaining({
            code: "slack_webapi_rate_limited_error",
          }),
        })
      );
    }
    expect(timeouts).toEqual([
      timeout,
      timeout,
      repairTimeout,
      timeout,
      timeout,
    ]);
  });

  it.each(
    operations
  )("reports a rejected 429 from %s as a rate limit with Slack's delay", async (_name, method, run) => {
    const { adapter, methods } = await slackReplying(limited("30"), {
      rejectRateLimitedCalls: true,
    });
    const failure = await run(adapter).catch((error) => error);
    expect(failure).toBeInstanceOf(AdapterRateLimitError);
    expect(failure).toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
      retryAfter: 30,
      message: "Rate limited by slack, retry after 30s",
    });
    expect(methods()).toEqual([method]);
  });

  it("reports no delay when a rejected 429 asks for zero seconds", async () => {
    const { adapter } = await slackReplying(limited("0"), {
      rejectRateLimitedCalls: true,
    });
    const failure = await adapter
      .postMessage(THREAD, "test")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(AdapterRateLimitError);
    expect(failure.retryAfter).toBeUndefined();
    expect(failure.message).toBe("Rate limited by slack");
  });

  it.each([
    ["7", 7],
    ["0", undefined],
    [undefined, undefined],
  ])("reports a ratelimited API error with retry delay %j as %j", async (retryAfter, expected) => {
    const { adapter, methods } = await slackReplying({
      status: 200,
      retryAfter,
    });
    const failure = await adapter
      .postMessage(THREAD, "test")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(AdapterRateLimitError);
    expect(failure.retryAfter).toBe(expected);
    expect(methods()).toEqual(["chat.postMessage"]);
  });

  it.each([
    ["text", "later"],
    ["card", Card({ title: "Later" })],
  ])("cancels a scheduled %s message, and reports a rejected 429 from the cancel as a rate limit", async (_kind, message) => {
    let cancelReply: Reply = { status: 200, body: { ok: true } };
    const { adapter, requests } = await slackReplying(
      (method) => (method === "chat.scheduleMessage" ? scheduled : cancelReply),
      { rejectRateLimitedCalls: true }
    );
    const result = await adapter.scheduleMessage(THREAD, message, {
      postAt: postAt(),
    });
    await result.cancel();
    cancelReply = limited("12");
    const failure = await result.cancel().catch((error) => error);
    expect(failure).toBeInstanceOf(AdapterRateLimitError);
    expect(failure.retryAfter).toBe(12);
    expect(requests.slice(1)).toEqual([
      {
        method: "chat.deleteScheduledMessage",
        body: {
          channel: "C123",
          scheduled_message_id: SCHEDULED,
          token: "xoxb-test-token",
        },
      },
      {
        method: "chat.deleteScheduledMessage",
        body: {
          channel: "C123",
          scheduled_message_id: SCHEDULED,
          token: "xoxb-test-token",
        },
      },
    ]);
  });

  // The WebClient gives these errors no code, so the adapter can't tell them
  // from other failures without matching message text.
  it("passes the client's own error through when a retry policy runs out", async () => {
    const { adapter, methods } = await slackReplying(limited("0"), {
      retryConfig: { retries: 1, minTimeout: 0, maxTimeout: 0 },
    });
    const failure = await adapter
      .postMessage(THREAD, "test")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AdapterRateLimitError);
    expect(failure.code).toBeUndefined();
    expect(failure.message).toContain("A rate limit was exceeded");
    expect(methods()).toEqual(["chat.postMessage", "chat.postMessage"]);
  });

  it.each([
    ["a missing", undefined, false],
    ["a missing", undefined, true],
    ["an unreadable", "soon", true],
  ])("passes the client's own error through for a 429 with %s Retry-After header (rejectRateLimitedCalls: %s)", async (_name, retryAfter, rejectRateLimitedCalls) => {
    const { adapter, methods } = await slackReplying(limited(retryAfter), {
      rejectRateLimitedCalls,
    });
    const failure = await adapter
      .editMessage(THREAD, "1234.000", "update")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AdapterRateLimitError);
    expect(failure.code).toBeUndefined();
    expect(failure.message).toContain(
      "Retry header did not contain a valid timeout"
    );
    expect(methods()).toEqual(["chat.update"]);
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
});
