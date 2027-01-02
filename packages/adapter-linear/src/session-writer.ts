import { createHash, randomUUID } from "node:crypto";
import { AdapterError } from "@chat-adapter/shared";
import {
  type AgentActivityPayload,
  AgentActivityType,
  type AgentSession,
  AgentSessionStatus,
  type LinearClient,
} from "@linear/sdk";
import type { Logger, TaskUpdateChunk } from "chat";
import {
  type Activity,
  activityRejection,
  taskActivity,
  taskStep,
  thought,
} from "./session-activities";
import {
  readStop,
  SESSION_TTL_MS,
  type SessionStore,
  StaleTurnError,
  withWriteLock,
} from "./session-state";

export interface WriteTurn {
  confirmation?: boolean;
  messageId?: string;
  resumeId?: string;
  turnStartedAt: number;
}

type Step = ReturnType<typeof taskStep> & { activityHash?: string };

interface ActivityAttempt {
  hash: string;
  // An older overlapping response can be sent while a newer turn owns the plan.
  sender?: WriteTurn;
}

// Only the display projection is cached, not task output, auth URLs or application state.
interface Checkpoint {
  acknowledged?: boolean;
  inError?: boolean;
  planHash?: string;
  questionId?: string;
  recovered?: ActivityAttempt;
  steps?: Step[];
  submitting?: ActivityAttempt & {
    id: string;
    type: AgentActivityType;
    fallback?: boolean;
  };
  turn?: WriteTurn;
  yieldedAt?: number;
}

/** Keep the first target across workers without making its timer a single point of failure. */
export async function firstReceipt(
  { key, state }: SessionStore,
  receivedAt: number
) {
  const receiptKey = `${key}:received`;
  if (await state.setIfNotExists(receiptKey, receivedAt, SESSION_TTL_MS)) {
    return receivedAt;
  }
  const [first, checkpoint] = await Promise.all([
    state.get<number>(receiptKey),
    state.get<Checkpoint>(key),
  ]);
  if (first === null || (checkpoint?.acknowledged && !checkpoint.submitting)) {
    return null;
  }
  return Math.min(receivedAt, first);
}

interface WriterOptions {
  client: LinearClient;
  logger: Logger;
  onActivity?: () => void;
  plans: boolean;
  sessionId: string;
  signal?: AbortSignal;
  store?: SessionStore;
  turn?: WriteTurn;
}

interface Write {
  checkLease: (checkStop?: () => Promise<void>) => Promise<void>;
  previous: Checkpoint;
}

function sameTurn(a: WriteTurn, b: WriteTurn) {
  return (
    a.turnStartedAt === b.turnStartedAt &&
    a.resumeId === b.resumeId &&
    (!(a.messageId && b.messageId) || a.messageId === b.messageId)
  );
}

// Only a Stop confirmation or a different inbound message can supersede an
// unresolved turn. A callback with a newer local timestamp is not a new prompt.
function supersedes(turn?: WriteTurn, prior?: WriteTurn) {
  if (turn?.confirmation) {
    return (
      !prior ||
      (turn.turnStartedAt >= prior.turnStartedAt && !prior.confirmation)
    );
  }
  return (
    turn?.messageId &&
    turn.messageId !== prior?.messageId &&
    (!prior || turn.turnStartedAt > prior.turnStartedAt)
  );
}

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function uncertain(activityId: string) {
  // SDK errors can contain the full input, including an account-linking URL.
  return Object.assign(
    new AdapterError(
      "Linear activity delivery is uncertain. Reconcile it before retrying.",
      "linear",
      "LINEAR_ACTIVITY_UNCERTAIN"
    ),
    { activityId }
  );
}

/** All session activities, including delayed thoughts, share the same short lease. */
export class SessionWriter {
  // Standalone adapter calls made without Chat have no shared state or timer.
  private local: Checkpoint = {};
  private readonly options: WriterOptions;

  constructor(options: WriterOptions) {
    this.options = options;
  }

  get signal(): AbortSignal | undefined {
    return this.options.signal;
  }

