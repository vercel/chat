import { createHmac } from "node:crypto";
import { createMockLogger, createMockState } from "@chat-adapter/tests";
import type { LinearClient } from "@linear/sdk";
import { Chat, type TaskUpdateChunk, type Thread } from "chat";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import created from "../fixtures/agent-session-created.json";
import stop from "../fixtures/agent-session-stop.json";
import response from "../fixtures/response-without-comment.json";
import {
  createLinearAdapter,
  type LinearAdapterConfig,
  type LinearSessionQuestion,
} from "./index";

const SECRET = "webhook-secret";
const OPERATION = /(?:query|mutation) (\w+)/;
const THREAD = "linear:issue-123:s:agent-session-1";
const START = Date.parse(created.createdAt);
const USER = "923ac08b-5411-4fd6-88cf-3abbdc908fb9";
const turn = () => ({
  signal: new AbortController().signal,
  turnStartedAt: START,
});
const question = { kind: "plain", body: "Which file?" } as const;
const thought = { type: "thought", body: "Thinking..." };
const elicitation = { type: "elicitation", body: "Which file?" };
type Activity = Parameters<LinearClient["createAgentActivity"]>[0];

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function* chunks<T>(...updates: T[]) {
  yield* updates;
}

function task(
  id: string,
  fields: Partial<TaskUpdateChunk> = {}
): TaskUpdateChunk {
  return {
    type: "task_update",
    id,
    title: id,
    status: "in_progress",
    ...fields,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Use real Chat dispatch, webhook verification, installations and SDK serialization.
// Only the remote GraphQL service and shared state are in memory.
async function setup(
  {
    auth,
    ...options
  }: {
    auth?: LinearAdapterConfig;
    authOrigins?: readonly string[];
    autoAcknowledge?: boolean;
    mode?: "comments" | "agent-sessions";
    webhookVerifier?: () => Promise<boolean>;
  } = {},
  concurrency: "queue" | "drop" | "concurrent" = "drop"
) {
  const state = createMockState();
  state.setMax = vi.fn(async (key: string, value: number) => {
    state.cache.set(key, Math.max(Number(state.cache.get(key) ?? 0), value));
  });
  const logger = createMockLogger();
  const tasks: Promise<unknown>[] = [];
  const activity = vi.fn(
    async (
      input: Activity
    ): Promise<
      | Response
      | {
          success: boolean;
          agentActivity: { id: string } | null;
        }
    > => ({
      success: true,
      agentActivity: { id: input.id ?? "activity" },
    })
  );
  const plan = vi.fn(async (_steps: unknown) => ({ success: true }));
  const session = {
    id: "agent-session-1",
    appUser: { id: "bot-user-id" },
    issue: { id: "issue-123" },
    status: "pending",
    externalLinks: [],
    createdAt: created.agentSession.createdAt,
  };
  const trace: string[] = [];
  const lookup = vi.fn(
    (): typeof response.data.agentActivity.content | null =>
      response.data.agentActivity.content
  );
  const destinations: string[] = [];
  const reads: string[] = [];
  const api = vi.fn(async (url: string, init: RequestInit) => {
    if (url === "https://api.linear.app/oauth/token") {
      return Response.json({
        access_token: "service-token",
        expires_in: 86400,
      });
    }
    const { query, variables: { input, id } = {} } = JSON.parse(
      String(init.body)
    );
    const name = OPERATION.exec(query)?.[1];
    const viewer = new Headers(init.headers).get("authorization");
    switch (name) {
      case "LinearAdapterViewerOrganization":
        return Response.json({
          data: {
            viewer: {
              id: "bot-user-id",
              displayName: "Bot",
              organization: { id: "org-123" },
            },
          },
        });
      case "agentSession":
        return Response.json({ data: { agentSession: session } });
      case "createAgentActivity": {
        destinations.push(`${viewer}: ${input.content.type}`);
        trace.push(`start ${input.content.type}`);
        const result = await activity(structuredClone(input));
        trace.push(`end ${input.content.type}`);
        return result instanceof Response
          ? result
          : Response.json({ data: { agentActivityCreate: result } });
      }
      case "updateAgentSession":
        return Response.json({
          data: { agentSessionUpdate: await plan(structuredClone(input.plan)) },
        });
      case "agentActivity": {
        reads.push(id);
        const found = lookup();
        return Response.json({
          data: {
            agentActivity: found && {
              ...response.data.agentActivity,
              id,
              content: found,
              agentSession: { id: session.id },
            },
          },
        });
      }
      default:
        throw new Error(`Unexpected Linear query: ${name}`);
    }
  });
  vi.stubGlobal("fetch", api);
  async function worker() {
    const linear = createLinearAdapter({
      webhookSecret: SECRET,
      mode: "agent-sessions",
      authOrigins: ["https://app.example.com"],
      logger,
      ...options,
      ...(auth ?? { clientId: "test-app", clientSecret: "test-secret" }),
    });
    const chat = new Chat({
      adapters: { linear },
      state,
      concurrency,
      userName: "bot",
      logger,
    });
    await chat.initialize();
    onTestFinished(() => chat.shutdown());
    return { chat, linear };
  }
  const first = await worker();
  const second = await worker();
  if (!auth) {
    for (const organizationId of ["org-123", "org-2"]) {
      await first.linear.setInstallation(organizationId, {
        accessToken: `token-${organizationId}`,
        organizationId,
        botUserId: "bot-user-id",
        expiresAt: null,
      });
    }
  }
  async function send(
    payload: object = created,
    target = first,
    {
      deduplicate,
      waitUntil = true,
    }: { deduplicate?: boolean; waitUntil?: boolean } = {}
  ) {
    const body = JSON.stringify({ ...payload, webhookTimestamp: Date.now() });
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      body,
      headers: {
        "linear-signature": createHmac("sha256", SECRET)
          .update(body)
          .digest("hex"),
      },
    });
    const result = await target.chat.webhooks.linear(request, {
      deduplicate,
      propagateHandlerErrors: true,
      waitUntil: waitUntil
        ? (promise) => {
            promise.catch(() => undefined);
            tasks.push(promise);
          }
        : undefined,
    });
    await vi.advanceTimersByTimeAsync(0);
    return result.status;
  }
  const content = () => activity.mock.calls.map(([input]) => input.content);
  const drain = async () => {
    await vi.advanceTimersByTimeAsync(12_000);
    await Promise.all(tasks);
  };
  return {
    ...first,
    second,
    send,
    drain,
    tasks,
    state,
    logger,
    activity,
    plan,
    session,
    trace,
    destinations,
    reads,
    content,
    api,
    lookup,
  };
}

const prompt = {
  ...stop,
  agentActivity: {
    ...stop.agentActivity,
    id: "prompt-1",
    signal: undefined,
    content: { type: "prompt", body: "Check the export" },
  },
};

it.each([
  ["agent-session-agent-session-1", created],
  [
    "mention-1",
    {
      ...created,
      agentSession: {
        ...created.agentSession,
        comment: { id: "mention-1", body: "Check the export" },
      },
    },
  ],
  ["prompt-1", prompt],
  [
    "reply-1",
    {
      ...prompt,
      agentActivity: { ...prompt.agentActivity, sourceCommentId: "reply-1" },
    },
  ],
] as const)("honors the pre-upgrade message claim for %s until it expires", async (id, payload) => {
  const { chat, second, state, send, drain, content } = await setup({
    autoAcknowledge: true,
  });
  const seen: string[] = [];
  if (id === "reply-1") {
    await state.subscribe(THREAD);
  }
  for (const bot of [chat, second.chat]) {
    bot.onNewMention((_, message) => {
      seen.push(`mention:${message.id}`);
    });
    bot.onSubscribedMessage((_, message) => {
      seen.push(`subscribed:${message.id}`);
    });
  }
  const legacyKey = `dedupe:linear:${id}`;
  await state.set(legacyKey, true);
  expect(await send(payload, second)).toBe(200);
  await vi.advanceTimersByTimeAsync(5000);
  expect(seen).toEqual([]);
  expect(content()).toEqual([]);
  expect(await state.get(legacyKey)).toBe(true);

  // Simulate expiry in the mock state. Only a new, scoped claim should exist now.
  await state.delete(legacyKey);
  await send(payload);
  await send(payload, second);
  await drain();
  expect(seen).toEqual([
    id === "reply-1" ? "subscribed:reply-1" : `mention:${id}`,
  ]);
  expect(content()).toEqual(payload.action === "created" ? [thought] : []);
  expect(await state.get(legacyKey)).toBeNull();
});

