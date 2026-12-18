import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createLinearAdapter } from "@chat-adapter/linear";
import { createMemoryState } from "@chat-adapter/state-memory";
import {
  getLinearStore,
  linearPlugin,
  seedFromConfig,
} from "@emulators/linear";
import { createServer, serve } from "@emulators/linear-core";
import { AgentActivityType, LinearClient } from "@linear/sdk";
import { Chat, ConsoleLogger, type Message, type StreamChunk } from "chat";
import { expect, it, onTestFinished } from "vitest";
import { createWaitUntilTracker } from "../../test-scenarios";

const userName = "ChatBot";
const clientId = "chat-client";
const clientSecret = "local-client-secret";
const accessToken = "lin_agent";
const webhookSecret = "local-webhook-secret";

async function startLinear() {
  const { app, store } = createServer(linearPlugin);
  const tracker = createWaitUntilTracker();
  const server = serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === "/webhook"
        ? chat.webhooks.linear(request, {
            waitUntil: tracker.waitUntil,
            propagateHandlerErrors: true,
          })
        : app.fetch(request),
  });
  onTestFinished(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected the Linear emulator to listen on a TCP port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const apiUrl = `${baseUrl}/graphql`;
  const issueId = randomUUID();
  linearPlugin.seed?.(store, baseUrl);
  seedFromConfig(store, baseUrl, {
    issues: [{ id: issueId, team: "ENG", title: "Repair CSV export" }],
    oauth_apps: [
      {
        client_id: clientId,
        client_secret: clientSecret,
        name: userName,
        redirect_uris: [],
        actor: "app",
        assignable: true,
        mentionable: true,
      },
    ],
    tokens: [{ token: accessToken, type: "oauth_access", app: clientId }],
    webhooks: [
      {
        url: `${baseUrl}/webhook`,
        resource_types: ["AgentSessionEvent"],
        secret: webhookSecret,
      },
    ],
  });
  const db = getLinearStore(store);
  const organizationId = db.organizations.all()[0].linear_id;
  const agent = new LinearClient({ apiUrl, accessToken });
  const botUserId = (await agent.viewer).id;
  const human = new LinearClient({ apiUrl, apiKey: "lin_test_admin" });
  const logger = new ConsoleLogger("error");
  const adapter = createLinearAdapter({
    apiUrl,
    clientId,
    clientSecret,
    userName,
    webhookSecret,
    logger,
    mode: "agent-sessions",
  });
  const chat = new Chat({
    userName,
    adapters: { linear: adapter },
    state: createMemoryState(),
    logger,
  });
  await chat.initialize();
  onTestFinished(() => chat.shutdown());
  // Emulate 0.15 lacks viewer.organization. Start with an installed app
  // rather than replacing the adapter's identity query or webhook verifier.
  await adapter.setInstallation(organizationId, {
    accessToken,
    botUserId,
    organizationId,
    expiresAt: null,
  });

  async function delegate() {
    await human.updateIssue(issueId, { delegateId: botUserId });
    await tracker.waitForAll();
    return db.agentSessions.all()[0].linear_id;
  }
  return {
    adapter,
    botUserId,
    chat,
    db,
    delegate,
    human,
    issueId,
    organizationId,
    tracker,
  };
}

it("keeps a delegated issue and a human follow-up in one subscribed session without a source comment", async () => {
  const {
    adapter,
    botUserId,
    chat,
    db,
    delegate,
    human,
    issueId,
    organizationId,
    tracker,
  } = await startLinear();
  const humanId = (await human.viewer).id;
  const mentions: Message[] = [];
  const followUps: Message[] = [];
  const replies: string[] = [];
  chat.onNewMention(async (thread, message) => {
    mentions.push(message);
    await thread.subscribe();
    replies.push((await thread.post("Fixed the exporter")).id);
  });
  chat.onSubscribedMessage(async (thread, message) => {
    followUps.push(message);
    replies.push((await thread.post(`Checking: ${message.text}`)).id);
  });

  const agentSessionId = await delegate();
  const threadId = `linear:${issueId}:s:${agentSessionId}`;
  const prompt = await human.createAgentActivity({
    agentSessionId,
    content: { type: AgentActivityType.Prompt, body: "What about UTF-8?" },
  });
  await tracker.waitForAll();
  expect(db.webhookDeliveries.all()).toMatchObject([
    { action: "created", status: 200 },
    { action: "prompted", status: 200 },
  ]);
  expect(mentions).toMatchObject([
    {
      threadId,
      id: `agent-session-${agentSessionId}`,
      text: expect.stringContaining("Repair CSV export"),
      author: { userId: humanId, isMe: false },
      raw: { kind: "agent_session_comment", agentSessionId, organizationId },
    },
  ]);
  expect(followUps).toMatchObject([
    {
      threadId,
      id: prompt.agentActivityId,
      text: "What about UTF-8?",
      author: { userId: humanId, isMe: false },
    },
  ]);
  const activities = db.agentActivities.all();
  expect(activities).toMatchObject([
    {
      session_id: agentSessionId,
      user_id: botUserId,
      content: { type: "response", body: "Fixed the exporter" },
    },
    {
      session_id: agentSessionId,
      user_id: humanId,
      content: { type: "prompt", body: "What about UTF-8?" },
    },
    {
      session_id: agentSessionId,
      user_id: botUserId,
      content: { type: "response", body: "Checking: What about UTF-8?" },
    },
  ]);
  expect(replies).toEqual([activities[0].linear_id, activities[2].linear_id]);
  const history = await adapter.withInstallation(organizationId, () =>
    adapter.fetchMessages(threadId)
  );
  expect(history.messages).toMatchObject([
    {
      threadId,
      id: replies[0],
      author: { isMe: true, isBot: true },
      text: "Fixed the exporter",
    },
    {
      threadId,
      id: prompt.agentActivityId,
      author: { isMe: false, isBot: false },
      text: "What about UTF-8?",
    },
    {
      threadId,
      id: replies[1],
      author: { isMe: true, isBot: true },
      text: "Checking: What about UTF-8?",
    },
  ]);
});

