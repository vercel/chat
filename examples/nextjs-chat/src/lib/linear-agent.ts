import type {
  LinearAdapter,
  LinearRawMessage,
  LinearSessionQuestion,
  LinearSessionTurn,
} from "@chat-adapter/linear";
import type { Chat, Message, TaskUpdateChunk, Thread } from "chat";

interface Actor {
  botUserId: string;
  organizationId: string;
  userId: string;
}

const identity = ["organizationId", "botUserId", "userId"] as const;
function sameActor(a: Actor, b: Actor) {
  return identity.every((key) => a[key] === b[key]);
}

export interface VerifiedAccount extends Actor {
  accountId: string;
  state: string;
}

type Active = "starting" | "preparing" | "waiting" | "claimed" | "running";
interface Pending extends Actor {
  accountId?: string;
  activityId?: string;
  answer?: string;
  choices?: string[];
  expiresAt: number;
  failedActivityId?: string;
  id: string;
  status: Active | "canceled" | "expired" | "failed" | "finished";
  tasks: TaskUpdateChunk[];
  threadId: string; // Includes the issue and session IDs.
  turnStartedAt: number;
}

export interface Session {
  current?: Pending;
  stoppedAt?: number;
}
export interface Outbox {
  cancel(id: string): void;
  enqueue(id: string): void;
}
export interface PendingStore {
  find(id: string): Promise<Pending | undefined>;
  // Lock one row and commit its changes and outbox together.
  transaction<T>(
    key: string,
    edit: (row: Session, jobs: Outbox) => T
  ): Promise<T>;
}
interface App {
  authOrigin: string;
  canReadRepository(org: string, user: string, repo: string): Promise<boolean>;
  intendedAccount(org: string, user: string): Promise<string | null>;
  // Return true only for a confirmed elicitation from this bot in this session.
  // A missing activity is inconclusive, not proof that the send failed.
  reconcile(threadId: string, activityId: string): Promise<boolean>;
  store: PendingStore;
  // Verify the signed-in user, OAuth state, and provider result on the server.
  verifyAccount(request: Request): Promise<VerifiedAccount | null>;
}

const repository = /^[\w-]+\/[\w-][\w.-]*$/;
const commands = ["choose repository", "type repository", "link account"];
const tasks: TaskUpdateChunk[] = [
  { type: "task_update", id: "issue", title: "Read issue", status: "complete" },
  {
    type: "task_update",
    id: "access",
    title: "Check access",
    status: "in_progress",
  },
];
async function* progress(updates: TaskUpdateChunk[]) {
  yield* updates;
}

function accepting(p: Pending) {
  return p.status === "preparing" || p.status === "waiting";
}

function active(p: Pending) {
  return (
    p.status === "starting" ||
    accepting(p) ||
    p.status === "claimed" ||
    p.status === "running"
  );
}

function uncertainActivityId(error: unknown) {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "LINEAR_ACTIVITY_UNCERTAIN" &&
    "activityId" in error &&
    typeof error.activityId === "string"
  ) {
    return error.activityId;
  }
}