it("records the Stop cutoff even when a pre-upgrade worker already confirmed it", async () => {
  const { chat, linear, state, send, drain } = await setup();
  const stopped = vi.fn();
  chat.onAgentSessionStopped(stopped);
  await state.set("dedupe:linear:stop-1", true);
  expect(await send(stop)).toBe(200);
  await drain();
  expect(
    await linear.withInstallation("org-123", () =>
      linear.getSessionStopTime(THREAD)
    )
  ).toBe(START + 3000);
  expect(stopped).not.toHaveBeenCalled();
});

it("bypasses a pre-upgrade claim when deduplication is disabled", async () => {
  const { chat, state, send, drain } = await setup({
    webhookVerifier: async () => true,
  });
  const seen: string[] = [];
  chat.onNewMention((_, message) => {
    seen.push(message.id);
  });
  await state.set("dedupe:linear:prompt-1", true);
  await send(prompt);
  expect(seen).toEqual([]);
  await send(prompt, undefined, { deduplicate: false });
  await drain();
  expect(seen).toEqual(["prompt-1"]);
});

const otherBot = "Ignoring agent session event from another bot";
const inconsistent = "Ignoring inconsistent Linear agent session event";
const unusable = "Unable to build message for Linear agent session event";

it.each([
  ["another bot's webhook", otherBot, { ...created, appUserId: "other" }],
  [
    "another bot's session",
    otherBot,
    {
      ...created,
      agentSession: { ...created.agentSession, appUserId: "other" },
    },
  ],
  [
    "another organization",
    inconsistent,
    { ...created, organizationId: "org-2" },
  ],
  [
    "a mismatched issue",
    inconsistent,
    { ...created, agentSession: { ...created.agentSession, issueId: "other" } },
  ],
  [
    "a mismatched activity",
    inconsistent,
    {
      ...prompt,
      agentActivity: { ...prompt.agentActivity, agentSessionId: "other" },
    },
  ],
  [
    "a session without an issue",
    unusable,
    {
      ...created,
      agentSession: { ...created.agentSession, issueId: null, issue: null },
    },
  ],
  ["an invalid event time", unusable, { ...created, createdAt: "invalid" }],
])("ignores %s without needing state", async (_, warning, payload) => {
  const { chat, state, logger, send, drain, content } = await setup({
    auth: { accessToken: "test" },
    autoAcknowledge: true,
  });
  const receive = vi.fn();
  chat.onNewMention(receive);
  vi.mocked(state.get).mockRejectedValue(new Error("State unavailable"));
  expect(await send(payload)).toBe(200);
  await drain();
  expect(vi.mocked(logger.warn).mock.calls).toEqual([
    [warning, expect.objectContaining({ agentSessionId: "agent-session-1" })],
  ]);
  expect(receive).not.toHaveBeenCalled();
  expect(content()).toEqual([]);
});

it("lets Linear retry when the pre-upgrade claim lookup fails", async () => {
  const { chat, state, send, drain, content } = await setup({
    auth: { accessToken: "test" },
    autoAcknowledge: true,
  });
  const receive = vi.fn();
  chat.onNewMention(receive);
  vi.mocked(state.get).mockRejectedValueOnce(new Error("State unavailable"));
  expect(await send()).toBe(500);
  expect(receive).not.toHaveBeenCalled();
  expect(await send()).toBe(200);
  await drain();
  expect(receive).toHaveBeenCalledOnce();
  expect(content()).toEqual([thought]);
});

it("keeps the original fallback deadline even if verification and a second worker's retry take time", async () => {
  const verify = gate();
  const handler = gate();
  const { chat, send, second, content, drain } = await setup({
    autoAcknowledge: true,
    webhookVerifier: async () => {
      await verify.promise;
      return true;
    },
  });
  const receive = vi.fn(() => handler.promise);
  chat.onNewMention(receive);
  second.chat.onNewMention(receive);
  const first = send();
  await vi.advanceTimersByTimeAsync(2000);
  verify.release();
  expect(await first).toBe(200);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await send(created, second)).toBe(200);
  expect(receive).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(999);
  expect(content()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(content()).toEqual([thought]);
  handler.release();
  await drain();
  expect(content()).toEqual([thought]);
});

it.each([
  4950, 6000, 9000,
])("acknowledges a delayed creation received at +%i ms before its deadline", async (age) => {
  const { chat, send, content, drain } = await setup({ autoAcknowledge: true });
  vi.setSystemTime(START + age);
  const receive = vi.fn();
  chat.onNewMention(receive);
  expect(await send()).toBe(200);
  expect(receive).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(Math.max(1, 6000 - age));
  expect(content()).toEqual([thought]);
  await drain();
  expect(content()).toEqual([thought]);
});

