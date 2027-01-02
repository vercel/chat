import { createHmac } from "node:crypto";
import {
  createLinearAdapter,
  type LinearAgentSessionCommentRawMessage,
} from "@chat-adapter/linear";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, ConsoleLogger } from "chat";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import stopEvent from "../../../../packages/adapter-linear/fixtures/agent-session-stop.json";
import {
  type Outbox,
  type PendingStore,
  registerLinearAgent,
  type Session,
  type VerifiedAccount,
} from "./linear-agent";

const user = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const threadId = "linear:issue:s:session";
const start = Date.UTC(2026, 0, 1);
const deadline = start + 10 * 60_000;
const callback = new Request("https://example.com/callback");

// A synchronous transaction on a copy models a locked row and its outbox.
class TestStore implements PendingStore {
  readonly rows = new Map<string, Session>();
  readonly jobs: string[] = [];
  readonly canceled: string[] = [];

  async transaction<T>(key: string, update: (row: Session, jobs: Outbox) => T) {
    const row = structuredClone(this.rows.get(key) ?? {});
    const added: string[] = [];
    const canceled: string[] = [];
    const result = update(row, {
      enqueue: (id) => added.push(id),
      cancel: (id) => canceled.push(id),
    });
    this.rows.set(key, structuredClone(row));
    this.jobs.push(...added);
    this.canceled.push(...canceled);
    return structuredClone(result);
  }

  async find(id: string) {
    for (const { current } of this.rows.values()) {
      if (current?.id === id) {
        return structuredClone(current);
      }
    }
  }
}