  async checkStop(): Promise<void> {
    const { signal, turn, store } = this.options;
    signal?.throwIfAborted();
    if (store && turn && !turn.confirmation) {
      const cutoff = await readStop(store);
      if (cutoff !== null && turn.turnStartedAt <= cutoff) {
        throw new StaleTurnError();
      }
    }
    signal?.throwIfAborted();
  }

  private async save(checkLease: Write["checkLease"], value: Checkpoint) {
    const { store } = this.options;
    if (!store) {
      this.local = value;
      return;
    }
    await checkLease();
    await store.state.set(store.key, value, SESSION_TTL_MS);
  }

  private async rollback(write: Write, id: string) {
    try {
      await this.save(write.checkLease, write.previous);
    } catch (error) {
      const { store } = this.options;
      if (!store) {
        throw error;
      }
      // The lease was lost before submission or after definite rejection.
      // Leave proof for the next owner, never overwrite its checkpoint.
      await store.state.set(
        `${store.key}:unsent:${id}`,
        write.previous,
        SESSION_TTL_MS
      );
    }
  }

  private async locked<T>(run: (write: Write) => Promise<T>): Promise<T> {
    const { store, signal, client, sessionId } = this.options;
    signal?.throwIfAborted();
    if (!store) {
      return await run({
        previous: this.local,
        checkLease: async (checkStop) => {
          await checkStop?.();
        },
      });
    }
    return await withWriteLock(
      store,
      signal,
      this.options.logger,
      async (checkLease) => {
        await this.checkStop();
        let record = (await store.state.get<Checkpoint>(store.key)) ?? {};
        // A failed takeover can restore an older, still unconfirmed send. Check
        // that send too before treating its prospective checkpoint as delivered.
        while (record.submitting) {
          const unsent = await store.state.get<Checkpoint>(
            `${store.key}:unsent:${record.submitting.id}`
          );
          if (!unsent) {
            break;
          }
          await this.save(checkLease, unsent);
          record = unsent;
        }
        // A fresh prompt retires the original sender even if Linear confirms
        // the earlier write now, or a timer already reconciled it.
        const attempt = record.submitting ?? record.recovered;
        const sender = attempt?.sender ?? record.turn;
        const superseded =
          attempt &&
          !record.submitting?.fallback &&
          supersedes(this.options.turn, sender);
        if (superseded && sender) {
          record = { ...record, yieldedAt: sender.turnStartedAt };
        }
        const { submitting, ...previous } = record;
        if (submitting) {
          // A timeout, crashed worker or lost lease isn't proof of rejection.
          // A caller-provided UUID is a lookup key, not an idempotency guarantee.
          const activity = await client
            .agentActivity(submitting.id)
            .catch(() => null);
          if (
            !activity ||
            activity.id !== submitting.id ||
            activity.agentSessionId !== sessionId ||
            activity.content.type !== submitting.type ||
            activity.userId !== store.botUserId
          ) {
            // Never replay the uncertain submission. A speculative thought
            // must not block explicit work, nor an old turn a fresh prompt.
            // Retain the staged record for rollback if the new send fails.
            if (submitting.fallback || superseded) {
              return await run({ previous: record, checkLease });
            }
            // This invocation hasn't sent anything. Don't let it adopt a
            // different request's activity ID during application recovery.
            throw new AdapterError(
              "A previous Linear activity is still unconfirmed",
              "linear",
              "LINEAR_ACTIVITY_UNCERTAIN"
            );
          }
          // A timer can reconcile delivery without sending anything itself.
          // Keep the replay guard until another write commits, not just for
          // the invocation that happened to perform the lookup.
          if (!submitting.fallback) {
            previous.recovered = { hash: submitting.hash, sender };
          }
          await this.save(checkLease, previous);
        }
        return await run({ previous, checkLease });
      }
    );
  }