it("a redelivery can take over the original timer while its worker is stalled", async () => {
  const { chat, linear, second, send, content, drain } = await setup({
    autoAcknowledge: true,
  });
  const receive = vi.fn();
  chat.onNewMention(receive);
  second.chat.onNewMention(receive);
  await send();
  const blocked = gate();
  const get = linear.getInstallation.bind(linear);
  vi.spyOn(linear, "getInstallation").mockImplementationOnce(async (org) => {
    await blocked.promise;
    return await get(org);
  });
  await vi.advanceTimersByTimeAsync(4000);
  expect(await send(created, second)).toBe(200);
  await vi.advanceTimersByTimeAsync(999);
  expect(content()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(content()).toEqual([thought]);
  blocked.release();
  await drain();
  expect(receive).toHaveBeenCalledOnce();
  expect(content()).toEqual([thought]);
});

it.each([
  "reply",
  "stop",
])("releases the host's timer task immediately on a local %s", async (kind) => {
  const { chat, send, tasks, content, drain } = await setup({
    autoAcknowledge: true,
  });
  const receive = vi.fn(async (thread: Thread) => {
    if (kind === "reply") {
      await thread.post("Ready");
    }
  });
  chat.onNewMention(receive);
  await send();
  if (kind === "stop") {
    await send(stop);
  }
  expect(receive).toHaveBeenCalledOnce();
  const finished = vi.fn();
  const settled = Promise.all(tasks).then(finished);
  await vi.advanceTimersByTimeAsync(10);
  expect(finished).toHaveBeenCalledOnce();
  await drain();
  await settled;
  expect(content()).toEqual(
    kind === "reply" ? [{ type: "response", body: "Ready" }] : []
  );
});

it.each([
  ["static", "Bearer static-token"],
  ["apiKey", "test-key"],
  ["credentials", "Bearer service-token"],
  ["connect", "Bearer webhook-token"],
] as const)("uses the %s client for delayed, in-turn and resumed writes", async (mode, expected) => {
  let token = "webhook-token";
  const credentials = {
    static: { accessToken: "static-token" },
    apiKey: { apiKey: "test-key" },
    credentials: {
      clientCredentials: { clientId: "app", clientSecret: "test" },
    },
    connect: { accessToken: () => token, webhookVerifier: () => true },
  };
  const { chat, linear, second, send, drain, content, destinations, plan } =
    await setup({ autoAcknowledge: true, auth: credentials[mode] });
  const held = gate();
  let activityId = "";
  chat.onNewMention(async (thread) => {
    await held.promise;
    const t = { ...turn(), signal: thread.signal };
    await linear.streamProgress(
      thread.id,
      chunks(task("A", { status: "pending" }), task("A")),
      t
    );
    activityId = await linear.ask(thread.id, question, t);
  });
  expect(await send()).toBe(200);
  token = "fallback-token";
  await vi.advanceTimersByTimeAsync(5000);
  expect(content()).toEqual([thought]);
  held.release();
  await drain();
  expect(activityId).toBeTruthy();
  token = "job-token";
  await second.linear.withInstallation("org-123", () =>
    second.linear.resumeSession(THREAD, { ...turn(), activityId }, async () => {
      await second.chat.thread(THREAD).post("Done");
    })
  );
  expect(content()).toStrictEqual([
    thought,
    { type: "action", action: "A", parameter: "" },
    elicitation,
    thought,
    { type: "response", body: "Done" },
  ]);
  expect(plan.mock.calls.map(([steps]) => steps)).toStrictEqual([
    [{ content: "A", status: "pending" }],
    [{ content: "A", status: "inProgress" }],
  ]);
  const job = mode === "connect" ? "Bearer job-token" : expected;
  expect(destinations).toEqual([
    `${mode === "connect" ? "Bearer fallback-token" : expected}: thought`,
    `${expected}: action`,
    `${expected}: elicitation`,
    `${job}: thought`,
    `${job}: response`,
  ]);
});

it("does not turn a malformed event time into permission to write after Stop", async () => {
  const { send, chat, content, drain } = await setup({ autoAcknowledge: true });
  const seen: string[] = [];
  chat.onNewMention(async (thread, message) => {
    seen.push(message.id);
    await thread.post("Reply");
  });
  await send(stop);
  vi.setSystemTime(START + 4000);
  await send({ ...created, createdAt: "not a date" });
  for (const [id, createdAt] of [
    ["invalid", "not a date"],
    ["missing", undefined],
    ["later", new Date(START + 4000).toISOString()],
  ]) {
    expect(
      await send({
        ...stop,
        agentActivity: {
          ...stop.agentActivity,
          id,
          createdAt,
          signal: undefined,
        },
      })
    ).toBe(200);
  }
  await drain();
  expect(seen).toEqual(["later"]);
  expect(content()).toEqual([{ type: "response", body: "Reply" }]);
});

it("ignores a foreign prompt even when its issue and session IDs match", async () => {
  const { chat, send, drain } = await setup();
  const messages: string[] = [];
  chat.onNewMention((_, message) => {
    messages.push(message.id);
  });
  await send({
    ...prompt,
    agentSession: { ...stop.agentSession, appUserId: "other" },
  });
  await send({
    ...prompt,
    agentActivity: { ...prompt.agentActivity, id: "ours" },
  });
  await drain();
  expect(messages).toEqual(["ours"]);
});

it("projects a full ordered plan by ID, deduplicates actions, and only posts new output", async () => {
  const { chat, send, drain, content, plan } = await setup({
    autoAcknowledge: true,
  });
  const a = task("A");
  const b = task("B");
  const renamed = task("B", { title: "B renamed" });
  chat.onNewMention(async (thread) => {
    await thread.post(
      chunks<TaskUpdateChunk | string>(
        a,
        b,
        task("A", { status: "complete" }),
        renamed,
        renamed,
        { ...renamed, output: "Ready" },
        { ...renamed, output: "Ready" },
        "**Done**"
      )
    );
  });
  await send();
  await drain();
  const running = { content: "A", status: "inProgress" };
  const done = { content: "A", status: "completed" };
  const next = { content: "B", status: "inProgress" };
  expect(plan.mock.calls.map(([steps]) => steps)).toStrictEqual([
    [running],
    [running, next],
    [done, next],
    [done, { content: "B renamed", status: "inProgress" }],
  ]);
  expect(content()).toStrictEqual([
    { type: "action", action: "A", parameter: "" },
    { type: "action", action: "B", parameter: "" },
    { type: "action", action: "A", parameter: "" },
    { type: "action", action: "B renamed", parameter: "" },
    { type: "action", action: "B renamed", result: "Ready", parameter: "" },
    { type: "response", body: "**Done**" },
  ]);
});

it.each([
  "thought",
  "elicitation",
])("serializes the question and timer when %s starts first", async (winner) => {
  const { chat, second, send, drain, activity, state, trace } = await setup({
    autoAcknowledge: true,
  });
  const hold = gate();
  activity.mockImplementationOnce(async (input) => {
    await hold.promise;
    return { success: true, agentActivity: { id: input.id ?? "first" } };
  });
  const receive = vi.fn();
  chat.onNewMention(receive);
  expect(await send()).toBe(200);
  expect(receive).toHaveBeenCalledOnce();
  if (winner === "thought") {
    await vi.advanceTimersByTimeAsync(5000);
  }
  const ask = second.linear.withInstallation(
    "org-123",
    async () => await second.linear.ask(THREAD, question, turn())
  );
  await vi.advanceTimersByTimeAsync(0);
  if (winner === "elicitation") {
    await vi.advanceTimersByTimeAsync(5000);
  }
  expect(trace).toEqual([`start ${winner}`]);
  // Both workers reached the same writer, distinct from Chat's dispatch lock.
  const attempts = vi.mocked(state.acquireLock).mock.calls.map(([key]) => key);
  expect(attempts.length).toBeGreaterThanOrEqual(3);
  expect(attempts[1]).not.toBe(attempts[0]);
  expect(attempts[2]).toBe(attempts[1]);
  hold.release();
  await drain();
  expect(await ask).toBe(activity.mock.calls.at(-1)?.[0].id);
  expect(trace).toEqual(
    winner === "thought"
      ? ["start thought", "end thought", "start elicitation", "end elicitation"]
      : ["start elicitation", "end elicitation"]
  );
});

it.each([
  "rejected",
  "threw",
])("retries only a %s plan, not the confirmed action", async (failure) => {
  const { linear, plan, content, logger } = await setup();
  if (failure === "rejected") {
    plan.mockResolvedValueOnce({ success: false });
  } else {
    plan.mockRejectedValueOnce(new Error("preview unavailable"));
  }
  await linear.withInstallation("org-123", () =>
    linear.stream(
      THREAD,
      chunks<TaskUpdateChunk | string>(task("A"), task("A"), task("A"), "Ready")
    )
  );
  const steps = [{ content: "A", status: "inProgress" }];
  expect(plan.mock.calls).toStrictEqual([[steps], [steps]]);
  expect(content()).toStrictEqual([
    { type: "action", action: "A", parameter: "" },
    { type: "response", body: "Ready" },
  ]);
  expect(logger.warn).toHaveBeenCalled();
});

it("seeds a restarted worker without replaying tasks or finalizing a paused stream", async () => {
  const { chat, linear, send, second, drain, plan, content } = await setup({
    autoAcknowledge: true,
  });
  const done = task("A", { status: "complete" });
  const b = task("B", { title: "B renamed" });
  chat.onNewMention(async (thread) => {
    await linear.streamProgress(thread.id, chunks(done, b), turn());
    await linear.ask(thread.id, question, turn());
  });
  await send();
  await drain();
  expect(content()).toStrictEqual([
    { type: "action", action: "A", parameter: "" },
    { type: "action", action: "B renamed", parameter: "" },
    elicitation,
  ]);
  plan.mockClear();
  await second.linear.withInstallation("org-123", () =>
    second.linear.streamProgress(
      THREAD,
      chunks({ ...b, status: "complete" as const }),
      {
        ...turn(),
        turnStartedAt: START + 1000,
        initialTasks: [done, b],
      }
    )
  );
  expect(plan.mock.calls).toStrictEqual([
    [
      [
        { content: "A", status: "completed" },
        { content: "B renamed", status: "completed" },
      ],
    ],
  ]);
  expect(content().slice(3)).toStrictEqual([
    { type: "action", action: "B renamed", parameter: "" },
  ]);
});

it("does not consume the model or send a response after progress is aborted mid-read", async () => {
  const { linear, content } = await setup();
  const controller = new AbortController();
  const waiting = gate();
  const iterator = {
    next: () => {
      waiting.release();
      return new Promise<IteratorResult<TaskUpdateChunk>>(() => {});
    },
    return: vi.fn(async () => ({ done: true as const, value: undefined })),
  };
  const run = linear.withInstallation("org-123", () =>
    linear.streamProgress(
      THREAD,
      { [Symbol.asyncIterator]: () => iterator },
      { ...turn(), signal: controller.signal }
    )
  );
  await waiting.promise;
  controller.abort();
  await expect(run).rejects.toMatchObject({ name: "AbortError" });
  expect(iterator.return).toHaveBeenCalledOnce();
  expect(content()).toEqual([]);
});

it("aborts a restored thread's blocked model read with the resume job signal", async () => {
  const { linear, chat, content } = await setup();
  const controller = new AbortController();
  const waiting = gate();
  const hold = gate();
  const closed = vi.fn();
  async function* model() {
    try {
      yield "Partial";
      waiting.release();
      await hold.promise;
      yield "Late";
    } finally {
      closed();
    }
  }
  const settled = vi.fn();
  const run = linear
    .withInstallation("org-123", async () => {
      const activityId = await linear.ask(THREAD, question, turn());
      return await linear.resumeSession(
        THREAD,
        { ...turn(), signal: controller.signal, activityId },
        () => chat.thread(THREAD).post(model())
      );
    })
    .then(settled, settled);
  await waiting.promise;
  controller.abort();
  await vi.advanceTimersByTimeAsync(0);
  const beforeRelease = settled.mock.calls.slice();
  hold.release();
  await run;
  await vi.advanceTimersByTimeAsync(0);
  expect(beforeRelease).toEqual([
    [expect.objectContaining({ name: "AbortError" })],
  ]);
  expect(closed).toHaveBeenCalledOnce();
  expect(content()).toStrictEqual([elicitation, thought]);
});

it("distinguishes a verified continuation from a late write by the turn that asked", async () => {
  const { chat, send, linear, second, activity, content, drain, reads } =
    await setup({ autoAcknowledge: true });
  const q: LinearSessionQuestion = {
    kind: "auth",
    body: "Link account",
    url: "https://app.example.com/connect?state=test-only",
    userId: USER,
    providerName: "Example",
  };
  let activityId = "";
  chat.onNewMention(async (thread) => {
    activityId = await linear.ask(thread.id, q, turn());
    await expect(thread.startTyping()).rejects.toMatchObject({
      name: "AbortError",
    });
  });
  await send();
  await drain();
  expect(reads).toEqual([]);
  expect(activityId).toBeTruthy();
  expect(activity.mock.calls[0][0]).toStrictEqual({
    id: activityId,
    agentSessionId: "agent-session-1",
    content: { type: "elicitation", body: "Link account" },
    signal: "auth",
    signalMetadata: { url: q.url, userId: USER, providerName: "Example" },
  });
  const resume = (id: string) =>
    second.linear.withInstallation("org-123", () =>
      second.linear.resumeSession(
        THREAD,
        { ...turn(), activityId: id },
        async () => {
          await second.chat.thread(THREAD).post("Linked");
        }
      )
    );
  await expect(resume("superseded")).rejects.toThrow();
  await resume(activityId);
  await expect(resume(activityId)).rejects.toThrow();
  expect(content()).toStrictEqual([
    { type: "elicitation", body: "Link account" },
    thought,
    { type: "response", body: "Linked" },
  ]);
});

it("Stop cancels the pending timer and the next write after an action, not the confirmation", async () => {
  const { chat, second, linear, send, drain, plan, content, activity } =
    await setup({ autoAcknowledge: true });
  const hold = gate();
  activity.mockImplementationOnce(async (input) => {
    await hold.promise;
    return { success: true, agentActivity: { id: input.id ?? "first" } };
  });
  let signal: AbortSignal | undefined;
  chat.onNewMention(async (thread) => {
    signal = thread.signal;
    await linear.streamProgress(thread.id, chunks(task("A"), task("B")), {
      ...turn(),
      signal: thread.signal,
    });
  });
  second.chat.onAgentSessionStopped(async ({ threadId }) => {
    await second.chat.thread(threadId).post("Stopped.");
  });
  await send();
  expect(content()).toEqual([{ type: "action", action: "A", parameter: "" }]);
  await send(stop, second);
  await vi.advanceTimersByTimeAsync(500);
  expect(signal?.aborted).toBe(true);
  hold.release();
  await drain();
  expect(plan).not.toHaveBeenCalled();
  expect(content()).toStrictEqual([
    { type: "action", action: "A", parameter: "" },
    { type: "response", body: "Stopped." },
  ]);
});

it("acknowledges a queued delegation before the message handler can start", async () => {
  const { chat, send, drain, content } = await setup(
    { autoAcknowledge: true },
    "queue"
  );
  const busy = gate();
  const seen: string[] = [];
  chat.onNewMention(async (_, msg) => {
    seen.push(msg.id);
    await busy.promise;
  });
  await send({
    ...stop,
    agentActivity: { ...stop.agentActivity, id: "prior", signal: undefined },
  });
  expect(await send()).toBe(200);
  await vi.advanceTimersByTimeAsync(5000);
  expect(seen).toEqual(["prior"]);
  expect(content()).toEqual([thought]);
  busy.release();
  await drain();
  expect(seen).toEqual(["prior", "agent-session-agent-session-1"]);
});

it.each([
  "default",
  "no waitUntil",
  "no setMax",
  "stale",
  "reinstalled",
  "awaitingInput",
])("does not send a speculative thought: %s", async (reason) => {
  const { chat, linear, state, send, drain, logger, session, content, tasks } =
    await setup(reason === "default" ? {} : { autoAcknowledge: true });
  if (reason === "no setMax") {
    state.setMax = undefined;
  }
  if (reason === "stale") {
    vi.setSystemTime(START + 86_400_000);
  }
  if (reason === "awaitingInput") {
    session.status = "awaitingInput";
  }
  const seen = vi.fn();
  chat.onNewMention(seen);
  expect(
    await send(created, undefined, { waitUntil: reason !== "no waitUntil" })
  ).toBe(200);
  if (reason === "reinstalled") {
    await linear.setInstallation("org-123", {
      organizationId: "org-123",
      botUserId: "new-bot",
      accessToken: "replaced",
      expiresAt: null,
    });
  }
  if (reason === "no waitUntil") {
    await send(created, undefined, { waitUntil: false });
    expect(tasks).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledOnce();
  }
  await drain();
  expect(seen).toHaveBeenCalledOnce();
  expect(content()).toEqual([]);
});

it.each([
  "thought",
  "action",
  "error",
  "response",
])("a confirmed %s suppresses delayed typing", async (type) => {
  const { chat, linear, send, drain, content } = await setup({
    autoAcknowledge: true,
  });
  chat.onNewMention(async (thread) => {
    if (type === "thought") {
      await thread.startTyping("Starting");
    } else if (type === "response") {
      await thread.post("Ready");
    } else {
      await linear.streamProgress(
        THREAD,
        chunks(task("A", { status: type === "error" ? "error" : "complete" })),
        turn()
      );
    }
  });
  await send();
  await drain();
  expect(content().map((c) => c.type)).toEqual([type]);
});

it.each([
  ["feature not accessible", "PERMISSION_DENIED"],
  ["forbidden", "PERMISSION_DENIED"],
  ["authentication error", "AUTH_FAILED"],
  ["invalid input", "VALIDATION_ERROR"],
  ["user error", "VALIDATION_ERROR"],
  ["graphql error", "VALIDATION_ERROR"],
  ["usage limit exceeded", "RATE_LIMITED"],
  ["ratelimited", "RATE_LIMITED"],
] as const)("rolls back a %s rejection without leaking the auth link", async (type, code) => {
  const { linear, activity, content, reads } = await setup();
  const url = "https://app.example.com/start?state=private";
  activity.mockResolvedValueOnce(
    Response.json(
      {
        ...(type === "user error" && { data: { agentActivityCreate: null } }),
        errors: [
          { message: url, extensions: { type }, path: ["agentActivityCreate"] },
        ],
      },
      { headers: { "retry-after": "23" } }
    )
  );
  await linear.withInstallation("org-123", async () => {
    const error = await linear
      .ask(THREAD, { kind: "auth", body: "Link", userId: USER, url }, turn())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      code,
      ...(code === "RATE_LIMITED" && { retryAfter: 23 }),
    });
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(
      "private"
    );
    await linear.ask(THREAD, question, turn());
  });
  expect(reads).toEqual([]);
  expect(content()).toEqual([
    { type: "elicitation", body: "Link" },
    elicitation,
  ]);
});

