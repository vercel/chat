import { createHash } from "node:crypto";
import type { SlackFetch } from "../fetch";

const DEFAULT_API_URL = "https://slack.com/api/";
const SLACK_METHOD_PATTERN = /^[a-zA-Z][a-zA-Z0-9.]{1,79}$/u;

export const DEFAULT_SLACK_API_TIMEOUT_MS = 15_000;
export const DEFAULT_SLACK_MAX_RETRY_AFTER_MS = 10_000;
export const DEFAULT_SLACK_MAX_READ_RETRY_AFTER_MS = 3_000;
const DEFAULT_SLACK_RETRY_AFTER_MS = 1_000;
const DEFAULT_SLACK_MAX_COOLDOWN_MS = 60 * 60 * 1_000;
const DEFAULT_SLACK_MAX_COOLDOWN_ENTRIES = 256;
const MAX_SLACK_RATE_LIMIT_RETRIES = 1;

/**
 * Transient typing/status endpoints that must never retry on HTTP 429 because
 * waiting on a status indicator stalls reply delivery.
 */
export const SLACK_TRANSIENT_STATUS_METHODS: ReadonlySet<string> = new Set([
  "assistant.threads.setStatus",
  "agents.sessions.setStatus",
]);

const NO_COOLDOWN_RECOVERY_METHODS: ReadonlySet<string> = new Set([
  ...SLACK_TRANSIENT_STATUS_METHODS,
  "chat.getPermalink",
]);

/**
 * Workspace-scoped read and transient status methods that share per-method,
 * per-installation HTTP 429 cooldowns to prevent concurrent retry storms.
 *
 * Per-channel write methods (such as `chat.postMessage` and `chat.update`) are
 * intentionally excluded because Slack rate-limits them per channel.
 */
export const SLACK_SHARED_COOLDOWN_METHODS: ReadonlySet<string> = new Set([
  "conversations.info",
  "conversations.replies",
  "conversations.history",
  "conversations.list",
  "users.info",
  "chat.getPermalink",
  ...SLACK_TRANSIENT_STATUS_METHODS,
]);

interface RateLimitCooldown {
  retryReserved: boolean;
  until: number;
}

export interface SlackRateLimitTrackerOptions {
  /** Maximum cooldown duration stored from a single 429 response, in milliseconds. Defaults to 3,600,000 (1 hour). */
  maxCooldownMs?: number;
  /** Maximum number of active `(method, token)` entries retained in memory. Defaults to 256. */
  maxEntries?: number;
  /** Maximum `Retry-After` delay (ms) to wait for a single recovery probe on shared read methods. Defaults to 3,000. */
  maxReadRetryAfterMs?: number;
  /** Maximum `Retry-After` delay (ms) to wait before retrying non-shared methods such as `chat.postMessage`. Defaults to 10,000. */
  maxRetryAfterMs?: number;
}

export type SlackRateLimitGateResult =
  | { readonly action: "proceed" }
  | { readonly action: "probe"; readonly release: () => void }
  | {
      readonly action: "reject";
      readonly remainingMs: number;
      readonly retryAfterSeconds: number;
    };

export interface SlackRateLimitDecision {
  readonly release: () => void;
  readonly retry: boolean;
  readonly waitMs: number;
}