function prompt(
  body: string,
  ms: number,
  id: string,
  organizationId: string
): LinearAgentSessionCommentRawMessage {
  const createdAt = new Date(start + ms).toISOString();
  return {
    kind: "agent_session_comment",
    organizationId,
    agentSessionId: "session",
    comment: {
      id: `prompt-${ms}`,
      issueId: "issue",
      body,
      createdAt,
      updatedAt: createdAt,
      parentId: undefined,
      url: undefined,
      user: {
        type: "user",
        id,
        displayName: id,
        fullName: id,
        email: undefined,
        avatarUrl: undefined,
      },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  vi.stubGlobal("fetch", () => {
    throw new Error("Unexpected network request");
  });
  const state = createMemoryState();
  const store = new TestStore();
  const events: unknown[] = [];
  const webhookSecret = crypto.randomUUID();
  const verifyAccount = vi
    .fn<(request: Request) => Promise<VerifiedAccount | null>>()
    .mockResolvedValue(null);
  const canReadRepository = vi.fn(async () => true);
  const intendedAccount = vi.fn(async () => "account");
  const reconcile = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
  const links: string[] = [];
  let activity = 0;

  async function worker() {
    const linear = createLinearAdapter({
      mode: "agent-sessions",
      authOrigins: ["https://example.com"],
      clientId: "test",
      clientSecret: "unused",
      webhookSecret,
      logger: new ConsoleLogger("silent"),
    });
    const bot = new Chat({
      userName: "agent",
      adapters: { linear },
      state,
      concurrency: "concurrent",
      logger: "silent",
    });
    await bot.initialize();
    onTestFinished(() => bot.shutdown());
    for (const organizationId of ["A", "B"]) {
      await linear.setInstallation(organizationId, {
        organizationId,
        botUserId: `bot-${organizationId}`,
        accessToken: "unused",
        expiresAt: null,
      });
    }
    function record(id: string, ...event: unknown[]) {
      events.push(structuredClone([linear.botUserId, id, ...event]));
    }
    const cutoff = vi.spyOn(linear, "getSessionStopTime");
    const ask = vi
      .spyOn(linear, "ask")
      .mockImplementation(async (id, question, turn) => {
        if (question.kind === "auth") {
          const url = new URL(question.url);
          links.push(url.searchParams.get("state") ?? "");
          record(
            id,
            "auth",
            url.origin + url.pathname,
            question.userId,
            turn.turnStartedAt
          );
        } else {
          record(id, "ask", question, turn.turnStartedAt);
        }
        return `activity-${++activity}`;
      });
    const stream = vi
      .spyOn(linear, "streamProgress")
      .mockImplementation(async (id, chunks, options) => {
        const updates: unknown[] = [];
        for await (const chunk of chunks) {
          updates.push(structuredClone(chunk));
        }
        record(id, "progress", options.initialTasks, updates);
      });
    const resume = vi
      .spyOn(linear, "resumeSession")
      .mockImplementation(async (id, turn, run) => {
        record(id, "resume", turn.turnStartedAt, turn.activityId);
        return await run();
      });
    const post = vi
      .spyOn(linear, "postMessage")
      .mockImplementation(async (id, message) => {
        record(id, "post", message);
        return { id: "sent", threadId: id, raw: prompt("sent", 0, user, "A") };
      });
    const agent = registerLinearAgent(bot, {
      store,
      authOrigin: "https://example.com",
      verifyAccount,
      canReadRepository,
      reconcile,
      intendedAccount,
    });
    return {
      ...agent,
      ask,
      cutoff,
      post,
      resume,
      stream,
      async send(
        text: string,
        ms: number,
        author = user,
        org = "A",
        signal?: string
      ) {
        await linear.withInstallation(org, async () => {
          const message = linear.parseMessage({
            ...prompt(text, ms, author, org),
            agentActivitySignal: signal,
          });
          await bot.handleIncomingMessage(linear, message.threadId, message);
        });
      },
      async stop(ms: number) {
        const createdAt = new Date(start + ms).toISOString();
        const body = JSON.stringify({
          ...stopEvent,
          organizationId: "A",
          appUserId: "bot-A",
          createdAt,
          webhookTimestamp: Date.now(),
          agentSession: { id: "session", issueId: "issue", appUserId: "bot-A" },
          agentActivity: {
            ...stopEvent.agentActivity,
            id: `stop-${ms}`,
            createdAt,
          },
        });
        const signature = createHmac("sha256", webhookSecret)
          .update(body)
          .digest("hex");
        const tasks: Promise<unknown>[] = [];
        const request = new Request("https://example.com/webhook", {
          method: "POST",
          body,
          headers: { "linear-signature": signature },
        });
        const response = await bot.webhooks.linear(request, {
          propagateHandlerErrors: true,
          waitUntil: (task) => tasks.push(task),
        });
        await Promise.all(tasks);
        if (response.status !== 200) {
          throw new Error(`Stop webhook returned HTTP ${response.status}`);
        }
      },
    };
  }

  function proof(state: string): VerifiedAccount {
    return {
      state,
      accountId: "account",
      organizationId: "A",
      botUserId: "bot-A",
      userId: user,
    };
  }
  return {
    a: await worker(),
    b: await worker(),
    store,
    events,
    links,
    proof,
    verifyAccount,
    canReadRepository,
    intendedAccount,
    reconcile,
  };
}

const read = {
  type: "task_update",
  id: "issue",
  title: "Read issue",
  status: "complete",
};
const check = {
  type: "task_update",
  id: "access",
  title: "Check access",
  status: "in_progress",
};
const progress = ["bot-A", threadId, "progress", undefined, [read, check]];
const finished = [
  "bot-A",
  threadId,
  "progress",
  [read, check],
  [{ ...check, status: "complete" }],
];
const select = {
  kind: "select",
  body: "Which repository should I use?",
  options: [
    { label: "Web", value: "org/web" },
    { label: "API", value: "org/api" },
  ],
};
const plain = { kind: "plain", body: "Enter the repository as owner/name." };
const link = [
  "bot-A",
  threadId,
  "auth",
  "https://example.com/connect",
  user,
  start,
];
const stopped = ["bot-A", threadId, "post", "Stopped."];

it.each([
  ["choose repository", "org/api", select],
  ["choose repository", "org/docs", select],
  ["type repository", "org/web", plain],
] as const)("%s accepts an authorized prompt for %s without replaying tasks", async (command, repo, question) => {
  const { a, b, store, events, canReadRepository } = await setup();
  await a.send(command, 0);
  expect(events).toEqual([
    progress,
    ["bot-A", threadId, "ask", question, start],
  ]);
  await b.send(repo, 1);
  await a.send(repo, 1);
  expect(canReadRepository).toHaveBeenCalledWith("A", user, repo);
  expect(store.jobs).toHaveLength(1);
  await a.runJob(store.jobs[0]);
  expect(events.slice(2)).toEqual([
    ["bot-A", threadId, "resume", start, "activity-1"],
    finished,
    ["bot-A", threadId, "post", `Repository: ${repo}`],
  ]);
});

it("ignores old and wrong-user replies, asks again for a label and checks access even for offered choices", async () => {
  const { a, b, store, events, canReadRepository } = await setup();
  await a.send("choose repository", 10);
  await b.send("org/web", 9);
  await b.send("org/web", 11, other);
  await b.send("Stop", 15, user, "A", "stop");
  expect(events).toEqual([
    progress,
    ["bot-A", threadId, "ask", select, start + 10],
  ]);
  canReadRepository.mockResolvedValueOnce(false);
  await b.send("org/api", 12);
  expect(canReadRepository).toHaveBeenCalledWith("A", user, "org/api");
  expect(store.jobs).toEqual([]);
  await b.send("Web", 13);
  expect(events.slice(2)).toEqual([
    ["bot-A", threadId, "ask", plain, start + 13],
  ]);
  await b.send("org/web", 14);
  expect(store.jobs).toHaveLength(1);
  await a.runJob(store.jobs[0]);
  expect(events.at(-1)).toEqual([
    "bot-A",
    threadId,
    "post",
    "Repository: org/web",
  ]);
});

it("requires the verified user, account, installation and one-time state, not text or duplicate callbacks", async () => {
  const { a, b, store, events, links, proof, verifyAccount } = await setup();
  await a.send("link account", 0);
  await b.send("done", 1);
  expect(events).toEqual([progress, link]);
  expect(links[0]).toBeTruthy();
  const verified = proof(links[0]);
  await a.accountCallback(callback);
  for (const mismatch of [
    { state: "old" },
    { accountId: "wrong" },
    { userId: other },
    { organizationId: "B" },
    { botUserId: "bot-B" },
  ]) {
    verifyAccount.mockResolvedValueOnce({ ...verified, ...mismatch });
    await b.accountCallback(callback);
  }
  expect(store.jobs).toEqual([]);
  verifyAccount.mockResolvedValue(verified);
  a.cutoff.mockRejectedValueOnce(new Error("cutoff unavailable"));
  await expect(a.accountCallback(callback)).rejects.toThrow(
    "cutoff unavailable"
  );
  expect(store.jobs).toEqual([]);
  await Promise.all([a.accountCallback(callback), b.accountCallback(callback)]);
  expect(store.jobs).toHaveLength(1);
  await Promise.all([b.runJob(store.jobs[0]), a.runJob(store.jobs[0])]);
  await b.accountCallback(callback);
  expect(store.jobs).toHaveLength(1);
  expect(events).toEqual([
    progress,
    link,
    ["bot-A", threadId, "resume", start, "activity-1"],
    finished,
    ["bot-A", threadId, "post", "Account connected."],
  ]);
});

it.each([
  false,
  true,
])("Stop cancels the request (already enqueued: %s) but not a newer prompt", async (queued) => {
  const { a, b, store, events, links, proof, verifyAccount } = await setup();
  await a.send("link account", 0);
  verifyAccount.mockResolvedValue(proof(links[0]));
  if (queued) {
    await b.accountCallback(callback);
    expect(store.jobs).toHaveLength(1);
  }
  await b.stop(2);
  await a.accountCallback(callback);
  if (queued) {
    expect(store.canceled).toEqual(store.jobs);
    await a.runJob(store.jobs[0]);
  } else {
    expect(store.jobs).toEqual([]);
  }
  expect(events).toEqual([progress, link, stopped]);
  await b.send("choose repository", 3, other);
  await a.stop(2);
  await a.send("org/api", 4);
  await a.send("org/docs", 5, other);
  await b.runJob(store.jobs.at(-1) ?? "");
  expect(events.slice(3)).toEqual([
    progress,
    ["bot-A", threadId, "ask", select, start + 3],
    ["bot-A", threadId, "resume", start + 3, "activity-2"],
    finished,
    ["bot-A", threadId, "post", "Repository: org/docs"],
  ]);
});

it("checks the saved installation's Stop cutoff in a job before the Stop callback runs", async () => {
  const { a, b, store, events, links, proof, verifyAccount } = await setup();
  await a.send("link account", 0);
  verifyAccount.mockResolvedValue(proof(links[0]));
  await b.accountCallback(callback);
  expect(store.jobs).toHaveLength(1);
  a.cutoff.mockResolvedValueOnce(start);
  await a.runJob(store.jobs[0]);
  await b.stop(0);
  await b.send("choose repository", 0, user, "B");
  await a.send("org/api", 1, user, "B");
  await b.runJob(store.jobs[1]);
  expect(events.slice(0, 4)).toEqual([
    progress,
    link,
    stopped,
    ["bot-B", threadId, "progress", undefined, [read, check]],
  ]);
  expect(events.at(-1)).toEqual([
    "bot-B",
    threadId,
    "post",
    "Repository: org/api",
  ]);
});

it("a late first Stop cannot dismiss a replacement question, and superseded or expired links cannot resume", async () => {
  const { a, b, events, links, proof, verifyAccount, store } = await setup();
  await a.send("link account", 0);
  // Replace the question after the callback looked it up, but before it can claim.
  b.cutoff.mockImplementationOnce(async () => {
    await a.send("link account", 5);
    return null;
  });
  verifyAccount.mockResolvedValueOnce(proof(links[0]));
  await b.accountCallback(callback);
  expect(links).toHaveLength(2);
  expect(links[1]).not.toEqual(links[0]);
  expect(store.jobs).toEqual([]);
  vi.setSystemTime(start + 50);
  await a.stop(3);
  expect(events.at(-1)).toEqual([...link.slice(0, -1), start + 5]);
  verifyAccount.mockResolvedValueOnce(proof(links[1]));
  await b.accountCallback(callback);
  await a.runJob(store.jobs[0]);
  expect(events.at(-1)).toEqual([
    "bot-A",
    threadId,
    "post",
    "Account connected.",
  ]);
  await b.send("link account", 10);
  vi.setSystemTime(deadline + 10);
  verifyAccount.mockResolvedValueOnce(proof(links[2]));
  await a.accountCallback(callback);
  expect(store.jobs).toHaveLength(1);
  expect((await store.find(links[2]))?.status).toBe("expired");
});

it.each([
  false,
  true,
])("buffers an answer until an uncertain send is reconciled without reviving a canceled request (Stop: %s)", async (cancel) => {
  const { a, b, events, store, reconcile } = await setup();
  a.ask.mockRejectedValueOnce(
    Object.assign(new Error("unknown"), {
      code: "LINEAR_ACTIVITY_UNCERTAIN",
      activityId: "confirmed",
    })
  );
  reconcile.mockImplementationOnce(async () => {
    await b.send("org/docs", 1);
    expect(store.jobs).toEqual([]);
    if (cancel) {
      await b.stop(2);
    }
    return true;
  });
  await a.send("choose repository", 0);
  expect(reconcile).toHaveBeenCalledWith(threadId, "confirmed");
  if (cancel) {
    expect(events).toEqual([progress, stopped]);
    expect(store.jobs).toEqual([]);
  } else {
    expect(store.jobs).toHaveLength(1);
    await b.runJob(store.jobs[0]);
    expect(events).toEqual([
      progress,
      ["bot-A", threadId, "resume", start, "confirmed"],
      finished,
      ["bot-A", threadId, "post", "Repository: org/docs"],
    ]);
  }
});

it("a Stop during the first progress update cancels the reservation before asking", async () => {
  const { a, b, events, store } = await setup();
  a.stream.mockImplementationOnce(async () => await b.stop(1));
  await a.send("link account", 0);
  expect(events).toEqual([stopped]);
  expect([...store.rows.values()][0]?.current?.status).toBe("canceled");
  await b.send("type repository", 2);
  expect(events).toEqual([
    stopped,
    progress,
    ["bot-A", threadId, "ask", plain, start + 2],
  ]);
});

it("expires a job still queued at ten minutes", async () => {
  const { a, b, events, store } = await setup();
  await a.send("choose repository", 0);
  await b.send("org/web", 1);
  vi.setSystemTime(deadline);
  const [id] = store.jobs;
  await b.runJob(id);
  expect(store.canceled).toEqual([id]);
  expect(await store.find(id)).toMatchObject({ status: "expired" });
  expect(events).toEqual([progress, ["bot-A", threadId, "ask", select, start]]);
});

it.each([
  false,
  true,
])("a running job can cross ten minutes unless stopped (Stop: %s)", async (stop) => {
  const { a, b, events, store } = await setup();
  await a.send("choose repository", 0);
  await b.send("org/web", 1);
  vi.setSystemTime(deadline - 1);
  b.stream.mockImplementationOnce(async () => {
    vi.setSystemTime(deadline);
    if (stop) {
      await a.stop(600_000);
    }
  });
  const [id] = store.jobs;
  await b.runJob(id);
  expect(events.slice(2)).toEqual([
    ["bot-A", threadId, "resume", start, "activity-1"],
    stop ? stopped : ["bot-A", threadId, "post", "Repository: org/web"],
  ]);
  expect((await store.find(id))?.status).toBe(stop ? "canceled" : "finished");
});

it.each([
  false,
  true,
])("reserves the newer command and buffers input during a real SDK send (signed Stop: %s)", async (stop) => {
  const { a, b, store, verifyAccount, proof, intendedAccount } = await setup();
  // Exercise both Chat and the real adapter checkpoint, not the method spies.
  for (const worker of [a, b]) {
    worker.ask.mockRestore();
    worker.stream.mockRestore();
    worker.resume.mockRestore();
    worker.post.mockRestore();
    worker.cutoff.mockRestore();
  }
  const writes: string[] = [];
  const replies = new Map<string, unknown>();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const {
      query,
      variables: { input, id },
    } = JSON.parse(String(init.body));
    if (query.includes("agentSessionUpdate(")) {
      return Response.json({ data: { agentSessionUpdate: { success: true } } });
    }
    if (query.includes("agentSession(id:")) {
      return Response.json({
        data: {
          agentSession: {
            id: "session",
            appUser: { id: "bot-A" },
            issue: { id: "issue" },
            externalLinks: [],
            status: "pending",
          },
        },
      });
    }
    if (query.includes("agentActivity(id:")) {
      return Response.json({ data: { agentActivity: replies.get(id) } });
    }
    writes.push(input.signal ?? input.content.type);
    if (input.content.type === "response") {
      const createdAt = new Date().toISOString();
      replies.set(input.id, {
        id: input.id,
        content: input.content,
        agentSession: { id: input.agentSessionId },
        createdAt,
        updatedAt: createdAt,
        sourceComment: null,
      });
    }
    if (input.signal === "select") {
      await b.send("org/docs", 1);
      expect(store.jobs).toEqual([]);
    }
    if (input.signal === "auth") {
      const state = new URL(input.signalMetadata.url).searchParams.get("state");
      verifyAccount.mockResolvedValue(proof(state ?? ""));
      await b.accountCallback(callback);
      expect(store.jobs).toHaveLength(1);
    }
    return Response.json({
      data: {
        agentActivityCreate: { success: true, agentActivity: { id: input.id } },
      },
    });
  });
  // Both commands saw the empty row. The older one finishes its question first.
  intendedAccount.mockImplementationOnce(async () => {
    await b.send("choose repository", 0);
    return "account";
  });
  await a.send("link account", 2);
  expect(writes).toEqual([
    "action",
    "action",
    "select",
    "action",
    "action",
    "auth",
  ]);
  expect(store.canceled).toEqual([store.jobs[0]]);
  expect(store.jobs).toHaveLength(2);
  if (stop) {
    await a.stop(3);
    expect(store.canceled).toEqual(store.jobs);
  }
  for (const id of store.jobs) {
    await b.runJob(id);
  }
  expect(writes.slice(6)).toEqual(
    stop ? ["response"] : ["thought", "action", "response"]
  );
  expect([...replies.values()]).toMatchObject([
    {
      agentSession: { id: "session" },
      content: {
        type: "response",
        body: stop ? "Stopped." : "Account connected.",
      },
    },
  ]);
  expect((await store.find(store.jobs[1]))?.status).toBe(
    stop ? "canceled" : "finished"
  );
});

