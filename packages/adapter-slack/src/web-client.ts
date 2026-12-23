import {
  ErrorCode,
  type WebAPICallResult,
  type WebAPIRateLimitedError,
  WebClient,
  WebClientEvent,
  type WebClientOptions,
} from "@slack/web-api";
import {
  isTerminalAgentSessionStatus,
  type SlackRateLimitTracker,
  waitUntilTimestamp,
} from "./api/rate-limit";

function cloneWebClientOptions(
  options: WebClientOptions | undefined
): WebClientOptions {
  if (!options) {
    return {};
  }
  return {
    ...options,
    ...(options.headers ? { headers: { ...options.headers } } : {}),
  };
}

function createRateLimitedError(
  retryAfterSeconds: number
): WebAPIRateLimitedError {
  return Object.assign(
    new Error(
      `A rate-limit has been reached, you may retry this request in ${retryAfterSeconds} seconds`
    ),
    {
      code: ErrorCode.RateLimitedError,
      retryAfter: retryAfterSeconds,
    }
  ) as WebAPIRateLimitedError;
}

function isRateLimitedError(error: unknown): error is WebAPIRateLimitedError {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as { code?: unknown; retryAfter?: unknown };
  return (
    candidate.code === ErrorCode.RateLimitedError &&
    typeof candidate.retryAfter === "number" &&
    Number.isFinite(candidate.retryAfter) &&
    candidate.retryAfter >= 0
  );
}

const DEFAULT_MAX_REQUEST_CONCURRENCY = 100;

class ConcurrencyGate {
  private active = 0;
  private readonly maxConcurrency: number;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrency: number | undefined) {
    this.maxConcurrency =
      maxConcurrency !== undefined &&
      Number.isFinite(maxConcurrency) &&
      maxConcurrency >= 1
        ? Math.floor(maxConcurrency)
        : DEFAULT_MAX_REQUEST_CONCURRENCY;
  }

  acquire(): Promise<{ release: () => void; waited: boolean }> {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve({
        release: this.createRelease(),
        waited: false,
      });
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        resolve({
          release: this.createRelease(),
          waited: true,
        });
      });
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next !== undefined) {
        next();
      } else {
        this.active -= 1;
      }
    };
  }
}

/**
 * `WebClient` subclass that routes transient status writes and workspace-scoped
 * read methods through companion `rejectRateLimitedCalls: true` clients
 * coordinated by a shared `SlackRateLimitTracker`.
 *
 * This prevents HTTP 429s on status or read methods from pausing the primary
 * `WebClient`'s `requestQueue` (which would stall `chat.postMessage` and
 * streaming across all channels and workspaces) and suppresses concurrent retry
 * storms per method and installation.
 *
 * - Workspace-scoped reads keep the caller's configured `retryConfig` for
 *   non-429 transient failures (such as HTTP 503 or socket resets) while
 *   aborting HTTP 429 immediately via `rejectRateLimitedCalls: true`.
 * - Transient status writes use `retryConfig: { retries: 0 }` so disposable
 *   typing updates never stall delivery; terminal `agents.sessions.setStatus`
 *   lifecycle transitions (such as `"active"` or `"suspended"`) bypass local
 *   cooldown suppression and keep a single bounded 429 retry so completed
 *   sessions are not left in `"processing"`.
 * - Companion concurrency gates mirror `maxRequestConcurrency` so queued calls
 *   recheck active cooldowns before dispatching to Slack.
 * - Per-channel write methods (such as `chat.postMessage`, `chat.update`, and
 *   `chat.delete`) continue through `super.apiCall` unchanged.
 */
export class CoordinatedSlackWebClient extends WebClient {
  private readonly allowRateLimitRetry: boolean;
  private readonly rateLimitTracker: SlackRateLimitTracker;
  private readonly readClient: WebClient;
  private readonly readGate: ConcurrencyGate;
  private readonly statusClient: WebClient;
  private readonly statusGate: ConcurrencyGate;

  constructor(
    token: string | undefined,
    options: WebClientOptions | undefined,
    rateLimitTracker: SlackRateLimitTracker
  ) {
    const baseOptions = cloneWebClientOptions(options);
    super(token, baseOptions);
    this.rateLimitTracker = rateLimitTracker;
    this.allowRateLimitRetry =
      !options?.rejectRateLimitedCalls && options?.retryConfig?.retries !== 0;
    this.readGate = new ConcurrencyGate(options?.maxRequestConcurrency);
    this.statusGate = new ConcurrencyGate(options?.maxRequestConcurrency);

    // Preserves caller retryConfig for non-429 failures while aborting 429s
    // immediately so the primary client's requestQueue is never paused.
    this.readClient = new WebClient(token, {
      ...cloneWebClientOptions(options),
      rejectRateLimitedCalls: true,
    });
    // Disposable status writes fail fast on all errors and never stall replies.
    this.statusClient = new WebClient(token, {
      ...cloneWebClientOptions(options),
      rejectRateLimitedCalls: true,
      retryConfig: { retries: 0 },
    });

    const forwardRateLimited = (
      retryAfter: number,
      context?: Record<string, unknown>
    ) => {
      this.emit(WebClientEvent.RATE_LIMITED, retryAfter, context);
    };
    this.readClient.on(WebClientEvent.RATE_LIMITED, forwardRateLimited);
    this.statusClient.on(WebClientEvent.RATE_LIMITED, forwardRateLimited);
  }