export interface SlackRateLimitTracker {
  /**
   * Check whether a call should proceed, wait as the single recovery probe, or
   * fail fast during an active per-method, per-installation cooldown.
   */
  beforeCall(
    method: string,
    tokenScope: string,
    options?: {
      allowRecovery?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<SlackRateLimitGateResult>;
  /** Clear all tracked cooldowns. */
  clear(): void;
  /** True when the Slack method participates in shared per-installation cooldowns. */
  isSharedCooldownMethod(method: string): boolean;
  /** True when the Slack method is a transient status write that must fail fast without retrying. */
  isTransientStatusMethod(method: string): boolean;
  /**
   * Record an HTTP 429 response and decide whether the caller should sleep and
   * retry once.
   */
  onRateLimit(
    method: string,
    tokenScope: string,
    retryAfterMs: number,
    options?: {
      allowRetry?: boolean;
      attempt?: number;
    }
  ): SlackRateLimitDecision;
  /** Clear any active cooldown for `(method, tokenScope)` after a non-429 response. */
  onSuccess(method: string, tokenScope: string): void;
}

export interface SlackApiFetchOptions {
  /** Base URL for Slack Web API calls used to extract method names. Defaults to `"https://slack.com/api/"`. */
  apiUrl?: string;
  /** Underlying fetch implementation. Defaults to `globalThis.fetch` at request time. */
  fetch?: SlackFetch;
  /** Maximum `Retry-After` delay (ms) to wait for a single recovery probe on shared read methods. Defaults to 3,000. */
  maxReadRetryAfterMs?: number;
  /** Maximum `Retry-After` delay (ms) to wait before retrying non-shared methods. Defaults to 10,000. */
  maxRetryAfterMs?: number;
  /**
   * Shared cooldown tracker. Pass the same tracker to multiple fetch wrappers
   * (for example, standard 15s requests and 60s file uploads) so they share
   * per-method, per-installation cooldown state.
   */
  rateLimitTracker?: SlackRateLimitTracker;
  /** Per-request timeout in milliseconds. Defaults to 15,000. Pass 0 to disable. */
  timeoutMs?: number;
}

/**
 * Parse a Slack `Retry-After` header (whole/fractional seconds or HTTP-date)
 * into milliseconds, falling back to `defaultMs` when absent or unreadable.
 */
export function parseSlackRetryAfterMs(
  header: string | null | undefined,
  defaultMs = DEFAULT_SLACK_RETRY_AFTER_MS
): number {
  if (header === null || header === undefined || header.trim() === "") {
    return defaultMs;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1_000));
  }
  const atMs = Date.parse(header);
  if (Number.isFinite(atMs)) {
    return Math.max(0, atMs - Date.now());
  }
  return defaultMs;
}

/**
 * Parse a Slack `Retry-After` header into whole seconds, or `undefined` when
 * absent or unreadable.
 */
export function parseSlackRetryAfterSeconds(
  header: string | null | undefined
): number | undefined {
  if (header === null || header === undefined || header.trim() === "") {
    return undefined;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds);
  }
  const atMs = Date.parse(header);
  if (Number.isFinite(atMs)) {
    return Math.max(0, Math.ceil((atMs - Date.now()) / 1_000));
  }
  return undefined;
}

const BEARER_PREFIX_PATTERN = /^bearer\s+/iu;

function normalizeTokenScope(tokenScope: string): string {
  return tokenScope.replace(BEARER_PREFIX_PATTERN, "").trim();
}

/**
 * Create a per-method, per-installation HTTP 429 cooldown tracker for Slack Web
 * API calls. Tokens are hashed with SHA-256 before being stored as map keys.
 */
