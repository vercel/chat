import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createLinearAdapter,
  type LinearAdapterConfig,
} from "@chat-adapter/linear";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createServer, serve } from "@emulators/core";
import {
  getLinearStore,
  type LinearWebhookDelivery,
  linearPlugin,
  seedFromConfig,
} from "@emulators/linear";
import {
  AgentActivitySignal,
  AgentActivityType,
  LinearClient,
} from "@linear/sdk";
import {
  Chat,
  ConsoleLogger,
  type Message,
  type StreamChunk,
  type TaskUpdateChunk,
  type Thread,
} from "chat";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWaitUntilTracker } from "../../test-scenarios";

const userName = "ChatBot";
const clientId = "chat-client";
const clientSecret = "local-client-secret";
const accessToken = "lin_agent";
const webhookSecret = "local-webhook-secret";

function replay(
  delivery: LinearWebhookDelivery,
  body = JSON.stringify(delivery.payload)
) {
  return fetch(delivery.url, {
    method: "POST",
    headers: delivery.headers,
    body,
    signal: AbortSignal.timeout(5000),
  });
}

function turn(thread: Thread, message: Message) {
  return {
    signal: thread.signal,
    turnStartedAt: message.metadata.dateSent.getTime(),
  };
}

function useFakeTime() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

async function startLinear(
  options: Pick<LinearAdapterConfig, "autoAcknowledge" | "authOrigins"> = {}
) {
  const { app, store } = createServer(linearPlugin);
  const tracker = createWaitUntilTracker();
  const writes: unknown[] = [];
  const server = serve({
    port: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname === "/webhook") {
        return await worker.chat.webhooks.linear(request, {
          waitUntil: tracker.waitUntil,
          propagateHandlerErrors: true,
        });
      }
      // The emulator keeps only the latest plan. Capture every SDK write in order.
      const { query, variables } = await request.clone().json();
      if (
        query.includes("agentSessionUpdate(") ||
        query.includes("agentActivityCreate(")
      ) {
        writes.push(variables.input);
      }
      return await app.fetch(request);
    },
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
      {
        client_id: "other-client",
        client_secret: "local-other-secret",
        name: "OtherBot",
        redirect_uris: [],
        actor: "app",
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
  const state = createMemoryState();
  async function startWorker() {
    const adapter = createLinearAdapter({
      apiUrl,
      clientId,
      clientSecret,
      userName,
      webhookSecret,
      logger,
      mode: "agent-sessions",
      ...options,
    });
    const chat = new Chat({
      userName,
      adapters: { linear: adapter },
      state,
      logger,
    });
    await chat.initialize();
    onTestFinished(() => chat.shutdown());
    return { adapter, chat };
  }
  let worker = await startWorker();
  // Emulate 0.15 lacks viewer.organization. Start with an installed app
  // rather than replacing the adapter's identity query or webhook verifier.
  await worker.adapter.setInstallation(organizationId, {
    accessToken,
    botUserId,
    organizationId,
    expiresAt: null,
  });

  async function triggerDelegation() {
    await human.updateIssue(issueId, { delegateId: botUserId });
    return db.agentSessions.all()[0].linear_id;
  }
  async function delegate() {
    const id = await triggerDelegation();
    await tracker.waitForAll();
    return id;
  }
  return {
    ...worker,
    agent,
    botUserId,
    db,
    delegate,
    human,
    issueId,
    organizationId,
    async sendPrompt(id: string, body: string, signal?: AgentActivitySignal) {
      const prompt = await human.createAgentActivity({
        agentSessionId: id,
        content: { type: AgentActivityType.Prompt, body },
        signal,
      });
      await tracker.waitForAll();
      return prompt;
    },
    async switchWorker() {
      worker = await startWorker();
      return worker;
    },
    tracker,
    triggerDelegation,
    writes,
  };
}

it("acknowledges a held delegation at the original deadline despite a signed retry on another worker", async () => {
  const linear = await startLinear({ autoAcknowledge: true });
  const { botUserId, db } = linear;
  useFakeTime();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const receive = vi.fn(() => held);
  linear.chat.onNewMention(receive);

  try {
    const sessionId = await linear.triggerDelegation();
    const [delivery] = db.webhookDeliveries.all();
    expect(delivery).toMatchObject({ action: "created", status: 200 });
    expect(receive).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4000);
    const other = await linear.switchWorker();
    other.chat.onNewMention(receive);
    expect((await replay(delivery)).status).toBe(200);
    await vi.advanceTimersByTimeAsync(999);
    expect(db.agentActivities.all()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // Let the loopback request finish without advancing the simulated clock.
    await expect
      .poll(() => db.agentActivities.all(), { interval: 0 })
      .toMatchObject([
        {
          session_id: sessionId,
          user_id: botUserId,
          content: { type: "thought" },
          ephemeral: true,
        },
      ]);
  } finally {
    release();
    await vi.advanceTimersByTimeAsync(10_001);
    await linear.tracker.waitForAll();
  }
  expect(receive).toHaveBeenCalledOnce();
  expect(db.agentActivities.all()).toHaveLength(1);
});

it("acknowledges a mention even when a plan alone has made the session active", async () => {
  const { agent, chat, db, human, issueId, tracker } = await startLinear({
    autoAcknowledge: true,
  });
  useFakeTime();
  const receive = vi.fn();
  chat.onNewMention(receive);
  await human.createComment({ issueId, body: "@ChatBot check CSV" });
  expect(receive).toHaveBeenCalledOnce();
  const id = db.agentSessions.all()[0].linear_id;
  await agent.updateAgentSession(id, {
    plan: [{ content: "Check CSV", status: "pending" }],
  });
  expect((await agent.agentSession(id)).status).toBe("active");
  expect(db.agentActivities.all()).toEqual([]);
  await vi.advanceTimersByTimeAsync(5000);
  await tracker.waitForAll();
  expect(db.agentActivities.all()).toMatchObject([
    { session_id: id, content: { type: "thought" } },
  ]);
});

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
    sendPrompt,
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
  const prompt = await sendPrompt(agentSessionId, "What about UTF-8?");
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

it.each([
  { kind: "plain", answer: "Use UTF-8" },
  { kind: "select", answer: "utf-8" },
  { kind: "select", answer: "Try Latin-1 instead" },
] as const)("resumes a $kind question once on another worker with '$answer' and no replayed tasks", async ({
  kind,
  answer,
}) => {
  const linear = await startLinear();
  const { adapter, db, tracker, writes } = linear;
  const tasks: TaskUpdateChunk[] = [
    { type: "task_update", id: "a", title: "Read CSV", status: "complete" },
    { type: "task_update", id: "b", title: "Test CSV", status: "in_progress" },
  ];
  async function* progress(...updates: TaskUpdateChunk[]) {
    yield* structuredClone(updates);
  }
  const body = "Which encoding?";
  const options = [{ label: "UTF-8", value: "utf-8" }, { value: "ascii" }];
  const question =
    kind === "plain"
      ? { kind, body }
      : { kind, body, options: structuredClone(options) };
  let questionId: string | undefined;
  linear.chat.onNewMention(async (thread, message) => {
    await thread.subscribe();
    const context = turn(thread, message);
    await adapter.streamProgress(thread.id, progress(...tasks), context);
    questionId = await adapter.ask(thread.id, question, context);
  });
  const agentSessionId = await linear.delegate();
  expect(db.agentSessions.all()).toMatchObject([{ status: "awaitingInput" }]);
  expect(db.agentActivities.all().at(-1)).toMatchObject({
    linear_id: questionId,
    user_id: linear.botUserId,
    signal: kind === "plain" ? null : "select",
    signal_metadata: kind === "plain" ? null : { options },
  });

  const next = await linear.switchWorker();
  const resumed: Message[] = [];
  next.chat.onSubscribedMessage(async (thread, message) => {
    resumed.push(message);
    await next.adapter.streamProgress(
      thread.id,
      progress({ ...tasks[1], status: "complete", output: "Passed" }),
      { ...turn(thread, message), initialTasks: tasks }
    );
    await thread.post("CSV is valid");
  });
  const prompt = await linear.sendPrompt(agentSessionId, answer);
  const [, delivery] = db.webhookDeliveries.all();
  expect(delivery).toMatchObject({ action: "prompted", status: 200 });
  expect((await replay(delivery)).status).toBe(200);
  await tracker.waitForAll();
  expect(resumed).toMatchObject([
    {
      id: prompt.agentActivityId,
      threadId: `linear:${linear.issueId}:s:${agentSessionId}`,
      text: answer,
    },
  ]);
  const read = { content: "Read CSV", status: "completed" };
  const finished = [read, { content: "Test CSV", status: "completed" }];
  expect(writes).toMatchObject([
    { content: { type: "action", action: "Read CSV" } },
    { plan: [read] },
    { content: { type: "action", action: "Test CSV" } },
    { plan: [read, { content: "Test CSV", status: "inProgress" }] },
    { content: { type: "elicitation", body } },
    { content: { type: "prompt", body: answer } },
    { content: { type: "action", action: "Test CSV", result: "Passed" } },
    { plan: finished },
    { content: { type: "response", body: "CSV is valid" } },
  ]);
  expect(db.agentSessions.all()).toMatchObject([
    { status: "complete", plan: { entries: finished } },
  ]);
});

async function startAccountLink(autoAcknowledge = false) {
  const linear = await startLinear({
    autoAcknowledge,
    authOrigins: ["https://auth.example.com"],
  });
  const { adapter, chat } = linear;
  const humanId = (await linear.human.viewer).id;
  const body = "Link your account";
  const link = {
    url: "https://auth.example.com/link",
    providerName: "Example",
  };
  const received: string[] = [];
  const pending = { activityId: "", turnStartedAt: 0 };
  chat.onNewMention(async (thread, message) => {
    await thread.subscribe();
    const context = turn(thread, message);
    pending.turnStartedAt = context.turnStartedAt;
    pending.activityId = await adapter.ask(
      thread.id,
      { kind: "auth", body, ...link, userId: message.author.userId },
      context
    );
  });
  chat.onSubscribedMessage(async (thread, message) => {
    received.push(message.text);
    if (message.text === "Start over") {
      await thread.post("Starting over");
    }
  });

  const auth = {
    content: { type: "elicitation", body },
    signal: "auth",
    signal_metadata: { ...link, userId: humanId },
  };
  return { linear, auth, pending, received };
}

it("resumes account linking once on another worker after unrelated signed text", async () => {
  const { linear, auth, pending, received } = await startAccountLink();
  const agentSessionId = await linear.delegate();
  const threadId = `linear:${linear.issueId}:s:${agentSessionId}`;
  const prompt = await linear.sendPrompt(agentSessionId, "Done");
  expect(received).toEqual(["Done"]);
  expect(linear.db.webhookDeliveries.all()).toMatchObject([
    { action: "created", status: 200 },
    { action: "prompted", status: 200 },
  ]);
  const initial = [
    { ...auth, linear_id: pending.activityId },
    {
      content: { type: "prompt", body: "Done" },
      linear_id: prompt.agentActivityId,
    },
  ];
  expect(linear.db.agentActivities.all()).toMatchObject(initial);

  const { adapter, chat } = await linear.switchWorker();
  const finish = vi.fn(() => chat.thread(threadId).post("Account connected"));
  const resume = () =>
    adapter.withInstallation(linear.organizationId, () =>
      adapter.resumeSession(
        threadId,
        { ...pending, signal: new AbortController().signal },
        finish
      )
    );
  await resume();
  await expect(resume()).rejects.toMatchObject({ name: "AbortError" });
  expect(finish).toHaveBeenCalledOnce();
  const agent = { session_id: agentSessionId, user_id: linear.botUserId };
  expect(linear.db.agentActivities.all()).toMatchObject([
    ...initial,
    {
      ...agent,
      content: { type: "thought", body: "Thinking..." },
      ephemeral: true,
    },
    { ...agent, content: { type: "response", body: "Account connected" } },
  ]);
  expect(linear.db.agentSessions.all()).toMatchObject([{ status: "complete" }]);
});

it("leaves account linking to the app and keeps the original Stop cutoff on redelivery", async () => {
  const { linear, auth, received } = await startAccountLink(true);
  const { adapter, chat, db, sendPrompt, tracker } = linear;
  useFakeTime();
  chat.onAgentSessionStopped(async ({ threadId }) => {
    await chat.thread(threadId).post("Stopped");
  });

  const agentSessionId = await linear.triggerDelegation();
  const threadId = `linear:${linear.issueId}:s:${agentSessionId}`;
  await expect
    .poll(() => db.agentActivities.all(), { interval: 0 })
    .toMatchObject([auth]);
  await vi.advanceTimersByTimeAsync(10_001);
  await tracker.waitForAll();
  expect(db.agentSessions.all()).toMatchObject([{ status: "awaitingInput" }]);

  await sendPrompt(agentSessionId, "Done");
  expect(received).toEqual(["Done"]);
  await vi.advanceTimersByTimeAsync(1000);
  const stoppedAt = Date.now();
  await sendPrompt(agentSessionId, "Stop", AgentActivitySignal.Stop);
  const [, , stop] = db.webhookDeliveries.all();
  expect(stop).toMatchObject({ action: "prompted", status: 200 });
  await vi.advanceTimersByTimeAsync(1000);
  expect((await replay(stop)).status).toBe(200);
  await tracker.waitForAll();
  expect(
    await adapter.withInstallation(linear.organizationId, () =>
      adapter.getSessionStopTime(threadId)
    )
  ).toBe(stoppedAt);
  await sendPrompt(agentSessionId, "Start over");
  expect(received).toEqual(["Done", "Start over"]);
  expect(db.agentActivities.all()).toMatchObject([
    auth,
    { content: { type: "prompt", body: "Done" } },
    { content: { type: "prompt", body: "Stop" }, signal: "stop" },
    { content: { type: "response", body: "Stopped" } },
    { content: { type: "prompt", body: "Start over" } },
    { content: { type: "response", body: "Starting over" } },
  ]);
});

it("routes signed prompts only for this app when two agents share the issue", async () => {
  const linear = await startLinear();
  const { db, human, issueId, sendPrompt } = linear;
  const received: string[] = [];
  linear.chat.onNewMention((_, message) => {
    received.push(message.id);
  });
  const ours = await linear.delegate();
  await human.createComment({ issueId, body: "@OtherBot review CSV" });
  const [, other] = db.agentSessions.all();
  expect(other.agent_user_id).not.toBe(linear.botUserId);
  await sendPrompt(other.linear_id, "Check UTF-8");
  const reply = await sendPrompt(ours, "Check UTF-8");
  expect(db.webhookDeliveries.all()).toMatchObject([
    { action: "created", status: 200 },
    { action: "created", status: 200 },
    { action: "prompted", status: 200 },
    { action: "prompted", status: 200 },
  ]);
  expect(received).toEqual([`agent-session-${ours}`, reply.agentActivityId]);
});

it("uses the mentioning comment as the first message and streams progress and a final reply into its session", async () => {
  const { botUserId, chat, db, human, issueId, tracker, writes } =
    await startLinear();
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
  expect(writes).toMatchObject([
    { content: { type: "thought" } },
    { content: { type: "thought" } },
    { content: { type: "action" } },
    { plan: [{ content: "Run tests", status: "inProgress" }] },
    { content: { type: "action" } },
    { plan: [{ content: "Run tests", status: "completed" }] },
    { content: { type: "response" } },
  ]);
  expect(session).toMatchObject({
    comment_id: comment.commentId,
    status: "complete",
    plan: { entries: [{ content: "Run tests", status: "completed" }] },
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
  const { chat, db, triggerDelegation, tracker } = await startLinear();
  useFakeTime();
  const received: string[] = [];
  chat.onNewMention(async (_, message) => {
    received.push(message.id);
  });
  const sessionId = await triggerDelegation();
  expect(received).toEqual([`agent-session-${sessionId}`]);
  const [delivery] = db.webhookDeliveries.all();
  expect(delivery.status).toBe(200);
  const body = JSON.stringify(delivery.payload);
  const retry = await replay(delivery);
  expect(retry.status).toBe(200);
  await vi.advanceTimersByTimeAsync(10_001);
  await tracker.waitForAll();
  expect(received).toEqual([`agent-session-${sessionId}`]);
  expect(db.agentActivities.all()).toEqual([]);
  const tampered = body.replaceAll(sessionId, randomUUID());
  expect(tampered).not.toBe(body);
  const response = await replay(delivery, tampered);
  await tracker.waitForAll();
  expect(response.status).toBe(400);
  expect(await response.text()).toBe("Invalid webhook");
  expect(received).toEqual([`agent-session-${sessionId}`]);
});

it("pages through a failed task and its final response only on the owning issue", async () => {
  const { adapter, chat, db, delegate, issueId, organizationId, writes } =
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
  // An error clears the plan. Linear ignores replacements until the next activity.
  const failed = { content: "Failed: Run tests", status: "canceled" };
  expect(writes).toMatchObject([
    { content: { type: "error" } },
    { content: { type: "response" } },
    { plan: [failed] },
  ]);
  expect(db.agentSessions.all()).toMatchObject([
    { status: "complete", plan: { entries: [failed] } },
  ]);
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
