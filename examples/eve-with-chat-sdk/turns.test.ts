import type { SlackAdapterConfig } from "@chat-adapter/slack";
import { aiPlugin, type CallRecord, seedFromConfig } from "@emulators/ai";
import { createServer } from "@emulators/core";
import { createGateway } from "ai";
import { createAgent, createChannelHandler } from "eve/experimental/agent";
import { expect, it, onTestFinished, vi } from "vitest";
import definition from "./agent/agent";

// Keep the example's DM handler and Slack adapter. Replace Connect credentials
// and capture Slack Web API requests at the transport boundary.
function slackConfig(posts: Record<string, string>[]): SlackAdapterConfig {
  return {
    apiUrl: "https://slack.test/api/",
    botToken: "xoxb-test",
    botUserId: "U_BOT",
    webhookVerifier: () => true,
    webClientOptions: {
      retryConfig: { retries: 0 },
      adapter(config) {
        const body = Object.fromEntries(new URLSearchParams(config.data));
        const path = new URL(config.url ?? "").pathname;
        if (path.startsWith("/api/chat.")) {
          posts.push({ ...body, path });
        }
        return Promise.resolve({
          config,
          request: { path },
          status: 200,
          statusText: "OK",
          headers: {},
          data:
            path === "/api/users.info"
              ? { ok: true, user: { id: body.user, name: body.user } }
              : { ok: true, ts: `1800000000.00000${posts.length}` },
        });
      },
    },
  };
}

async function setup() {
  // The channel creates its bot and in-memory deduplication state on import.
  vi.resetModules();
  const posts: Record<string, string>[] = [];
  vi.doMock("@vercel/connect/chat", () => ({
    connectSlackAdapter: () => slackConfig(posts),
  }));
  onTestFinished(() => {
    vi.doUnmock("@vercel/connect/chat");
    vi.resetModules();
  });
  const { default: slack, bot } = await import("./agent/channels/slack");
  onTestFinished(() => bot.shutdown());

  const baseUrl = "http://127.0.0.1";
  const { app, store } = createServer(aiPlugin, { baseUrl });
  seedFromConfig(store, baseUrl, {
    strict: true,
    rules: [
      {
        id: "issue",
        match: { textContains: "ENG-123" },
        reply: [{ type: "text", text: "Invite fix" }],
      },
      {
        id: "owner",
        match: { textContains: "Who owns it?" },
        reply: [{ type: "text", text: "Sam" }],
      },
    ],
  });
  const gateway = createGateway({
    baseURL: `${baseUrl}/v4/ai`,
    apiKey: "test",
    fetch: (url, init) => app.fetch(new Request(url, init)),
  });
  const agent = createAgent(definition, {
    channels: { slack },
    resolveModel: (id) => gateway(id),
  });
  onTestFinished(() => agent.close());
  const handle = createChannelHandler(agent, "slack", { strictPath: true });

  async function dm(
    text: string,
    ts: string,
    {
      threadTs,
      channel = "D123",
      user = "U123",
    }: { threadTs?: string; channel?: string; user?: string } = {}
  ) {
    const pending: Promise<unknown>[] = [];
    const response = await handle(
      new Request("http://localhost/eve/v1/slack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "event_callback",
          team_id: "T123",
          event_id: `Ev${ts}`,
          event: {
            type: "message",
            channel_type: "im",
            channel,
            user,
            text,
            ts,
            thread_ts: threadTs,
          },
        }),
      }),
      { waitUntil: (work) => pending.push(work) }
    );
    if (response.status !== 200) {
      throw new Error(`Slack webhook returned ${response.status}`);
    }
    // A webhook can acknowledge before the turn schedules its reply.
    while (pending.length) {
      await Promise.all(pending.splice(0));
    }
  }

  async function calls(): Promise<CallRecord[]> {
    const response = await app.request("/_ai/calls");
    return response.json() as Promise<CallRecord[]>;
  }
  return { dm, calls, posts };
}

function conversation(call: CallRecord) {
  return call.messages.filter(
    ({ role }) => role === "user" || role === "assistant"
  );
}

const root = "1700000000.000001";
const next = "1700000000.000002";
const issuePost = {
  path: "/api/chat.postMessage",
  channel: "D123",
  thread_ts: root,
  markdown_text: "Invite fix",
};

it("posts one final reply in the originating Slack DM thread", async () => {
  const { dm, calls, posts } = await setup();
  await dm("Check ENG-123", root);
  expect(await calls()).toMatchObject([
    { model: definition.model, status: 200 },
  ]);
  expect(posts).toMatchObject([issuePost]);
});

it("sends the previous exchange to the model for a follow-up in the same thread", async () => {
  const { dm, calls, posts } = await setup();
  await dm("Check ENG-123", root);
  await dm("Who owns it?", next, { threadTs: root });
  const requests = await calls();
  expect(requests).toHaveLength(2);
  expect(conversation(requests[1])).toMatchObject([
    { role: "user", parts: [{ text: "Check ENG-123" }] },
    { role: "assistant", parts: [{ text: "Invite fix" }] },
    { role: "user", parts: [{ text: "Who owns it?" }] },
  ]);
  expect(posts).toMatchObject([
    issuePost,
    {
      path: "/api/chat.postMessage",
      channel: "D123",
      thread_ts: root,
      markdown_text: "Sam",
    },
  ]);
});

it.each([
  { channel: "D123", user: "U123", target: "a new thread in the same DM" },
  {
    channel: "D456",
    user: "U123",
    threadTs: root,
    target: "another DM channel with the same user and root timestamp",
  },
  {
    channel: "D456",
    user: "U456",
    threadTs: root,
    target: "another user's DM",
  },
])("keeps prior messages out of $target", async ({
  channel,
  user,
  threadTs,
}) => {
  const { dm, calls, posts } = await setup();
  await dm("Check ENG-123", root);
  await dm("Who owns it?", next, { channel, user, threadTs });
  const requests = await calls();
  expect(requests).toHaveLength(2);
  const exchange = JSON.stringify([requests[1], posts[1]]);
  expect(exchange).not.toContain("ENG-123");
  expect(exchange).not.toContain("Invite fix");
  expect(conversation(requests[1])).toMatchObject([
    { role: "user", parts: [{ text: "Who owns it?" }] },
  ]);
  expect(posts).toMatchObject([
    issuePost,
    {
      path: "/api/chat.postMessage",
      channel,
      thread_ts: threadTs ?? next,
      markdown_text: "Sam",
    },
  ]);
});