it("uses the mentioning comment as the first message and streams progress and a final reply into its session", async () => {
  const { botUserId, chat, db, human, issueId, tracker } = await startLinear();
  const body = "@ChatBot check the export";
  const received: Message[] = [];
  const sent: string[] = [];
  async function* progress(): AsyncGenerator<StreamChunk> {
    yield { type: "plan_update", title: "Check export" };
    yield { type: "markdown_text", text: "Found the CSV fixture.\n\n" };
    yield {
      type: "task_update",
      id: "run",
      title: "Run tests",
      status: "in_progress",
    };
    yield {
      type: "task_update",
      id: "run",
      title: "Run tests",
      status: "complete",
      output: "Passed",
    };
    yield { type: "markdown_text", text: "Export " };
    yield { type: "markdown_text", text: "works" };
  }
  chat.onNewMention(async (thread, message) => {
    received.push(message);
    await thread.startTyping("Reading the issue");
    sent.push((await thread.post(progress())).id);
  });
  const comment = await human.createComment({ issueId, body });
  await tracker.waitForAll();
  const [session] = db.agentSessions.all();
  expect(session).toMatchObject({
    comment_id: comment.commentId,
    status: "complete",
    plan: { entries: [{ content: "Check export", status: "completed" }] },
  });
  expect(received).toMatchObject([
    {
      threadId: `linear:${issueId}:s:${session.linear_id}`,
      id: comment.commentId,
      text: body,
      raw: {
        agentSessionPromptContext: expect.stringContaining("Repair CSV export"),
      },
    },
  ]);
  const activities = db.agentActivities.findBy("session_id", session.linear_id);
  expect(activities).toMatchObject([
    {
      content: { type: "thought", body: "Reading the issue" },
      ephemeral: true,
    },
    {
      content: { type: "thought", body: "Found the CSV fixture." },
      ephemeral: false,
    },
    { content: { type: "action", action: "Run tests" }, ephemeral: true },
    {
      content: { type: "action", action: "Run tests", result: "Passed" },
      ephemeral: false,
    },
    {
      content: { type: "response", body: "Export works" },
      ephemeral: false,
      user_id: botUserId,
    },
  ]);
  expect(sent).toEqual([activities[4].linear_id]);
});

it("deduplicates a signed retry and rejects the same signature on a changed body", async () => {
  const { chat, db, delegate, tracker } = await startLinear();
  const received: string[] = [];
  chat.onNewMention(async (_, message) => {
    received.push(message.id);
  });
  const sessionId = await delegate();
  expect(received).toEqual([`agent-session-${sessionId}`]);
  const [delivery] = db.webhookDeliveries.all();
  expect(delivery.status).toBe(200);
  const replay = (body: string) =>
    fetch(delivery.url, {
      method: "POST",
      headers: delivery.headers,
      body,
    });
  const body = JSON.stringify(delivery.payload);
  const retry = await replay(body);
  expect(retry.status).toBe(200);
  await tracker.waitForAll();
  expect(received).toEqual([`agent-session-${sessionId}`]);
  const tampered = body.replaceAll(sessionId, randomUUID());
  expect(tampered).not.toBe(body);
  const response = await replay(tampered);
  await tracker.waitForAll();
  expect(response.status).toBe(400);
  expect(await response.text()).toBe("Invalid webhook");
  expect(received).toEqual([`agent-session-${sessionId}`]);
});

it("pages through a failed task and its final response only on the owning issue", async () => {
  const { adapter, chat, db, delegate, issueId, organizationId } =
    await startLinear();
  async function* progress(): AsyncGenerator<StreamChunk> {
    yield {
      type: "task_update",
      id: "run",
      title: "Run tests",
      status: "error",
      output: "Timed out",
    };
    yield { type: "markdown_text", text: "Try again later" };
  }
  chat.onNewMention(async (thread) => {
    await thread.post(progress());
  });
  const id = await delegate();
  const threadId = `linear:${issueId}:s:${id}`;
  const activities = db.agentActivities.findBy("session_id", id);
  expect(activities).toMatchObject([
    { content: { type: "error", body: "Run tests\nTimed out" } },
    { content: { type: "response", body: "Try again later" } },
  ]);
  await adapter.withInstallation(organizationId, async () => {
    const first = await adapter.fetchMessages(threadId, { limit: 1 });
    expect(first.messages).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();
    const second = await adapter.fetchMessages(threadId, {
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.messages).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();
    const messages = [...first.messages, ...second.messages];
    expect(messages).toContainEqual(
      expect.objectContaining({
        id: activities[0].linear_id,
        threadId,
        text: "Run tests\nTimed out",
      })
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        id: activities[1].linear_id,
        threadId,
        text: "Try again later",
      })
    );
    await expect(
      adapter.fetchMessages(`linear:${randomUUID()}:s:${id}`)
    ).rejects.toThrow("Agent session does not belong to this issue");
  });
});