type Bot = Chat<{ linear: LinearAdapter }>;
// Use a dedicated bot with concurrency: "concurrent" so an early reply reaches
// the pending row. Set mode: "agent-sessions" and authOrigins: [app.authOrigin].
export function registerLinearAgent(bot: Bot, app: App) {
  const linear = bot.getAdapter("linear");
  if (!bot.getState().setMax) {
    throw new Error("Linear continuations require setMax.");
  }

  async function edit<T>(
    threadId: string,
    fn: (row: Session, jobs: Outbox, cutoff: number) => T
  ) {
    const installation = linear.getConcurrencyScope();
    if (!installation) {
      throw new Error("Missing Linear installation");
    }
    const key = JSON.stringify([installation, threadId]);
    const stop = await linear.getSessionStopTime(threadId);
    return await app.store.transaction(key, (row, jobs) => {
      const cutoff = Math.max(stop ?? 0, row.stoppedAt ?? 0);
      const p = row.current;
      if (
        p &&
        active(p) &&
        (p.turnStartedAt <= cutoff ||
          (p.status !== "running" && p.expiresAt <= Date.now()))
      ) {
        if (p.status === "claimed") {
          jobs.cancel(p.id);
        }
        p.status = p.turnStartedAt <= cutoff ? "canceled" : "expired";
      }
      return fn(row, jobs, cutoff);
    });
  }

  // The answer and ask confirmation can arrive in either order.
  async function record(p: Pending, fields: Partial<Pending>, from?: Active) {
    return await edit(p.threadId, ({ current }, jobs) => {
      if (
        current?.id !== p.id ||
        (from ? current.status !== from : !accepting(current)) ||
        (fields.answer && current.answer)
      ) {
        return false;
      }
      Object.assign(current, fields);
      if (current.status === "waiting" && current.answer) {
        current.status = "claimed";
        jobs.enqueue(p.id);
      }
      return true;
    });
  }

  async function receive(thread: Thread, message: Message) {
    const raw = message.raw as LinearRawMessage;
    if (
      thread.adapter !== linear ||
      raw.kind !== "agent_session_comment" ||
      raw.agentActivitySignal === "stop" ||
      message.author.isBot
    ) {
      return;
    }
    const { organizationId } = raw;
    const { userId } = message.author;
    const actor = { organizationId, userId, botUserId: linear.botUserId };
    const turnStartedAt = message.metadata.dateSent.getTime();
    const expiresAt = turnStartedAt + 600_000;
    const turn: LinearSessionTurn = { signal: thread.signal, turnStartedAt };
    const [current, cutoff] = await edit(
      thread.id,
      (row, _, stop) => [row.current, stop] as const
    );
    if (
      !(turnStartedAt > Math.max(cutoff, current?.turnStartedAt ?? 0)) ||
      expiresAt <= Date.now()
    ) {
      return;
    }
    if (current && active(current) && !sameActor(actor, current)) {
      return;
    }

    // Only explicit commands replace a question. A label alone is ambiguous.
    const text = message.text.trim();
    const reply = current && !commands.includes(text);
    if (reply) {
      if (current.accountId || !accepting(current)) {
        return;
      }
      if (current.choices?.includes(text) || repository.test(text)) {
        if (await app.canReadRepository(organizationId, userId, text)) {
          await record(current, { answer: text });
        }
        return;
      }
    }

    const p: Pending = {
      id: crypto.randomUUID(),
      threadId: thread.id,
      ...actor,
      turnStartedAt,
      expiresAt,
      status: reply ? "preparing" : "starting",
      tasks: reply ? current.tasks : tasks,
    };
    let question: LinearSessionQuestion;
    if (text === "link account") {
      const account = await app.intendedAccount(organizationId, userId);
      if (!account) {
        return;
      }
      p.accountId = account;
      const url = new URL("/connect", app.authOrigin);
      url.searchParams.set("state", p.id);
      question = { kind: "auth", body: "Link account", url: url.href, userId };
    } else if (reply || text === "type repository") {
      question = { kind: "plain", body: "Enter the repository as owner/name." };
    } else {
      const options = [
        { label: "Web", value: "org/web" },
        { label: "API", value: "org/api" },
      ];
      p.choices = options.map(({ value }) => value);
      const body = "Which repository should I use?";
      question = { kind: "select", body, options };
    }
    // Reserve in event-time order before progress can dismiss an older question.
    const reserved = await edit(thread.id, (row, jobs, stop) => {
      const prior = row.current;
      if (
        turnStartedAt <= Math.max(stop, prior?.turnStartedAt ?? 0) ||
        expiresAt <= Date.now() ||
        (prior && active(prior) && !sameActor(actor, prior)) ||
        (!commands.includes(text) && prior?.id !== current?.id) ||
        (reply && prior?.status !== "waiting")
      ) {
        return false;
      }
      if (prior?.status === "claimed") {
        jobs.cancel(prior.id);
      }
      row.current = p;
      return true;
    });
    if (!reserved) {
      return;
    }
    if (!reply) {
      try {
        await thread.subscribe();
        await linear.streamProgress(thread.id, progress(p.tasks), turn);
      } catch (error) {
        await record(p, { status: "failed" }, "starting");
        throw error;
      }
      if (!(await record(p, { status: "preparing" }, "starting"))) {
        return;
      }
    }
    let activityId: string;
    try {
      activityId = await linear.ask(thread.id, question, turn);
    } catch (error) {
      const uncertain = uncertainActivityId(error);
      if (!uncertain) {
        await record(p, { status: "failed" }, "preparing");
        throw error;
      }
      if (await record(p, { activityId: uncertain }, "preparing")) {
        await reconcileQuestion(p.id);
      }
      return;
    }
    await record(p, { activityId, status: "waiting" }, "preparing");
  }

  bot.onNewMention(receive);
  bot.onSubscribedMessage(receive);
  bot.onAgentSessionStopped(async ({ adapter, threadId }) => {
    if (adapter !== linear) {
      return;
    }
    let confirm = true;
    try {
      confirm = await edit(threadId, (row, _, cutoff) => {
        if (row.stoppedAt === cutoff) {
          return false;
        }
        row.stoppedAt = cutoff;
        return !row.current || row.current.turnStartedAt <= cutoff;
      });
    } finally {
      if (confirm) {
        await bot.thread(threadId).post("Stopped.");
      }
    }
  });

  async function restore(id: string, run: (p: Pending) => Promise<void>) {
    const p = await app.store.find(id);
    if (p) {
      await bot.initialize();
      await linear.withInstallation(p.organizationId, async () => {
        if (linear.botUserId === p.botUserId) {
          await run(p);
        }
      });
    }
  }

  // Retry just the lookup after an inconclusive result, never the send.
  async function reconcileQuestion(id: string) {
    await restore(id, async (p) => {
      if (p.status !== "preparing" || !p.activityId) {
        return;
      }
      if (await app.reconcile(p.threadId, p.activityId)) {
        await record(p, { status: "waiting" }, "preparing");
      }
    });
  }

  async function accountCallback(request: Request) {
    const result = await app.verifyAccount(request);
    if (result) {
      await restore(result.state, async (p) => {
        if (
          p.accountId &&
          p.accountId === result.accountId &&
          sameActor(p, result)
        ) {
          await record(p, { answer: result.accountId });
        }
      });
    }
  }

  async function runJob(id: string, signal = new AbortController().signal) {
    await restore(id, async (p) => {
      const { threadId, userId, organizationId, activityId, turnStartedAt } = p;
      if (p.status !== "claimed" || !p.answer || !activityId) {
        return;
      }
      const allowed = p.accountId
        ? (await app.intendedAccount(organizationId, userId)) === p.accountId
        : await app.canReadRepository(organizationId, userId, p.answer);
      signal.throwIfAborted();
      const status = allowed ? "running" : "failed";
      const acquired = await record(p, { status }, "claimed");
      if (!(allowed && acquired)) {
        return;
      }
      const turn = { signal, turnStartedAt, activityId };
      try {
        await linear.resumeSession(threadId, turn, async () => {
          const [issue, access] = p.tasks;
          const done: TaskUpdateChunk = { ...access, status: "complete" };
          await linear.streamProgress(threadId, progress([done]), {
            ...turn,
            initialTasks: p.tasks,
          });
          if (await record(p, { tasks: [issue, done] }, "running")) {
            const message = p.accountId
              ? "Account connected."
              : `Repository: ${p.answer}`;
            await bot.thread(threadId).post(message);
            await record(p, { status: "finished" }, "running");
          }
        });
      } catch (error) {
        // A resume thought or reply may already be visible. Don't replay the job.
        await record(
          p,
          { status: "failed", failedActivityId: uncertainActivityId(error) },
          "running"
        );
        throw error;
      }
    });
  }
  return { accountCallback, reconcileQuestion, runJob };
}
