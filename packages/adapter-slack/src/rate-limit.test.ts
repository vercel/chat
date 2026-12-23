import { once } from "node:events";
import { createServer } from "node:http";
import { AdapterRateLimitError } from "@chat-adapter/shared";
import { mockLogger } from "@chat-adapter/tests";
import { WebClientEvent } from "@slack/web-api";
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

  it("fails fast on status 429s without retrying, suppresses follow-ups during cooldown, and never stalls chat.postMessage", async () => {
    const { adapter, methods } = await slackReplying(
      (method) => {
        if (
          method === "assistant.threads.setStatus" ||
          method === "agents.sessions.setStatus"
        ) {
          return limited("15");
        }
        return { status: 200, body: { ok: true, ts: "1.23", channel: "C123" } };
      },
      { retryConfig: undefined }
    );

    await expect(
      adapter.setAssistantStatus("C123", "1234.000", "Working...")
    ).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
      retryAfter: 15,
    });
    await expect(
      adapter.setAssistantStatus("C123", "1234.000", "Still working...")
    ).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
    });

    await expect(
      adapter.setSessionStatus("C123", "1234.000", "processing")
    ).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
      retryAfter: 15,
    });
    await expect(
      adapter.setSessionStatus("C123", "1234.000", "processing")
    ).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
    });

    const posted = await adapter.postMessage(THREAD, "hello");
    expect(posted.id).toBe("1.23");
    expect(methods()).toEqual([
      "assistant.threads.setStatus",
      "agents.sessions.setStatus",
      "chat.postMessage",
    ]);
  });

  it("does not discard terminal agents.sessions.setStatus active transitions during a processing cooldown", async () => {
    let statusCalls = 0;
    const { adapter, methods } = await slackReplying(
      (method) => {
        if (method === "agents.sessions.setStatus") {
          statusCalls += 1;
          if (statusCalls === 1) {
            return limited("15");
          }
          return { status: 200, body: { ok: true } };
        }
        return { status: 200, body: { ok: true } };
      },
      { retryConfig: undefined }
    );

    await expect(
      adapter.setSessionStatus("C123", "1234.000", "processing")
    ).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
      retryAfter: 15,
    });

    // Follow-up processing call is suppressed during cooldown.
    await expect(
      adapter.setSessionStatus("C999", "5678.000", "processing")
    ).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
    });

    // Terminal active transition bypasses local suppression and reaches Slack.
    await expect(
      adapter.setSessionStatus("C123", "1234.000", "active")
    ).resolves.toBeUndefined();
    expect(methods()).toEqual([
      "agents.sessions.setStatus",
      "agents.sessions.setStatus",
    ]);
  });

  it("preserves caller retryConfig for non-429 transient failures on shared read methods", async () => {
    let infoCalls = 0;
    const { adapter, methods } = await slackReplying(
      (method) => {
        if (method === "conversations.info") {
          infoCalls += 1;
          if (infoCalls === 1) {
            return {
              status: 503,
              body: { ok: false, error: "service_unavailable" },
            };
          }
          return {
            status: 200,
            body: { ok: true, channel: { id: "C123", name: "recovered" } },
          };
        }
        return { status: 200, body: { ok: true } };
      },
      { retryConfig: { retries: 1, minTimeout: 0, maxTimeout: 0 } }
    );

    const info = await adapter.fetchThread(THREAD);
    expect(info.channelName).toBe("recovered");
    expect(methods()).toEqual(["conversations.info", "conversations.info"]);
  });

  it("preserves caller retryConfig for non-429 transient failures on terminal agents.sessions.setStatus transitions", async () => {
    let statusCalls = 0;
    const { adapter, methods } = await slackReplying(
      (method) => {
        if (method === "agents.sessions.setStatus") {
          statusCalls += 1;
          if (statusCalls === 1) {
            return {
              status: 503,
              body: { ok: false, error: "service_unavailable" },
            };
          }
          return { status: 200, body: { ok: true } };
        }
        return { status: 200, body: { ok: true } };
      },
      { retryConfig: { retries: 1, minTimeout: 0, maxTimeout: 0 } }
    );

    await expect(
      adapter.setSessionStatus("C123", "1234.000", "active")
    ).resolves.toBeUndefined();
    expect(methods()).toEqual([
      "agents.sessions.setStatus",
      "agents.sessions.setStatus",
    ]);
  });

  it("shares per-method read cooldowns across adapter calls and webClient without blocking other tokens or chat.postMessage", async () => {
    const { adapter, methods } = await slackReplying((method) => {
      if (method === "conversations.info") {
        return limited("15");
      }
      return { status: 200, body: { ok: true, ts: "1.23", channel: "C123" } };
    });

    await expect(adapter.fetchThread(THREAD)).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
      retryAfter: 15,
    });

    // Second read on the same installation fails fast during cooldown without
    // hitting the server again, including through adapter.webClient.
    await expect(adapter.fetchThread(THREAD)).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
    });
    await expect(
      adapter.webClient.conversations.info({ channel: "C999" })
    ).rejects.toMatchObject({
      code: "slack_webapi_rate_limited_error",
    });

    // Unrelated per-channel writes and other installations are not blocked.
    const posted = await adapter.postMessage(THREAD, "hello");
    expect(posted.id).toBe("1.23");

    await adapter.withBotToken("xoxb-other-workspace", async () => {
      await expect(adapter.fetchThread(THREAD)).rejects.toMatchObject({
        adapter: "slack",
        code: "RATE_LIMITED",
        retryAfter: 15,
      });
    });

    expect(methods()).toEqual([
      "conversations.info",
      "chat.postMessage",
      "conversations.info",
    ]);
  });

  it("retries a short read 429 once while failing concurrent callers fast", async () => {
    let infoCalls = 0;
    const { adapter, methods } = await slackReplying(
      (method) => {
        if (method === "conversations.info") {
          infoCalls += 1;
          if (infoCalls === 1) {
            return limited("2");
          }
          return {
            status: 200,
            body: { ok: true, channel: { id: "C123", name: "general" } },
          };
        }
        return { status: 200, body: { ok: true } };
      },
      { retryConfig: undefined }
    );

    const internalClient = (
      adapter as unknown as {
        _client: { once: (event: string, listener: () => void) => void };
      }
    )._client;
    const rateLimited = new Promise<void>((resolve) => {
      internalClient.once(WebClientEvent.RATE_LIMITED, () => resolve());
    });

    const first = adapter.fetchThread(THREAD);
    await rateLimited;
    // Allow CoordinatedSlackWebClient's catch block to record the cooldown.
    await new Promise((resolve) => setImmediate(resolve));
    const second = adapter.fetchThread(THREAD).catch((error) => error);

    const [secondResult, firstResult] = await Promise.all([second, first]);
    expect(secondResult).toBeInstanceOf(AdapterRateLimitError);
    expect(firstResult.channelName).toBe("general");
    expect(methods()).toEqual(["conversations.info", "conversations.info"]);
  });

  it.each([
    ["rejectRateLimitedCalls: true", { rejectRateLimitedCalls: true }],
    ["retryConfig: { retries: 0 }", { retryConfig: { retries: 0 } }],
  ])("never waits on shared read cooldowns when %s", async (_label, webClientOptions) => {
    const { adapter, methods } = await slackReplying(
      () => limited("1"),
      webClientOptions
    );

    await expect(adapter.fetchThread(THREAD)).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
      retryAfter: 1,
    });
    await expect(adapter.fetchThread(THREAD)).rejects.toMatchObject({
      adapter: "slack",
      code: "RATE_LIMITED",
    });
    expect(methods()).toEqual(["conversations.info"]);
  });

  it("retries terminal agents.sessions.setStatus transitions once on bounded 429s", async () => {
    let statusCalls = 0;
    const { adapter, methods } = await slackReplying(
      (method) => {
        if (method === "agents.sessions.setStatus") {
          statusCalls += 1;
          if (statusCalls === 1) {
            return limited("1");
          }
          return { status: 200, body: { ok: true } };
        }
        return { status: 200, body: { ok: true } };
      },
      { retryConfig: undefined }
    );

    await expect(
      adapter.setSessionStatus("C123", "1234.000", "active")
    ).resolves.toBeUndefined();
    expect(methods()).toEqual([
      "agents.sessions.setStatus",
      "agents.sessions.setStatus",
    ]);
  });

  it("rechecks cooldowns when queued WebClient read and status requests dispatch under maxRequestConcurrency: 1", async () => {
    const { adapter, methods } = await slackReplying(
      (method) => {
        if (
          method === "users.info" ||
          method === "assistant.threads.setStatus"
        ) {
          return limited("30");
        }
        return { status: 200, body: { ok: true } };
      },
      { maxRequestConcurrency: 1, retryConfig: undefined }
    );

    const readResults = await Promise.allSettled([
      adapter.webClient.users.info({ user: "U1" }),
      adapter.webClient.users.info({ user: "U2" }),
      adapter.webClient.users.info({ user: "U3" }),
      adapter.webClient.users.info({ user: "U4" }),
    ]);
    expect(readResults.every((r) => r.status === "rejected")).toBe(true);
    for (const r of readResults) {
      if (r.status === "rejected") {
        expect(r.reason).toMatchObject({
          code: "slack_webapi_rate_limited_error",
        });
      }
    }

    const statusResults = await Promise.allSettled([
      adapter.setAssistantStatus("C123", "1234.000", "Step 1"),
      adapter.setAssistantStatus("C123", "1234.000", "Step 2"),
      adapter.setAssistantStatus("C123", "1234.000", "Step 3"),
      adapter.setAssistantStatus("C123", "1234.000", "Step 4"),
    ]);
    expect(statusResults.every((r) => r.status === "rejected")).toBe(true);
    for (const r of statusResults) {
      if (r.status === "rejected") {
        expect(r.reason).toMatchObject({
          adapter: "slack",
          code: "RATE_LIMITED",
        });
      }
    }

    expect(methods()).toEqual(["users.info", "assistant.threads.setStatus"]);
  });
});