export function createSlackRateLimitTracker(
  options: SlackRateLimitTrackerOptions = {}
): SlackRateLimitTracker {
  const maxReadRetryAfterMs = Math.max(
    0,
    options.maxReadRetryAfterMs ?? DEFAULT_SLACK_MAX_READ_RETRY_AFTER_MS
  );
  const maxRetryAfterMs = Math.max(
    0,
    options.maxRetryAfterMs ?? DEFAULT_SLACK_MAX_RETRY_AFTER_MS
  );
  const maxCooldownMs = Math.max(
    0,
    options.maxCooldownMs ?? DEFAULT_SLACK_MAX_COOLDOWN_MS
  );
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? DEFAULT_SLACK_MAX_COOLDOWN_ENTRIES)
  );
  const cooldowns = new Map<string, RateLimitCooldown>();

  function keyFor(method: string, tokenScope: string): string | undefined {
    const normalized = normalizeTokenScope(tokenScope);
    if (!(SLACK_SHARED_COOLDOWN_METHODS.has(method) && normalized.length > 0)) {
      return undefined;
    }
    return `${method}:${createHash("sha256").update(normalized).digest("hex")}`;
  }

  function recordCooldown(
    key: string,
    retryAfterMs: number,
    retryReserved: boolean,
    now: number
  ): RateLimitCooldown | undefined {
    const boundedMs = Math.min(maxCooldownMs, retryAfterMs);
    if (boundedMs <= 0) {
      return undefined;
    }
    const until = now + boundedMs;
    const existing = cooldowns.get(key);
    if (existing !== undefined && existing.until >= until) {
      if (retryReserved) {
        existing.retryReserved = true;
      }
      return existing;
    }
    if (existing === undefined && cooldowns.size >= maxEntries) {
      for (const [entryKey, entry] of cooldowns) {
        if (entry.until <= now) {
          cooldowns.delete(entryKey);
        }
      }
      if (cooldowns.size >= maxEntries) {
        const oldest = cooldowns.keys().next().value;
        if (oldest !== undefined) {
          cooldowns.delete(oldest);
        }
      }
    }
    const next: RateLimitCooldown = { retryReserved, until };
    cooldowns.set(key, next);
    return next;
  }

  function shouldRetrySharedCooldown(
    key: string | undefined,
    retryAfterMs: number,
    now: number
  ): boolean {
    if (key === undefined) {
      return true;
    }
    const existing = cooldowns.get(key);
    if (existing === undefined || existing.until <= now) {
      return true;
    }
    if (existing.retryReserved) {
      return false;
    }
    const effectiveUntil = Math.max(
      existing.until,
      now + Math.min(maxCooldownMs, retryAfterMs)
    );
    return effectiveUntil - now <= maxReadRetryAfterMs;
  }

  function canRetryRateLimit(
    method: string,
    attempt: number,
    retryAfterMs: number
  ): boolean {
    if (attempt >= MAX_SLACK_RATE_LIMIT_RETRIES) {
      return false;
    }
    if (SLACK_TRANSIENT_STATUS_METHODS.has(method)) {
      return false;
    }
    const maxWaitMs = SLACK_SHARED_COOLDOWN_METHODS.has(method)
      ? maxReadRetryAfterMs
      : maxRetryAfterMs;
    return retryAfterMs <= maxWaitMs;
  }

  return {
    async beforeCall(method, tokenScope, callOptions) {
      const key = keyFor(method, tokenScope);
      if (key === undefined) {
        return { action: "proceed" };
      }
      const active = cooldowns.get(key);
      if (active === undefined) {
        return { action: "proceed" };
      }
      const remainingMs = active.until - Date.now();
      if (remainingMs <= 0) {
        cooldowns.delete(key);
        return { action: "proceed" };
      }
      const signal = callOptions?.signal;
      signal?.throwIfAborted();
      const allowRecovery = callOptions?.allowRecovery ?? true;
      if (
        !allowRecovery ||
        NO_COOLDOWN_RECOVERY_METHODS.has(method) ||
        active.retryReserved ||
        remainingMs > maxReadRetryAfterMs
      ) {
        return {
          action: "reject",
          remainingMs,
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1_000)),
        };
      }
      active.retryReserved = true;
      try {
        await waitWithSignal(remainingMs, signal);
      } catch (error) {
        active.retryReserved = false;
        throw error;
      }
      return {
        action: "probe",
        release: () => {
          active.retryReserved = false;
        },
      };
    },

    clear() {
      cooldowns.clear();
    },

    isSharedCooldownMethod(method) {
      return SLACK_SHARED_COOLDOWN_METHODS.has(method);
    },

    isTransientStatusMethod(method) {
      return SLACK_TRANSIENT_STATUS_METHODS.has(method);
    },

    onRateLimit(method, tokenScope, retryAfterMs, callOptions) {
      const now = Date.now();
      const attempt = callOptions?.attempt ?? 0;
      const allowRetry = callOptions?.allowRetry ?? true;
      const key = keyFor(method, tokenScope);
      const willRetry =
        allowRetry &&
        canRetryRateLimit(method, attempt, retryAfterMs) &&
        shouldRetrySharedCooldown(key, retryAfterMs, now);
      const stored =
        key === undefined
          ? undefined
          : recordCooldown(key, retryAfterMs, willRetry, now);
      const waitMs =
        stored === undefined
          ? retryAfterMs
          : Math.max(retryAfterMs, stored.until - now);
      return {
        release:
          stored === undefined
            ? noop
            : () => {
                stored.retryReserved = false;
              },
        retry: willRetry,
        waitMs,
      };
    },

    onSuccess(method, tokenScope) {
      const key = keyFor(method, tokenScope);
      if (key !== undefined) {
        cooldowns.delete(key);
      }
    },
  };
}

/**
 * Wrap a `fetch` implementation with Slack Web API timeouts, bounded 429
 * retries, fail-fast status writes, and shared per-method, per-installation
 * read cooldowns.
 */