it.each([
  ["", undefined],
  ["0", 0],
] as const)("distinguishes a blank usage-limit retry header from zero (%j)", async (header, retryAfter) => {
  const { linear, activity } = await setup();
  activity.mockResolvedValueOnce(
    Response.json(
      {
        errors: [
          {
            message: "Limit reached",
            extensions: { type: "usage limit exceeded" },
          },
        ],
      },
      { headers: { "retry-after": header } }
    )
  );
  await expect(
    linear.withInstallation("org-123", () =>
      linear.ask(THREAD, question, turn())
    )
  ).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfter });
});

it.each([
  "partial data",
  "nested field",
  "mixed errors",
  "request timeout",
])("does not replay a mutation on inconclusive GraphQL results: %s", async (reason) => {
  const { linear, activity, content, lookup } = await setup();
  lookup.mockReturnValueOnce(null);
  const errors = [
    {
      message: "Rejected",
      extensions: { type: "forbidden" },
      path:
        reason === "nested field"
          ? ["agentActivityCreate", "agentActivity"]
          : ["agentActivityCreate"],
    },
  ];
  if (reason === "mixed errors") {
    errors.push({
      message: "Failed",
      extensions: { type: "internal error" },
      path: ["agentActivityCreate"],
    });
  }
  activity.mockResolvedValueOnce(
    reason === "request timeout"
      ? new Response("request timed out", { status: 408 })
      : Response.json({
          errors,
          ...(reason === "partial data" && {
            data: { agentActivityCreate: { success: true } },
          }),
        })
  );
  await linear.withInstallation("org-123", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(linear.ask(THREAD, question, turn())).rejects.toMatchObject({
        code: "LINEAR_ACTIVITY_UNCERTAIN",
      });
    }
  });
  expect(content()).toEqual([elicitation]);
});