  private forTurn(
    previous: Checkpoint,
    operation: "progress" | "ordinary" | "resume" = "progress"
  ): Checkpoint {
    const { turn } = this.options;
    const { turn: last, yieldedAt, acknowledged } = previous;
    if (operation === "resume") {
      if (
        !turn?.resumeId ||
        turn.resumeId !== previous.questionId ||
        turn.turnStartedAt !== last?.turnStartedAt
      ) {
        throw new StaleTurnError();
      }
      return { acknowledged, yieldedAt, turn };
    }
    if (
      turn &&
      (!last ||
        turn.turnStartedAt > last.turnStartedAt ||
        (turn.confirmation && turn.turnStartedAt === last.turnStartedAt))
    ) {
      return { acknowledged, yieldedAt, turn };
    }
    if (previous.questionId) {
      throw new StaleTurnError();
    }
    if (turn && last && !sameTurn(turn, last)) {
      // Chat allows independent overlapping replies. An older answer may still
      // finish, but it must not replace a newer plan or reopen a yielded turn.
      const independentReply =
        operation === "ordinary" &&
        !turn.resumeId &&
        !turn.confirmation &&
        (yieldedAt === undefined || turn.turnStartedAt > yieldedAt);
      if (!independentReply) {
        throw new StaleTurnError();
      }
    }
    return previous;
  }

  async send(activity: Activity): Promise<AgentActivityPayload> {
    return await this.locked(
      async (write) =>
        await this.submit(
          write,
          this.forTurn(write.previous, "ordinary"),
          activity
        )
    );
  }

  async ask(input: Activity): Promise<string> {
    return await this.locked(async (write) => {
      const id = randomUUID();
      const result = await this.submit(
        write,
        this.forTurn(write.previous),
        input,
        { id }
      );
      // The SDK's agentActivity getter does another request and can throw when
      // the mutation was accepted without an ID. Don't treat that as rejection.
      if (!result.agentActivityId) {
        throw uncertain(id);
      }
      return result.agentActivityId;
    });
  }

  async resume(): Promise<void> {
    await this.locked(async (write) => {
      await this.submit(
        write,
        this.forTurn(write.previous, "resume"),
        thought()
      );
    });
    await this.checkStop();
  }

  async acknowledge(
    deadline: number,
    loadSession: () => Promise<AgentSession>
  ): Promise<void> {
    await this.locked(async (write) => {
      if (write.previous.acknowledged || Date.now() >= deadline) {
        return;
      }
      const session = await loadSession();
      if (
        session.archivedAt ||
        session.endedAt ||
        session.externalLink ||
        session.externalLinks.length ||
        (session.status !== AgentSessionStatus.Pending &&
          session.status !== AgentSessionStatus.Active)
      ) {
        return;
      }
      // A plan alone can make a pending session active. It isn't an activity.
      if (session.status === AgentSessionStatus.Active) {
        const { nodes } = await session.activities({ first: 2 });
        if (
          nodes.length > 1 ||
          nodes.some(({ content }) => content.type !== AgentActivityType.Prompt)
        ) {
          return;
        }
      }
      await this.submit(write, this.forTurn(write.previous), thought(), {
        fallbackDeadline: deadline,
      });
    });
  }

  async update(
    task: TaskUpdateChunk,
    operation: "ordinary" | "progress",
    seed: Step[] = []
  ): Promise<void> {
    const step = taskStep(task);
    const activity = taskActivity(task);
    await this.locked(async (write) => {
      const next = this.forTurn(write.previous, operation);
      const { turn } = this.options;
      if (turn && next.turn && !sameTurn(turn, next.turn)) {
        // An overlapping ordinary stream can still finish, without replacing
        // the newer turn's checklist with its own task snapshot.
        await this.submit(write, next, activity);
        return;
      }
      // Rebuild under the lease, not from a stream-local map that another
      // producer may already have superseded. Map.set preserves insertion order.
      const tasks = new Map(
        (next.steps ?? seed).map((item) => [item.id, item])
      );
      const prior = tasks.get(step.id);
      const activityHash = hash(activity);
      tasks.set(step.id, { ...step, activityHash });
      const updated = { ...next, steps: [...tasks.values()] };
      if (activityHash !== prior?.activityHash) {
        await this.submit(write, updated, activity);
        return;
      }
      if (prior.status !== step.status || prior.content !== step.content) {
        await this.save(write.checkLease, updated);
      }
      await this.replacePlan(write, updated);
    });
  }

