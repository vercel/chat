import {
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  ValidationError,
} from "@chat-adapter/shared";
import {
  AgentActivitySignal,
  AgentActivityType,
  type LinearClient,
  LinearError,
  LinearErrorType,
  RatelimitedLinearError,
} from "@linear/sdk";
import type { TaskUpdateChunk } from "chat";
import type { LinearSessionQuestion } from "./types";

export type Activity = Omit<
  Parameters<LinearClient["createAgentActivity"]>[0],
  "agentSessionId" | "id"
>;

const USER_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const HTTPS_ORIGIN = /^https:\/\/[^/@?#\\\s]+\/?$/i;

export function normalizeAuthOrigin(value: string): string {
  if (!(nonblank(value) && HTTPS_ORIGIN.test(value) && URL.canParse(value))) {
    throw new ValidationError(
      "linear",
      "authOrigins must contain only HTTPS origins without credentials, paths, queries, or fragments"
    );
  }
  return new URL(value).origin;
}

const CONNECT_FAILURES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Only return an error when we know no activity was created. Don't expose SDK variables. */
export function activityRejection(error: unknown) {
  const raw = error instanceof LinearError ? error.raw : error;
  const cause = raw instanceof Error ? (raw.cause ?? raw) : undefined;
  if (
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    typeof cause.code === "string" &&
    CONNECT_FAILURES.has(cause.code)
  ) {
    return new NetworkError("linear", "Could not connect to Linear");
  }
  if (!(error instanceof LinearError)) {
    return;
  }
  // A nested field error or partial result can follow a successful mutation.
  // A known rejection at the root can return { agentActivityCreate: null }.
  const { data, errors } = error;
  if (
    // SDK 76 classifies most HTTP 4xx responses, even timeouts, as auth failures.
    error.status === 408 ||
    error.status === 499 ||
    (data &&
      !(
        typeof data === "object" &&
        "agentActivityCreate" in data &&
        data.agentActivityCreate === null
      )) ||
    errors?.some(
      ({ path, type }) => (path?.length ?? 0) > 1 || type !== error.type
    )
  ) {
    return;
  }
  switch (error.type) {
    case LinearErrorType.Ratelimited:
    case LinearErrorType.UsageLimitExceeded: {
      const header = error.raw?.response?.headers?.get("retry-after");
      let seconds =
        error instanceof RatelimitedLinearError ? error.retryAfter : undefined;
      if (seconds === undefined && header?.trim()) {
        seconds = Number(header);
      }
      return new AdapterRateLimitError(
        "linear",
        seconds !== undefined && Number.isFinite(seconds) && seconds >= 0
          ? seconds
          : undefined
      );
    }
    case LinearErrorType.AuthenticationError:
      return new AuthenticationError("linear");
    case LinearErrorType.FeatureNotAccessible:
    case LinearErrorType.Forbidden:
      return new PermissionError("linear", "create an agent activity");
    case LinearErrorType.InvalidInput:
    case LinearErrorType.UserError:
    case LinearErrorType.GraphqlError:
      return new ValidationError(
        "linear",
        "Linear rejected the agent activity"
      );
    default:
      return;
  }
}

function nonblank(value: unknown, max = 250_000): value is string {
  return (
    typeof value === "string" && value.length <= max && value.trim() !== ""
  );
}

export function thought(body = "Thinking..."): Activity {
  return {
    content: { type: AgentActivityType.Thought, body },
    ephemeral: true,
  };
}

// Send only the documented fields. The SDK types both JSON objects as `any`.
export function questionActivity(
  question: LinearSessionQuestion,
  origins: readonly string[]
): Activity {
  if (!nonblank(question?.body)) {
    throw new ValidationError("linear", "A question needs a non-empty body");
  }
  const content = { type: AgentActivityType.Elicitation, body: question.body };
  switch (question.kind) {
    case "plain":
      return { content };
    case "select": {
      if (
        !(Array.isArray(question.options) && question.options.length) ||
        question.options.length > 100
      ) {
        throw new ValidationError(
          "linear",
          "Provide between 1 and 100 choices"
        );
      }
      const seen = new Set<string>();
      const options = question.options.map((option) => {
        if (
          !nonblank(option?.value, 256) ||
          seen.has(option.value.trim()) ||
          (option.label !== undefined && !nonblank(option.label, 256))
        ) {
          throw new ValidationError(
            "linear",
            "Provide distinct, non-empty choice values and valid labels"
          );
        }
        seen.add(option.value.trim());
        return {
          value: option.value,
          ...(option.label && { label: option.label }),
        };
      });
      return {
        content,
        signal: AgentActivitySignal.Select,
        signalMetadata: { options },
      };
    }
    case "auth": {
      const { url, userId, providerName } = question;
      if (
        !(nonblank(userId) && USER_ID.test(userId)) ||
        (providerName !== undefined && !nonblank(providerName))
      ) {
        throw new ValidationError(
          "linear",
          "Provide a Linear user UUID and a valid provider name"
        );
      }
      const link = nonblank(url) && URL.canParse(url) ? new URL(url) : null;
      if (
        !link ||
        link.protocol !== "https:" ||
        link.username ||
        link.password ||
        !origins.includes(link.origin)
      ) {
        // Never include the URL or its one-time state in errors.
        throw new ValidationError(
          "linear",
          "Use an HTTPS URL from an origin listed in authOrigins"
        );
      }
      return {
        content,
        signal: AgentActivitySignal.Auth,
        signalMetadata: {
          url: link.href,
          userId,
          ...(providerName && { providerName }),
        },
      };
    }
    default:
      throw new ValidationError("linear", "Unknown Linear question kind");
  }
}

const statuses = {
  pending: "pending",
  in_progress: "inProgress",
  complete: "completed",
  error: "canceled",
} as const satisfies Record<TaskUpdateChunk["status"], string>;

export function taskStep(task: TaskUpdateChunk) {
  if (
    task?.type !== "task_update" ||
    !nonblank(task.id) ||
    !nonblank(task.title) ||
    !Object.hasOwn(statuses, task.status)
  ) {
    throw new ValidationError(
      "linear",
      "Expected a task with a non-empty ID, title, and valid status"
    );
  }
  return {
    id: task.id,
    content: task.status === "error" ? `Failed: ${task.title}` : task.title,
    status: statuses[task.status],
  };
}

export function seedSteps(tasks: readonly TaskUpdateChunk[] = []) {
  const steps = tasks.map(taskStep);
  if (new Set(steps.map(({ id }) => id)).size !== steps.length) {
    throw new ValidationError(
      "linear",
      "Task IDs must be unique in initialTasks"
    );
  }
  return steps;
}

export function taskActivity(task: TaskUpdateChunk): Activity {
  if (task.status === "error") {
    return {
      content: {
        type: AgentActivityType.Error,
        body: [task.title, task.output].filter(Boolean).join("\n"),
      },
    };
  }
  return {
    content: {
      type: AgentActivityType.Action,
      action: task.title,
      parameter: "",
      result: task.output,
    },
    ephemeral: task.status !== "complete",
  };
}

/** Progress streams and restored threads can have a job signal that Chat doesn't see. */
export async function* abortableStream<T>(
  chunks: AsyncIterable<T>,
  signal: AbortSignal
): AsyncGenerator<T> {
  signal.throwIfAborted();
  const iterator = chunks[Symbol.asyncIterator]();
  let onAbort: (() => void) | undefined;
  try {
    while (true) {
      signal.throwIfAborted();
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const chunk = await Promise.race([iterator.next(), aborted]);
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      signal.throwIfAborted();
      if (chunk.done) {
        return;
      }
      yield chunk.value;
    }
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    // An async generator can defer return() until its pending next() settles.
    if (signal.aborted) {
      iterator.return?.().catch(() => undefined);
    } else {
      await iterator.return?.();
    }
  }
}