export function createSlackApiFetch(
  options: SlackApiFetchOptions = {}
): SlackFetch {
  const apiBaseUrl = normalizeApiBaseUrl(options.apiUrl ?? DEFAULT_API_URL);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SLACK_API_TIMEOUT_MS;
  const tracker =
    options.rateLimitTracker ??
    createSlackRateLimitTracker({
      maxReadRetryAfterMs: options.maxReadRetryAfterMs,
      maxRetryAfterMs: options.maxRetryAfterMs,
    });
  const baseFetch = options.fetch;

  return async (target, init) => {
    const rawFetch = baseFetch ?? globalThis.fetch;
    const method = extractSlackMethod(target, apiBaseUrl);
    const tokenScope = extractAuthorizationScope(target, init);
    const signal = init?.signal ?? undefined;
    let attempt = 0;
    let releaseProbe = noop;

    if (method !== undefined && tokenScope !== undefined) {
      const gate = await tracker.beforeCall(method, tokenScope, { signal });
      if (gate.action === "reject") {
        return syntheticRateLimitedResponse(gate.retryAfterSeconds);
      }
      if (gate.action === "probe") {
        attempt = MAX_SLACK_RATE_LIMIT_RETRIES;
        releaseProbe = gate.release;
      }
    }

    for (; ; attempt += 1) {
      let response: Response;
      try {
        response =
          timeoutMs > 0
            ? await fetchWithTimeout(rawFetch, target, init, timeoutMs)
            : await rawFetch(target, init);
      } catch (error) {
        releaseProbe();
        throw error;
      }

      if (response.status !== 429) {
        if (method !== undefined && tokenScope !== undefined) {
          tracker.onSuccess(method, tokenScope);
        }
        return response;
      }

      releaseProbe();
      releaseProbe = noop;
      const retryAfterMs = parseSlackRetryAfterMs(
        response.headers.get("retry-after")
      );
      const decision =
        method === undefined
          ? {
              release: noop,
              retry:
                attempt < MAX_SLACK_RATE_LIMIT_RETRIES &&
                retryAfterMs <=
                  (options.maxRetryAfterMs ?? DEFAULT_SLACK_MAX_RETRY_AFTER_MS),
              waitMs: retryAfterMs,
            }
          : tracker.onRateLimit(method, tokenScope ?? "", retryAfterMs, {
              attempt,
            });

      if (decision.retry) {
        releaseProbe = noop;
        await response.body?.cancel();
        try {
          await waitWithSignal(decision.waitMs, signal);
        } catch (error) {
          decision.release();
          throw error;
        }
        continue;
      }

      return normalizeRateLimitedResponse(response);
    }
  };
}

const noop = () => {
  // No reservation to release.
};

function normalizeApiBaseUrl(apiUrl: string): string {
  const parsed = URL.parse(apiUrl);
  if (parsed === null) {
    return apiUrl.endsWith("/") ? apiUrl : `${apiUrl}/`;
  }
  const href = `${parsed.origin}${parsed.pathname}`;
  return href.endsWith("/") ? href : `${href}/`;
}

function extractSlackMethod(
  target: Parameters<SlackFetch>[0],
  apiBaseUrl: string
): string | undefined {
  const url = URL.parse(
    target instanceof Request ? target.url : String(target)
  );
  if (url === null) {
    return undefined;
  }
  const href = `${url.origin}${url.pathname}`;
  if (!href.startsWith(apiBaseUrl)) {
    return undefined;
  }
  const method = href.slice(apiBaseUrl.length);
  return SLACK_METHOD_PATTERN.test(method) ? method : undefined;
}

function extractAuthorizationScope(
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1]
): string | undefined {
  const headers = new Headers(
    init?.headers ?? (target instanceof Request ? target.headers : undefined)
  );
  const authorization = headers.get("authorization");
  if (authorization === null || authorization.length === 0) {
    return undefined;
  }
  return authorization;
}

function syntheticRateLimitedResponse(retryAfterSeconds: number): Response {
  return Response.json(
    { error: "ratelimited", ok: false },
    { headers: { "retry-after": String(retryAfterSeconds) }, status: 429 }
  );
}

async function normalizeRateLimitedResponse(
  response: Response
): Promise<Response> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("json")) {
    return response;
  }
  await response.body?.cancel();
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("content-type");
  return Response.json(
    { error: "ratelimited", ok: false },
    { headers, status: 429 }
  );
}

async function fetchWithTimeout(
  rawFetch: SlackFetch,
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = init?.signal ?? undefined;
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException("The Slack API request timed out.", "TimeoutError")
    );
  }, timeoutMs);
  timer.unref?.();
  try {
    return await rawFetch(target, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

export function waitWithSignal(
  ms: number,
  signal?: AbortSignal
): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