  override async apiCall(
    method: string,
    options: Record<string, unknown> = {}
  ): Promise<WebAPICallResult> {
    if (!this.rateLimitTracker.isSharedCooldownMethod(method)) {
      return super.apiCall(method, options);
    }

    const tokenScope =
      typeof options.token === "string" && options.token.length > 0
        ? options.token
        : (this.token ?? "");
    const isTransientStatus =
      this.rateLimitTracker.isTransientStatusMethod(method);
    const bypassCooldown = isTerminalAgentSessionStatus(method, options.status);
    // Terminal agents.sessions.setStatus transitions ("active", "suspended")
    // use readClient so caller retryConfig still recovers transient 5xx/socket
    // errors while 429s still abort immediately without pausing the main queue.
    const useStatusClient = isTransientStatus && !bypassCooldown;
    const targetClient = useStatusClient ? this.statusClient : this.readClient;
    const targetGate = useStatusClient ? this.statusGate : this.readGate;
    const allowRetry = this.allowRateLimitRetry;
    let attempt = 0;
    let callGeneration = 0;
    let expectedUntil: number | undefined;
    let releaseReservation = () => {
      // No reservation to release.
    };

    const gate = await this.rateLimitTracker.beforeCall(method, tokenScope, {
      allowRecovery: allowRetry,
      bypassCooldown,
    });
    if (gate.action === "reject") {
      throw createRateLimitedError(gate.retryAfterSeconds);
    }
    callGeneration = gate.generation;
    if (gate.action === "probe") {
      attempt = 1;
      releaseReservation = gate.release;
    }

    while (true) {
      const slot = await targetGate.acquire();
      let slotReleased = false;
      const releaseSlot = () => {
        if (!slotReleased) {
          slotReleased = true;
          slot.release();
        }
      };

      try {
        if (slot.waited && !bypassCooldown) {
          const recheck = this.rateLimitTracker.beforeRetry(
            method,
            tokenScope,
            expectedUntil === undefined ? undefined : { expectedUntil }
          );
          if (recheck.action === "reject") {
            releaseSlot();
            if (attempt > 0) {
              releaseReservation();
              throw createRateLimitedError(recheck.retryAfterSeconds);
            }
            const queuedGate = await this.rateLimitTracker.beforeCall(
              method,
              tokenScope,
              {
                allowRecovery: allowRetry,
                bypassCooldown,
              }
            );
            if (queuedGate.action === "reject") {
              throw createRateLimitedError(queuedGate.retryAfterSeconds);
            }
            callGeneration = queuedGate.generation;
            if (queuedGate.action === "probe") {
              attempt = 1;
              releaseReservation = queuedGate.release;
            }
            continue;
          }
          callGeneration = recheck.generation;
        }

        let result: WebAPICallResult;
        try {
          result = await targetClient.apiCall(method, options);
        } catch (error) {
          releaseReservation();
          releaseReservation = () => {
            // Reservation released.
          };
          if (!isRateLimitedError(error)) {
            releaseSlot();
            throw error;
          }
          const retryAfterMs = Math.max(
            0,
            Math.round(error.retryAfter * 1_000)
          );
          const decision = this.rateLimitTracker.onRateLimit(
            method,
            tokenScope,
            retryAfterMs,
            { allowRetry, attempt, bypassCooldown }
          );
          // Record the cooldown before releasing the concurrency slot so the
          // next queued caller sees it immediately instead of dispatching.
          releaseSlot();
          if (!decision.retry) {
            throw error;
          }
          callGeneration = decision.generation;
          expectedUntil = decision.until;
          releaseReservation = decision.release;
          try {
            await waitUntilTimestamp(decision.until);
          } catch (waitError) {
            releaseReservation();
            throw waitError;
          }
          if (!bypassCooldown) {
            const postSleep = this.rateLimitTracker.beforeRetry(
              method,
              tokenScope,
              { expectedUntil: decision.until }
            );
            if (postSleep.action === "reject") {
              releaseReservation();
              throw createRateLimitedError(postSleep.retryAfterSeconds);
            }
            callGeneration = postSleep.generation;
          }
          attempt += 1;
          continue;
        }

        releaseReservation();
        this.rateLimitTracker.onSuccess(method, tokenScope, {
          generation: callGeneration,
        });
        releaseSlot();
        return result;
      } finally {
        releaseSlot();
      }
    }
  }
}