it.each([
  "usage limit",
  "connection refused",
  "unknown",
] as const)("a failed fallback (%s) never prevents the handler's explicit reply", async (failure) => {
  const { chat, activity, send, content, tasks, lookup, reads } = await setup({
    autoAcknowledge: true,
  });
  const held = gate();
  if (failure === "usage limit") {
    activity.mockResolvedValueOnce(
      Response.json({
        errors: [
          {
            message: "Limit reached",
            extensions: { type: "usage limit exceeded" },
          },
        ],
      })
    );
  } else {
    const code = failure === "unknown" ? "ECONNRESET" : "ECONNREFUSED";
    activity.mockRejectedValueOnce(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("connection failed"), { code }),
      })
    );
  }
  if (failure === "unknown") {
    lookup.mockImplementationOnce(() => {
      throw new Error("Not found");
    });
  }
  const posted = vi.fn();
  chat.onNewMention(async (thread) => {
    await held.promise;
    posted((await thread.post("Answer")).id);
  });
  await send();
  await vi.advanceTimersByTimeAsync(5000);
  expect(content()).toStrictEqual([thought]);
  held.release();
  const results = await Promise.allSettled(tasks);
  expect(content()).toStrictEqual([
    thought,
    { type: "response", body: "Answer" },
  ]);
  expect(posted).toHaveBeenCalledOnce();
  expect(reads).toHaveLength(failure === "unknown" ? 2 : 1);
  const codes = {
    "connection refused": "NETWORK_ERROR",
    "usage limit": "RATE_LIMITED",
    unknown: "LINEAR_ACTIVITY_UNCERTAIN",
  };
  expect(results.filter((x) => x.status === "rejected")).toMatchObject([
    { reason: { code: codes[failure] } },
  ]);
});

it.each([
  true,
  false,
])("does not replay an uncertain question, but lets Stop and new user work proceed (Stop: %s)", async (stopped) => {
  const { linear, chat, second, send, drain, activity, content, lookup } =
    await setup();
  activity.mockRejectedValueOnce(new Error("timeout after submission"));
  lookup.mockReturnValueOnce(null).mockReturnValueOnce(null);
  await linear.withInstallation("org-123", async () => {
    await expect(linear.ask(THREAD, question, turn())).rejects.toMatchObject({
      code: "LINEAR_ACTIVITY_UNCERTAIN",
    });
    await expect(linear.ask(THREAD, question, turn())).rejects.toMatchObject({
      code: "LINEAR_ACTIVITY_UNCERTAIN",
    });
  });
  second.chat.onAgentSessionStopped(async ({ threadId }) => {
    await second.chat.thread(threadId).post("Stopped.");
  });
  chat.onNewMention(async (thread) => {
    await thread.post("Fresh answer");
  });
  if (stopped) {
    await send(stop, second);
  }
  await send({
    ...stop,
    agentActivity: {
      ...stop.agentActivity,
      id: "next",
      createdAt: new Date(START + 4000).toISOString(),
      signal: undefined,
    },
  });
  await drain();
  expect(content()).toEqual([
    elicitation,
    ...(stopped ? [{ type: "response", body: "Stopped." }] : []),
    { type: "response", body: "Fresh answer" },
  ]);
});

it.each([
  ["new prompt", false],
  ["new prompt", true],
  ["timer", true],
  ["overlapping prompt", false],
  ["overlapping prompt", true],
] as const)("blocks an older response retry after a reset (lookup: %s, delivered: %s)", async (reader, delivered) => {
  const timer = reader === "timer";
  const overlapping = reader === "overlapping prompt";
  const { chat, send, activity, lookup, drain, content, reads } = await setup(
    { autoAcknowledge: timer },
    "concurrent"
  );
  const started = gate();
  const failed = gate();
  const retry = gate();
  lookup.mockReturnValueOnce(
    delivered
      ? { ...response.data.agentActivity.content, body: "Original" }
      : null
  );
  chat.onNewMention(async (thread, message) => {
    if (message.id === "new") {
      if (overlapping) {
        await thread.startTyping("Starting");
        started.release();
      }
      await failed.promise;
      await thread.post("Fresh");
      return;
    }
    if (overlapping) {
      await started.promise;
    }
    activity.mockRejectedValueOnce(new Error("connection reset"));
    await expect(thread.post("Original")).rejects.toMatchObject({
      code: "LINEAR_ACTIVITY_UNCERTAIN",
    });
    failed.release();
    await retry.promise;
    await expect(thread.post("Original")).rejects.toMatchObject({
      name: "AbortError",
    });
  });
  await send();
  if (timer) {
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).toEqual([activity.mock.calls[0][0].id]);
  }
  await send({
    ...stop,
    agentActivity: { ...stop.agentActivity, id: "new", signal: undefined },
  });
  const beforeRetry = content();
  retry.release();
  await drain();
  expect(beforeRetry).toEqual([
    ...(overlapping ? [{ type: "thought", body: "Starting" }] : []),
    { type: "response", body: "Original" },
    { type: "response", body: "Fresh" },
  ]);
  expect(content()).toEqual(beforeRetry);
  expect(reads).toEqual(
    activity.mock.calls.slice(-2).map(([input]) => input.id)
  );
});