  private async submit(
    write: Write,
    next: Checkpoint,
    input: Activity,
    {
      fallbackDeadline,
      id = randomUUID(),
    }: { fallbackDeadline?: number; id?: string } = {}
  ): Promise<AgentActivityPayload> {
    const { client, sessionId, store } = this.options;
    const { checkLease } = write;
    const type = input.content.type as AgentActivityType;
    const submitting = {
      id,
      type,
      hash: hash([this.options.turn, input]),
      sender: this.options.turn,
      fallback: fallbackDeadline !== undefined,
    };
    if (write.previous.recovered?.hash === submitting.hash) {
      throw new AdapterError("Linear already received this activity", "linear");
    }
    const after: Checkpoint = {
      ...next,
      recovered: undefined,
      submitting: undefined,
      acknowledged: true,
      inError: type === AgentActivityType.Error,
    };
    if (type === AgentActivityType.Elicitation) {
      after.questionId = id;
      after.yieldedAt = next.turn?.turnStartedAt;
    }
    if (after.inError) {
      after.planHash = undefined;
    }
    try {
      // Stage the prospective checkpoint before submission. No other writer may
      // use it until the activity is confirmed or positively reconciled.
      if (store) {
        await this.save(checkLease, { ...after, submitting });
      }
      await checkLease(() => this.checkStop());
      this.signal?.throwIfAborted();
      if (fallbackDeadline !== undefined && Date.now() >= fallbackDeadline) {
        throw new StaleTurnError();
      }
    } catch (error) {
      await this.rollback(write, id);
      throw error;
    }
    let result: AgentActivityPayload;
    try {
      result = await client.createAgentActivity({
        agentSessionId: sessionId,
        ...input,
        ...(store && { id }),
      });
    } catch (error) {
      if (!store) {
        // Preserve SDK errors on legacy standalone calls without an intent ID.
        throw error;
      }
      const rejection = activityRejection(error);
      if (!rejection) {
        throw uncertain(id);
      }
      await this.rollback(write, id);
      throw rejection;
    }
    if (!result.success) {
      await this.rollback(write, id);
      throw new AdapterError(
        `Failed to create Linear agent activity for session ${sessionId}`,
        "linear",
        "LINEAR_ACTIVITY_REJECTED"
      );
    }
    if (after.questionId) {
      after.questionId = result.agentActivityId ?? id;
    }
    try {
      await this.save(checkLease, after);
    } catch {
      throw uncertain(id);
    }
    this.options.onActivity?.();
    await this.replacePlan(write, after, type);
    return result;
  }

  private async replacePlan(
    { checkLease }: Write,
    next: Checkpoint,
    confirmed?: AgentActivityType
  ): Promise<void> {
    const { client, sessionId, logger, plans } = this.options;
    // Linear clears the plan on error and accepts but ignores replacements
    // until the next activity (including a response or an elicitation).
    if (!(plans && next.steps) || next.inError) {
      return;
    }
    const plan = next.steps.map(({ content, status }) => ({ content, status }));
    const planHash = hash(plan);
    if (next.planHash === planHash) {
      return;
    }
    try {
      await checkLease(() => this.checkStop());
      this.signal?.throwIfAborted();
      const result = await client.updateAgentSession(sessionId, { plan });
      if (result.success) {
        await this.save(checkLease, { ...next, planHash });
        return;
      }
    } catch (error) {
      if (error instanceof StaleTurnError || this.signal?.aborted) {
        // Stop still interrupts progress, but cannot undo a delivered question
        // or answer. Let the app record its ID even if we skip the preview.
        if (
          confirmed === AgentActivityType.Elicitation ||
          confirmed === AgentActivityType.Response
        ) {
          return;
        }
        throw error;
      }
      // A preview failure doesn't undo a confirmed activity. Leave the plan dirty.
    }
    logger.warn("Failed to replace the Linear session plan", { sessionId });
  }
}