it("retains the activity ID across an inconclusive lookup and never replays a failed job", async () => {
  const { a, b, store, reconcile, events } = await setup();
  a.ask.mockRejectedValueOnce(
    Object.assign(new Error("delivery uncertain"), {
      code: "LINEAR_ACTIVITY_UNCERTAIN",
      activityId: "q-1",
    })
  );
  reconcile.mockRejectedValueOnce(new Error("offline"));
  await expect(a.send("choose repository", 0)).rejects.toThrow("offline");
  const p = [...store.rows.values()][0].current;
  expect(p).toMatchObject({ status: "preparing", activityId: "q-1" });
  await b.send("org/web", 1);
  expect(store.jobs).toEqual([]);
  await a.reconcileQuestion(p?.id ?? "");
  expect(await store.find(p?.id ?? "")).toMatchObject({
    status: "preparing",
    activityId: "q-1",
  });
  reconcile.mockResolvedValueOnce(true);
  await b.reconcileQuestion(p?.id ?? "");
  expect(store.jobs).toEqual([p?.id]);
  b.stream.mockRejectedValueOnce(new Error("plan unavailable"));
  await expect(b.runJob(store.jobs[0])).rejects.toThrow("plan unavailable");
  expect(await store.find(store.jobs[0])).toMatchObject({ status: "failed" });
  await a.runJob(store.jobs[0]);
  expect(events).toEqual([
    progress,
    ["bot-A", threadId, "resume", start, "q-1"],
  ]);
});

it("invalidates a rejected question instead of accepting the next prompt", async () => {
  const { a, b, store, events } = await setup();
  a.ask.mockRejectedValueOnce(
    Object.assign(new Error("rejected"), { code: "LINEAR_ACTIVITY_REJECTED" })
  );
  await expect(a.send("choose repository", 0)).rejects.toThrow("rejected");
  await b.send("org/api", 1);
  expect(store.jobs).toEqual([]);
  expect(events).toEqual([progress]);
  expect([...store.rows.values()][0]?.current?.status).toBe("failed");
});