it("restores the unresolved question when a superseding writer loses its lease before sending", async () => {
  const { chat, linear, activity, lookup, send, state, drain, content } =
    await setup();
  activity.mockRejectedValueOnce(new Error("lost response"));
  lookup.mockReturnValue(null);
  await expect(
    linear.withInstallation("org-123", () =>
      linear.ask(THREAD, question, turn())
    )
  ).rejects.toMatchObject({ code: "LINEAR_ACTIVITY_UNCERTAIN" });
  const activityId = activity.mock.calls[0][0].id ?? "";
  vi.mocked(state.extendLock)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  chat.onNewMention(async (thread) => {
    await expect(thread.startTyping()).rejects.toThrow("Lost");
  });
  await send({
    ...stop,
    agentActivity: { ...stop.agentActivity, id: "new", signal: undefined },
  });
  await drain();
  await expect(
    linear.withInstallation("org-123", () =>
      linear.resumeSession(THREAD, { ...turn(), activityId }, async () => {})
    )
  ).rejects.toMatchObject({ code: "LINEAR_ACTIVITY_UNCERTAIN" });
  expect(content()).toEqual([elicitation]);
});

it("a rejected typing activity leaves the timer eligible", async () => {
  const { chat, activity, send, drain, content } = await setup({
    autoAcknowledge: true,
  });
  activity.mockResolvedValueOnce({ success: false, agentActivity: null });
  chat.onNewMention(async (thread) => {
    await expect(thread.startTyping("Working")).rejects.toMatchObject({
      code: "LINEAR_ACTIVITY_REJECTED",
    });
  });
  await send();
  await drain();
  expect(content()).toEqual([{ type: "thought", body: "Working" }, thought]);
});

it("scopes timers and Stop to the installation and compares event time on first late delivery", async () => {
  const { chat, send, second, drain, destinations } = await setup({
    autoAcknowledge: true,
  });
  const release = gate();
  const seen: string[] = [];
  chat.onNewMention(async (thread, message) => {
    seen.push(message.id);
    if (message.id === "newer") {
      await release.promise;
      await thread.post("Newer response");
    }
  });
  const other = {
    ...created,
    organizationId: "org-2",
    agentSession: { ...created.agentSession, organizationId: "org-2" },
  };
  await send();
  await send(other);
  await vi.advanceTimersByTimeAsync(4000);
  await send({
    ...stop,
    agentActivity: {
      ...stop.agentActivity,
      id: "newer",
      signal: undefined,
      createdAt: new Date(START + 4000).toISOString(),
    },
  });
  await vi.advanceTimersByTimeAsync(500);
  await send(stop, second);
  await vi.advanceTimersByTimeAsync(1000);
  await send(stop, second);
  release.release();
  await drain();
  expect(seen).toEqual([
    "agent-session-agent-session-1",
    "agent-session-agent-session-1",
    "newer",
  ]);
  expect(destinations).toEqual([
    "Bearer token-org-2: thought",
    "Bearer token-org-123: response",
  ]);
});

it("keeps Stop effective for a different worker after the app's marker write fails", async () => {
  const { chat, linear, second, state, send, drain, logger, content } =
    await setup();
  let id = "";
  chat.onNewMention(async (thread) => {
    id = await linear.ask(thread.id, question, turn());
  });
  const confirm = vi.fn(async ({ threadId }: { threadId: string }) => {
    await second.chat.thread(threadId).post("Stopped.");
  });
  second.chat.onAgentSessionStopped(confirm);
  await send();
  expect(id).toBeTruthy();
  const setMax = state.setMax;
  state.setMax = async (key, ...rest) => {
    if (key.startsWith("linear:session:")) {
      throw new Error("write unavailable");
    }
    await setMax?.(key, ...rest);
  };
  await send(stop, second);
  await send(stop, second);
  await drain();
  expect(confirm).toHaveBeenCalledOnce();
  expect(logger.error).toHaveBeenCalled();
  await linear.withInstallation("org-123", async () => {
    expect(await linear.getSessionStopTime(THREAD)).toBe(START + 3000);
    await expect(
      linear.resumeSession(
        THREAD,
        { ...turn(), activityId: id },
        async () => {}
      )
    ).rejects.toMatchObject({ name: "AbortError" });
    await linear.ask(THREAD, question, {
      ...turn(),
      turnStartedAt: START + 4000,
    });
  });
  expect(content()).toEqual([
    elicitation,
    { type: "response", body: "Stopped." },
    elicitation,
  ]);
});

it("never starts a mutation without a lease or after losing one", async () => {
  const { linear, state, content } = await setup();
  await linear.withInstallation("org-123", async () => {
    const lock = vi.spyOn(state, "acquireLock");
    const original = lock.getMockImplementation();
    lock.mockResolvedValue(null);
    const blocked = expect(
      linear.ask(THREAD, question, turn())
    ).rejects.toThrow("Timed out");
    await vi.advanceTimersByTimeAsync(12_000);
    await blocked;
    if (!original) {
      throw new Error("Expected a state implementation");
    }
    lock.mockImplementation(original);
    vi.mocked(state.extendLock).mockResolvedValueOnce(false);
    await expect(linear.ask(THREAD, question, turn())).rejects.toThrow("Lost");
    await linear.ask(THREAD, question, turn());
  });
  expect(content()).toEqual([elicitation]);
});

it.each([
  "network",
  "lost lease",
  "checkpoint",
  "missing ID",
])("reconciles a %s ambiguity without repeating the question or leaking its URL", async (failure) => {
  const {
    linear,
    second,
    state,
    activity,
    chat,
    send,
    tasks,
    lookup,
    content,
    reads,
  } = await setup({ autoAcknowledge: true });
  const auth = {
    kind: "auth",
    body: "Link account",
    userId: USER,
    url: "https://app.example.com?state=sensitive",
  } as const;
  activity.mockImplementationOnce(async (input) => {
    if (failure === "network") {
      throw new Error(auth.url);
    }
    if (failure === "lost lease") {
      vi.mocked(state.extendLock).mockResolvedValueOnce(false);
    }
    if (failure === "checkpoint") {
      vi.mocked(state.set).mockRejectedValueOnce(new Error("offline"));
    }
    return {
      success: true,
      agentActivity:
        failure === "missing ID" ? null : { id: input.id ?? "unexpected" },
    };
  });
  let id = "";
  chat.onNewMention(async (thread) => {
    const result = await linear
      .ask(thread.id, auth, turn())
      .catch((error: unknown) => error);
    expect(result).toMatchObject({
      code: "LINEAR_ACTIVITY_UNCERTAIN",
      activityId: expect.any(String),
    });
    expect(`${String(result)} ${JSON.stringify(result)}`).not.toContain(
      "sensitive"
    );
    id = activity.mock.calls[0][0].id ?? "";
    expect(result).toMatchObject({ activityId: id });
  });
  await send();
  await vi.advanceTimersByTimeAsync(11000);
  const results = await Promise.allSettled(tasks);
  expect(
    results.filter((r) => r.status === "rejected").map((r) => r.reason.code)
  ).toEqual(failure === "missing ID" ? [] : ["LINEAR_ACTIVITY_UNCERTAIN"]);
  expect(id).toBeTruthy();
  expect(content()).toStrictEqual([
    { type: "elicitation", body: "Link account" },
  ]);
  expect(JSON.stringify([...state.cache.values()])).not.toContain("sensitive");
  lookup.mockReturnValueOnce({
    __typename: "AgentActivityElicitationContent",
    type: "elicitation",
    body: "Link account",
  });
  await second.linear.withInstallation("org-123", () =>
    second.linear.resumeSession(
      THREAD,
      { ...turn(), activityId: id },
      async () => {}
    )
  );
  expect(reads).toEqual(failure === "missing ID" ? [] : [id, id]);
  expect(content()).toStrictEqual([
    { type: "elicitation", body: "Link account" },
    thought,
  ]);
});

