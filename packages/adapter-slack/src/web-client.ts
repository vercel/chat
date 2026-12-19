import {
  ErrorCode,
  type WebAPICallResult,
  type WebAPIRateLimitedError,
  WebClient,
  WebClientEvent,
  type WebClientOptions,
} from "@slack/web-api";
import { type SlackRateLimitTracker, waitWithSignal } from "./api/rate-limit";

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

/**
 * `WebClient` subclass that routes transient status writes and workspace-scoped
 * read methods through a companion fail-fast client coordinated by a shared
 * `SlackRateLimitTracker`.
 *
 * This prevents HTTP 429s on status or read methods from pausing the primary
 * `WebClient`'s `requestQueue` (which would stall `chat.postMessage` and
 * streaming across all channels and workspaces) and suppresses concurrent retry
 * storms per method and installation.
 *
 * Per-channel write methods (such as `chat.postMessage`, `chat.update`, and
 * `chat.delete`) continue through `super.apiCall` unchanged.
 */
export class CoordinatedSlackWebClient extends WebClient {
  private readonly allowRateLimitRetry: boolean;
  private readonly failFastClient: WebClient;
  private readonly rateLimitTracker: SlackRateLimitTracker;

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
    this.failFastClient = new WebClient(token, {
      ...cloneWebClientOptions(options),
      rejectRateLimitedCalls: true,
      retryConfig: { retries: 0 },
    });
    this.failFastClient.on(
      WebClientEvent.RATE_LIMITED,
      (retryAfter, context) => {
        this.emit(WebClientEvent.RATE_LIMITED, retryAfter, context);
      }
    );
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
    const allowRetry = this.allowRateLimitRetry;
    let attempt = 0;
    let releaseProbe = () => {
      // No reservation to release.
    };

    const gate = await this.rateLimitTracker.beforeCall(method, tokenScope, {
      allowRecovery: allowRetry,
    });
    if (gate.action === "reject") {
      throw createRateLimitedError(gate.retryAfterSeconds);
    }
    if (gate.action === "probe") {
      attempt = 1;
      releaseProbe = gate.release;
    }

    for (; ; attempt += 1) {
      try {
        const result = await this.failFastClient.apiCall(method, options);
        this.rateLimitTracker.onSuccess(method, tokenScope);
        return result;
      } catch (error) {
        releaseProbe();
        releaseProbe = () => {
          // Reservation released.
        };
        if (!isRateLimitedError(error)) {
          throw error;
        }
        const retryAfterMs = Math.max(0, Math.round(error.retryAfter * 1_000));
        const decision = this.rateLimitTracker.onRateLimit(
          method,
          tokenScope,
          retryAfterMs,
          { allowRetry, attempt }
        );
        if (!decision.retry) {
          throw error;
        }
        releaseProbe = () => {
          // Reservation transferred to retry decision.
        };
        try {
          await waitWithSignal(decision.waitMs);
        } catch (waitError) {
          decision.release();
          throw waitError;
        }
      }
    }
  }
}