it("validates HTTPS origins at construction without printing their contents", () => {
  for (const origin of [
    "secret",
    "http://secret.test",
    "https://secret.test/path",
    "https://secret.test?state=private",
    "https://secret.test#fragment",
    "https://user:secret@app.example.com",
  ]) {
    const construct = () =>
      createLinearAdapter({
        accessToken: "test",
        webhookSecret: SECRET,
        authOrigins: [origin],
      });
    expect(construct).toThrow("authOrigins");
    expect(construct).not.toThrow("secret");
  }
});

it("compares normalized auth origins, including the port", async () => {
  const { linear, activity } = await setup({
    authOrigins: ["HTTPS://APP.Example.COM:443/"],
  });
  const auth = {
    kind: "auth",
    body: "Connect",
    userId: USER,
    url: "https://app.example.com/start",
  } as const;
  await linear.withInstallation("org-123", async () => {
    await expect(
      linear.ask(
        THREAD,
        { ...auth, url: "https://app.example.com:8443/start" },
        turn()
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await linear.ask(THREAD, auth, turn());
  });
  expect(activity).toHaveBeenCalledOnce();
  expect(activity.mock.calls[0][0].signalMetadata).toStrictEqual({
    userId: USER,
    url: auth.url,
  });
});

it("validates questions, task seeds and progress chunks before exposing anything to Linear", async () => {
  const { linear, content, api } = await setup();
  await linear.withInstallation("org-123", async () => {
    const auth = {
      kind: "auth",
      body: "Link",
      url: "https://app.example.com/callback",
      userId: USER,
    } as const;
    const select = { kind: "select", body: "Choose" } as const;
    const invalid: LinearSessionQuestion[] = [
      { kind: "plain", body: " " },
      { ...select, options: [] },
      { ...select, options: [{ value: "" }] },
      { ...select, options: [{ value: "yes" }, { value: "yes " }] },
      { ...select, options: [{ value: "yes", label: "" }] },
      { ...auth, userId: "" },
      { ...auth, url: "invalid" },
      { ...auth, url: "http://app.example.com" },
      { ...auth, url: "https://app.example.com.other.test" },
      { ...auth, url: "https://name:password@app.example.com" },
    ];
    for (const q of invalid) {
      await expect(linear.ask(THREAD, q, turn())).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });
    }
    for (const initialTasks of [[task(" ")], [task("x"), task("x")]]) {
      await expect(
        linear.streamProgress(THREAD, chunks(task("A")), {
          ...turn(),
          initialTasks,
        })
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(api).not.toHaveBeenCalled();
    for (const type of ["reasoning", "markdown_text"]) {
      await expect(
        // @ts-expect-error Verify the runtime boundary for untyped JavaScript callers too.
        linear.streamProgress(THREAD, chunks({ type, text: "private" }), turn())
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    await linear.ask(THREAD, question, turn());
  });
  expect(content()).toStrictEqual([elicitation]);
});

it("rejects externally supplied session IDs from another issue or app before writing", async () => {
  const { linear, session, content, plan } = await setup();
  const progress = () =>
    linear.streamProgress(THREAD, chunks(task("A")), turn());
  await expect(progress()).rejects.toThrow();
  await linear.withInstallation("org-123", async () => {
    session.issue.id = "other-issue";
    await expect(progress()).rejects.toThrow("issue");
    session.issue.id = "issue-123";
    session.appUser.id = "other-app";
    await expect(linear.ask(THREAD, question, turn())).rejects.toThrow("app");
    session.appUser.id = "bot-user-id";
    await progress();
  });
  expect(plan).toHaveBeenCalledOnce();
  expect(content()).toStrictEqual([
    { type: "action", action: "A", parameter: "" },
  ]);
});

it("does not let a paused producer overwrite a newer turn's checklist", async () => {
  const { linear, second, content, plan } = await setup();
  const hold = gate();
  const entered = gate();
  async function* older() {
    yield task("A");
    entered.release();
    await hold.promise;
    yield task("A", { status: "complete" });
  }
  const stale = linear.withInstallation("org-123", () =>
    linear.streamProgress(THREAD, older(), turn())
  );
  await entered.promise;
  await second.linear.withInstallation("org-123", () =>
    second.linear.streamProgress(THREAD, chunks(task("B")), {
      ...turn(),
      turnStartedAt: START + 1,
      initialTasks: [task("A")],
    })
  );
  hold.release();
  await expect(stale).rejects.toMatchObject({ name: "AbortError" });
  expect(content().map((c) => c.action)).toEqual(["A", "B"]);
  const a = { content: "A", status: "inProgress" };
  expect(plan.mock.calls).toStrictEqual([
    [[a]],
    [[a, { content: "B", status: "inProgress" }]],
  ]);
});

it("refuses session helpers in comment mode or without a Stop-capable state backend", async () => {
  const { linear, send, chat, drain, content } = await setup({
    mode: "comments",
    autoAcknowledge: true,
  });
  const seen = vi.fn();
  chat.onNewMention(seen);
  expect(await send()).toBe(200);
  await drain();
  await expect(
    linear.withInstallation("org-123", () =>
      linear.ask(THREAD, question, turn())
    )
  ).rejects.toThrow("agent-sessions");
  expect(seen).not.toHaveBeenCalled();
  expect(content()).toEqual([]);
  const legacy = await setup();
  legacy.state.setMax = undefined;
  await legacy.linear.withInstallation("org-123", async () => {
    await expect(legacy.linear.ask(THREAD, question, turn())).rejects.toThrow(
      "setMax"
    );
    await legacy.linear.startTyping(THREAD, "Explicit");
  });
  expect(legacy.content()).toEqual([{ type: "thought", body: "Explicit" }]);
});

it("carries Stop across both encodings of the same Linear session", async () => {
  const { chat, linear, send, second, content, drain } = await setup();
  const held = gate();
  const reached = vi.fn();
  chat.onNewMention(async (thread) => {
    await thread.startTyping("Active");
    await held.promise;
    reached();
    await linear.startTyping(
      "linear:issue-123:c:root:s:agent-session-1",
      "Stale"
    );
  });
  await send();
  await send(stop, second);
  await vi.advanceTimersByTimeAsync(500);
  held.release();
  await drain();
  expect(reached).toHaveBeenCalledOnce();
  expect(content()).toEqual([{ type: "thought", body: "Active" }]);
});

it("a failed Stop redelivery cannot extend uncertainty past an already recorded cutoff", async () => {
  const { linear, send, second, state, drain, content } = await setup();
  const cutoff = () =>
    linear.withInstallation("org-123", () => linear.getSessionStopTime(THREAD));
  await send(stop);
  expect(await cutoff()).toBe(START + 3000);
  const key = [...state.cache.keys()].find(
    (k) => k.startsWith("linear:session:") && k.endsWith(":stop")
  );
  if (!key) {
    throw new Error("Missing recorded cutoff");
  }
  vi.setSystemTime(START + 3_600_000);
  const setMax = state.setMax;
  state.setMax = async (name, ...args) => {
    if (name === key) {
      throw new Error("cutoff unavailable");
    }
    await setMax?.(name, ...args);
  };
  vi.mocked(state.appendToList).mockRejectedValueOnce(
    new Error("backup unavailable")
  );
  vi.mocked(state.getList).mockRejectedValueOnce(
    new Error("backup read unavailable")
  );
  await send(stop, second);
  await drain();
  expect(await cutoff()).toBe(START + 3000);
  // The in-memory test double doesn't enforce TTL. Expire only the original record.
  vi.setSystemTime(START + 86_400_001);
  await state.delete(key);
  expect(await cutoff()).toBeNull();
  await linear.withInstallation("org-123", () =>
    linear.ask(THREAD, question, { ...turn(), turnStartedAt: Date.now() })
  );
  expect(content()).toEqual([elicitation]);
});

it("fails closed on a lost cutoff while still giving the Stop handler the event time", async () => {
  const { chat, linear, second, send, state, drain, content } = await setup();
  let activityId = "";
  chat.onNewMention(async (thread) => {
    activityId = await linear.ask(thread.id, question, turn());
  });
  const cutoffs: (number | null)[] = [];
  second.chat.onAgentSessionStopped(async ({ threadId }) => {
    cutoffs.push(await second.linear.getSessionStopTime(threadId));
  });
  await send();
  expect(activityId).toBeTruthy();
  const setMax = state.setMax;
  state.setMax = async (key, ...args) => {
    if (key.startsWith("linear:session:")) {
      throw new Error("cutoff unavailable");
    }
    await setMax?.(key, ...args);
  };
  vi.mocked(state.appendToList).mockRejectedValueOnce(
    new Error("backup unavailable")
  );
  await send(stop, second);
  await drain();
  expect(cutoffs).toEqual([START + 3000]);
  await linear.withInstallation("org-123", async () => {
    await expect(linear.getSessionStopTime(THREAD)).rejects.toThrow("cutoff");
    await expect(
      linear.resumeSession(THREAD, { ...turn(), activityId }, async () => {})
    ).rejects.toThrow("cutoff");
  });
  expect(content()).toEqual([elicitation]);
  const unavailable = state.setMax;
  state.setMax = setMax;
  await send(stop, second);
  await drain();
  await linear.withInstallation("org-123", async () => {
    expect(await linear.getSessionStopTime(THREAD)).toBe(START + 3000);
    await linear.ask(THREAD, question, {
      ...turn(),
      turnStartedAt: START + 4000,
    });
  });
  expect(cutoffs).toEqual([START + 3000]);
  expect(content()).toEqual([elicitation, elicitation]);
  const again = {
    ...stop,
    agentActivity: {
      ...stop.agentActivity,
      id: "stop-2",
      createdAt: new Date(START + 5000).toISOString(),
    },
  };
  state.setMax = unavailable;
  vi.mocked(state.appendToList).mockRejectedValueOnce(
    new Error("backup unavailable")
  );
  await send(again, second);
  await drain();
  state.setMax = setMax;
  await send(again, second);
  await drain();
  expect(
    await linear.withInstallation("org-123", () =>
      linear.getSessionStopTime(THREAD)
    )
  ).toBe(START + 5000);
  expect(cutoffs).toEqual([START + 3000, START + 5000]);
});

it("does not trust a successful renewal that arrives after another worker acquired the lease", async () => {
  const { linear, second, content, state } = await setup();
  const wait = gate();
  const started = gate();
  let lockKey = "";
  vi.mocked(state.extendLock).mockImplementationOnce(async (lock) => {
    lockKey = lock.threadId;
    started.release();
    await wait.promise;
    return true;
  });
  const old = linear.withInstallation("org-123", () =>
    linear.ask(THREAD, question, turn())
  );
  await started.promise;
  await vi.advanceTimersByTimeAsync(16_000);
  // createMockState doesn't expire locks, so model the expired backend lease.
  await state.forceReleaseLock(lockKey);
  const fresh = { ...turn(), turnStartedAt: Date.now() };
  const activityId = await second.linear.withInstallation("org-123", () =>
    second.linear.ask(THREAD, { kind: "plain", body: "New question?" }, fresh)
  );
  wait.release();
  await expect(old).rejects.toThrow("Lost");
  await linear.withInstallation("org-123", () =>
    linear.resumeSession(THREAD, { ...fresh, activityId }, async () => {})
  );
  expect(content()).toEqual([
    { type: "elicitation", body: "New question?" },
    thought,
  ]);
});

it("recovers an unsent question on another worker after the final lease check fails", async () => {
  const { linear, second, state, content, reads } = await setup();
  vi.mocked(state.extendLock)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  await expect(
    linear.withInstallation("org-123", () =>
      linear.ask(THREAD, question, turn())
    )
  ).rejects.toThrow("Lost");
  expect(content()).toEqual([]);
  await second.linear.withInstallation("org-123", () =>
    second.linear.ask(THREAD, question, turn())
  );
  expect(reads).toEqual([]);
  expect(content()).toEqual([elicitation]);
});

it("preserves independent overlapping replies when a newer prompt finishes first", async () => {
  const { chat, content, send, drain } = await setup({}, "concurrent");
  const busy = gate();
  const completed: string[] = [];
  chat.onNewMention(async (thread, message) => {
    if (message.id === "second") {
      await thread.post("Second");
    } else {
      await busy.promise;
      await thread.post(chunks<TaskUpdateChunk | string>(task("A"), "First"));
    }
    completed.push(message.id);
  });
  await send();
  await send({
    ...stop,
    agentActivity: { ...stop.agentActivity, id: "second", signal: undefined },
  });
  expect(completed).toEqual(["second"]);
  busy.release();
  await drain();
  expect(content()).toEqual([
    { type: "response", body: "Second" },
    { type: "action", action: "A", parameter: "" },
    { type: "response", body: "First" },
  ]);
  expect(completed).toEqual(["second", "agent-session-agent-session-1"]);
});

it("catches a cross-worker Stop during the final lease renewal before submission", async () => {
  const { linear, state, send, second, content, drain } = await setup();
  const hold = gate();
  const checking = gate();
  vi.mocked(state.extendLock)
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(async () => {
      checking.release();
      await hold.promise;
      return true;
    });
  const ask = linear.withInstallation("org-123", () =>
    linear.ask(THREAD, question, turn())
  );
  await checking.promise;
  await send(stop, second);
  hold.release();
  await expect(ask).rejects.toMatchObject({ name: "AbortError" });
  await drain();
  expect(content()).toEqual([]);
});

it.each([
  "question",
  "response",
  "cross-worker Stop",
])("keeps a confirmed activity ID when cancellation preempts the preview (%s)", async (kind) => {
  const { linear, activity, content, plan, send, second, drain } =
    await setup();
  const controller = new AbortController();
  const t = { ...turn(), signal: controller.signal };
  await linear.withInstallation("org-123", async () => {
    await linear.streamProgress(
      THREAD,
      chunks(task("A", { status: "error" })),
      t
    );
    activity.mockImplementationOnce(async () => {
      if (kind === "cross-worker Stop") {
        await send(stop, second);
      } else {
        controller.abort();
      }
      return { success: true, agentActivity: { id: "confirmed" } };
    });
    const id =
      kind === "response"
        ? (await linear.stream(THREAD, chunks("Final"), { signal: t.signal }))
            .id
        : await linear.ask(THREAD, question, t);
    expect(id).toBe("confirmed");
  });
  await drain();
  expect(content()).toStrictEqual([
    { type: "error", body: "A" },
    kind === "response" ? { type: "response", body: "Final" } : elicitation,
  ]);
  expect(plan).not.toHaveBeenCalled();
});

it("does not lose the confirmed question ID when the post-error plan lease fails", async () => {
  const { linear, state, activity, plan, content, logger } = await setup();
  await linear.withInstallation("org-123", async () => {
    await linear.streamProgress(
      THREAD,
      chunks(task("A", { status: "error" })),
      turn()
    );
    activity.mockImplementationOnce(async () => {
      vi.mocked(state.extendLock)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      return { success: true, agentActivity: { id: "confirmed" } };
    });
    expect(await linear.ask(THREAD, question, turn())).toBe("confirmed");
  });
  expect(logger.warn).toHaveBeenCalled();
  expect(content()).toEqual([{ type: "error", body: "A" }, elicitation]);
  expect(plan).not.toHaveBeenCalled();
});
