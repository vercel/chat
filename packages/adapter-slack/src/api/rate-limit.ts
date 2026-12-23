import { createHash } from "node:crypto";
import type { SlackFetch } from "../fetch";

const DEFAULT_API_URL = "https://slack.com/api/";
const SLACK_METHOD_PATTERN = /^[a-zA-Z][a-zA-Z0-9.]{1,79}$/u;
const BEARER_PREFIX_PATTERN = /^bearer\s+/iu;
const AGENTS_SESSIONS_SET_STATUS = "agents.sessions.setStatus";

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
  AGENTS_SESSIONS_SET_STATUS,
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
  generation: number;
  reservedBy: symbol | undefined;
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
  | { readonly action: "proceed"; readonly generation: number }
  | {
      readonly action: "probe";
      readonly generation: number;
      readonly release: () => void;
    }
  | {
      readonly action: "reject";
      readonly remainingMs: number;
      readonly retryAfterSeconds: number;
    };

export interface SlackRateLimitDecision {
  readonly generation: number;
  readonly release: () => void;
  readonly retry: boolean;
  readonly until: number;
  readonly waitMs: number;
}

export type SlackRateLimitRecheckResult =
  | { readonly action: "proceed"; readonly generation: number }
  | {
      readonly action: "reject";
      readonly remainingMs: number;
      readonly retryAfterSeconds: number;
    };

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
      bypassCooldown?: boolean | (() => boolean | Promise<boolean>);
      signal?: AbortSignal;
    }
  ): Promise<SlackRateLimitGateResult>;
  /**
   * Recheck whether an active cooldown was extended while a retry slept.
   * Returns `"reject"` if another response extended the cooldown beyond
   * `expectedUntil` (or `Date.now()` when omitted).
   */
  beforeRetry(
    method: string,
    tokenScope: string,
    options?: { expectedUntil?: number }
  ): SlackRateLimitRecheckResult;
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
      bypassCooldown?: boolean;
    }
  ): SlackRateLimitDecision;
  /**
   * Clear any active cooldown for `(method, tokenScope)` after a successful
   * response, ignoring stale in-flight successes from before a newer cooldown
   * was recorded when `generation` is provided.
   */
  onSuccess(
    method: string,
    tokenScope: string,
    options?: { generation?: number }
  ): void;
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

function normalizeTokenScope(tokenScope: string): string {
  return tokenScope.replace(BEARER_PREFIX_PATTERN, "").trim();
}

const noop = () => {
  // No reservation to release.
};

function releaseEntryReservation(
  entry: RateLimitCooldown,
  owner: symbol
): void {
  if (entry.reservedBy === owner) {
    entry.reservedBy = undefined;
  }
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
  let nextGeneration = 0;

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
    reserveOwner: symbol | undefined,
    now: number
  ): RateLimitCooldown | undefined {
    const boundedMs = Math.min(maxCooldownMs, retryAfterMs);
    if (boundedMs <= 0) {
      return undefined;
    }
    const until = now + boundedMs;
    const existing = cooldowns.get(key);
    if (existing !== undefined && existing.until > now) {
      if (until > existing.until) {
        existing.until = until;
        nextGeneration += 1;
        existing.generation = nextGeneration;
      }
      if (reserveOwner !== undefined) {
        existing.reservedBy = reserveOwner;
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
    nextGeneration += 1;
    const next: RateLimitCooldown = {
      generation: nextGeneration,
      reservedBy: reserveOwner,
      until,
    };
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
    if (existing.reservedBy !== undefined) {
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
    retryAfterMs: number,
    bypassCooldown: boolean
  ): boolean {
    if (attempt >= MAX_SLACK_RATE_LIMIT_RETRIES) {
      return false;
    }
    if (bypassCooldown) {
      return retryAfterMs <= maxRetryAfterMs;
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
        return { action: "proceed", generation: nextGeneration };
      }
      const active = cooldowns.get(key);
      if (active === undefined) {
        return { action: "proceed", generation: nextGeneration };
      }
      const initialRemainingMs = active.until - Date.now();
      if (initialRemainingMs <= 0) {
        cooldowns.delete(key);
        return { action: "proceed", generation: nextGeneration };
      }
      const signal = callOptions?.signal;
      signal?.throwIfAborted();
      const bypassOption = callOptions?.bypassCooldown;
      const bypass =
        typeof bypassOption === "function"
          ? await bypassOption()
          : Boolean(bypassOption);
      signal?.throwIfAborted();
      const current = cooldowns.get(key);
      const remainingMs =
        current === undefined ? 0 : current.until - Date.now();
      if (current === undefined || remainingMs <= 0) {
        if (current !== undefined) {
          cooldowns.delete(key);
        }
        return { action: "proceed", generation: nextGeneration };
      }
      if (bypass) {
        return { action: "proceed", generation: current.generation };
      }
      const allowRecovery = callOptions?.allowRecovery ?? true;
      if (
        !allowRecovery ||
        NO_COOLDOWN_RECOVERY_METHODS.has(method) ||
        current.reservedBy !== undefined ||
        remainingMs > maxReadRetryAfterMs
      ) {
        return {
          action: "reject",
          remainingMs,
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1_000)),
        };
      }
      const owner = Symbol("probe");
      const expectedUntil = current.until;
      current.reservedBy = owner;
      try {
        await waitUntilTimestamp(expectedUntil, signal);
      } catch (error) {
        releaseEntryReservation(current, owner);
        throw error;
      }
      // Recheck after sleeping in case another concurrent 429 extended the
      // cooldown past our wait window.
      const latest = cooldowns.get(key);
      if (latest !== undefined) {
        const postSleepRemainingMs = latest.until - Date.now();
        if (latest.until > expectedUntil && postSleepRemainingMs > 0) {
          releaseEntryReservation(latest, owner);
          return {
            action: "reject",
            remainingMs: postSleepRemainingMs,
            retryAfterSeconds: Math.max(
              1,
              Math.ceil(postSleepRemainingMs / 1_000)
            ),
          };
        }
      }
      return {
        action: "probe",
        generation: latest?.generation ?? current.generation,
        release: () => {
          releaseEntryReservation(current, owner);
          if (latest !== undefined && latest !== current) {
            releaseEntryReservation(latest, owner);
          }
        },
      };
    },

    beforeRetry(method, tokenScope, callOptions) {
      const key = keyFor(method, tokenScope);
      if (key === undefined) {
        return { action: "proceed", generation: nextGeneration };
      }
      const active = cooldowns.get(key);
      if (active === undefined) {
        return { action: "proceed", generation: nextGeneration };
      }
      const remainingMs = active.until - Date.now();
      const extended =
        callOptions?.expectedUntil === undefined
          ? remainingMs > 0
          : active.until > callOptions.expectedUntil && remainingMs > 0;
      if (extended) {
        return {
          action: "reject",
          remainingMs,
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1_000)),
        };
      }
      return { action: "proceed", generation: active.generation };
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
      const bypassCooldown = callOptions?.bypassCooldown ?? false;
      const key = keyFor(method, tokenScope);
      const willRetry =
        allowRetry &&
        canRetryRateLimit(method, attempt, retryAfterMs, bypassCooldown) &&
        (bypassCooldown || shouldRetrySharedCooldown(key, retryAfterMs, now));
      const owner = willRetry && !bypassCooldown ? Symbol("retry") : undefined;
      const stored =
        key === undefined
          ? undefined
          : recordCooldown(key, retryAfterMs, owner, now);
      const waitMs =
        bypassCooldown || stored === undefined
          ? retryAfterMs
          : Math.max(retryAfterMs, stored.until - now);
      return {
        generation: stored?.generation ?? nextGeneration,
        release:
          stored === undefined || owner === undefined
            ? noop
            : () => {
                releaseEntryReservation(stored, owner);
              },
        retry: willRetry,
        until: bypassCooldown
          ? now + retryAfterMs
          : (stored?.until ?? now + waitMs),
        waitMs,
      };
    },

    onSuccess(method, tokenScope, callOptions) {
      const key = keyFor(method, tokenScope);
      if (key === undefined) {
        return;
      }
      const existing = cooldowns.get(key);
      if (existing === undefined) {
        return;
      }
      if (
        callOptions?.generation !== undefined &&
        existing.generation > callOptions.generation
      ) {
        return;
      }
      cooldowns.delete(key);
    },
  };
}

/**
 * Determine whether an `agents.sessions.setStatus` request carries a terminal
 * lifecycle transition (`"active"` or `"suspended"`, i.e. not `"processing"`),
 * which must not be discarded locally by a prior cooldown so completed sessions
 * do not stay stuck in `"processing"`.
 */
export function isTerminalAgentSessionStatus(
  method: string,
  status: unknown
): boolean {
  return (
    method === AGENTS_SESSIONS_SET_STATUS &&
    typeof status === "string" &&
    status.length > 0 &&
    status !== "processing"
  );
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
    const callerSignals = collectCallerSignals(target, init);
    const combinedSignal = combineSignals(callerSignals);
    let attempt = 0;
    let callGeneration = 0;
    let releaseReservation = noop;
    let terminalSessionStatus: boolean | undefined;

    const resolveTerminalSessionStatus = async (): Promise<boolean> => {
      if (terminalSessionStatus !== undefined) {
        return terminalSessionStatus;
      }
      terminalSessionStatus =
        method === AGENTS_SESSIONS_SET_STATUS
          ? await shouldBypassCooldownForRequest(
              method,
              target,
              init,
              combinedSignal?.signal,
              timeoutMs
            )
          : false;
      return terminalSessionStatus;
    };

    try {
      if (method !== undefined && tokenScope !== undefined) {
        const gate = await tracker.beforeCall(method, tokenScope, {
          bypassCooldown:
            method === AGENTS_SESSIONS_SET_STATUS
              ? resolveTerminalSessionStatus
              : false,
          signal: combinedSignal?.signal,
        });
        if (gate.action === "reject") {
          return syntheticRateLimitedResponse(gate.retryAfterSeconds);
        }
        callGeneration = gate.generation;
        if (gate.action === "probe") {
          attempt = MAX_SLACK_RATE_LIMIT_RETRIES;
          releaseReservation = gate.release;
        }
      }

      const canReplayRequest = isBodyReplayable(target, init);

      for (; ; attempt += 1) {
        let response: Response;
        try {
          response = await fetchWithDeadline(
            rawFetch,
            target,
            init,
            callerSignals,
            timeoutMs
          );
        } catch (error) {
          releaseReservation();
          throw error;
        }

        if (response.status !== 429) {
          releaseReservation();
          if (response.ok && method !== undefined && tokenScope !== undefined) {
            tracker.onSuccess(method, tokenScope, {
              generation: callGeneration,
            });
          }
          return response;
        }

        releaseReservation();
        releaseReservation = noop;
        const isTerminal =
          canReplayRequest && method === AGENTS_SESSIONS_SET_STATUS
            ? await resolveTerminalSessionStatus()
            : false;
        const retryAfterMs = parseSlackRetryAfterMs(
          response.headers.get("retry-after")
        );
        const decision =
          method === undefined
            ? {
                generation: callGeneration,
                release: noop,
                retry:
                  canReplayRequest &&
                  attempt < MAX_SLACK_RATE_LIMIT_RETRIES &&
                  retryAfterMs <=
                    (options.maxRetryAfterMs ??
                      DEFAULT_SLACK_MAX_RETRY_AFTER_MS),
                until: Date.now() + retryAfterMs,
                waitMs: retryAfterMs,
              }
            : tracker.onRateLimit(method, tokenScope ?? "", retryAfterMs, {
                allowRetry: canReplayRequest,
                attempt,
                bypassCooldown: isTerminal,
              });

        if (decision.retry) {
          callGeneration = decision.generation;
          releaseReservation = decision.release;
          await response.body?.cancel();
          if (!isTerminal && method !== undefined && tokenScope !== undefined) {
            const afterCancel = tracker.beforeRetry(method, tokenScope, {
              expectedUntil: decision.until,
            });
            if (afterCancel.action === "reject") {
              releaseReservation();
              return syntheticRateLimitedResponse(
                afterCancel.retryAfterSeconds
              );
            }
            callGeneration = afterCancel.generation;
          }
          try {
            await waitUntilTimestamp(decision.until, combinedSignal?.signal);
          } catch (error) {
            releaseReservation();
            throw error;
          }
          if (!isTerminal && method !== undefined && tokenScope !== undefined) {
            const recheck = tracker.beforeRetry(method, tokenScope, {
              expectedUntil: decision.until,
            });
            if (recheck.action === "reject") {
              releaseReservation();
              return syntheticRateLimitedResponse(recheck.retryAfterSeconds);
            }
            callGeneration = recheck.generation;
          }
          continue;
        }

        return normalizeRateLimitedResponse(response);
      }
    } finally {
      combinedSignal?.cleanup();
    }
  };
}

function isBodyReplayable(
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1]
): boolean {
  const initBody = init?.body;
  if (initBody !== undefined && initBody !== null) {
    if (
      typeof ReadableStream !== "undefined" &&
      initBody instanceof ReadableStream
    ) {
      return false;
    }
    if (typeof initBody === "object") {
      if (
        "getReader" in initBody &&
        typeof (initBody as { getReader?: unknown }).getReader === "function"
      ) {
        return false;
      }
      if (
        Symbol.asyncIterator in initBody &&
        typeof (initBody as { [Symbol.asyncIterator]?: unknown })[
          Symbol.asyncIterator
        ] === "function"
      ) {
        return false;
      }
    }
    return true;
  }
  if (target instanceof Request) {
    // Request bodies are one-shot ReadableStreams; avoid cloning so streaming
    // uploads are never buffered in memory and init.body = null inherits safely.
    return target.body === null;
  }
  return true;
}

function parseUrl(input: string): URL | null {
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

function normalizeApiBaseUrl(apiUrl: string): string {
  const parsed = parseUrl(apiUrl);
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
  const url = parseUrl(target instanceof Request ? target.url : String(target));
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

async function shouldBypassCooldownForRequest(
  method: string | undefined,
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<boolean> {
  if (method !== AGENTS_SESSIONS_SET_STATUS) {
    return false;
  }
  const status = await extractStatusField(target, init, signal, timeoutMs);
  return isTerminalAgentSessionStatus(method, status);
}

const MAX_STATUS_INSPECT_BYTES = 64 * 1024;
const MULTIPART_BOUNDARY_PATTERN = /boundary=(?:"([^"]+)"|([^;\s]+))/iu;
const MULTIPART_STATUS_FIELD_PATTERN =
  /^content-disposition:[^\r\n]*\bname=(?:"status"|status)(?![^\r\n]*\bfilename=)/imu;
const TRAILING_LINE_BREAK_PATTERN = /\r?\n$/u;

function extractContentType(
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1]
): string | undefined {
  const headers = new Headers(
    init?.headers ?? (target instanceof Request ? target.headers : undefined)
  );
  return headers.get("content-type") ?? undefined;
}

function decodeBodyBytes(
  bytes: Uint8Array,
  maxBytes: number
): string | undefined {
  if (bytes.byteLength > maxBytes) {
    return undefined;
  }
  const view =
    typeof SharedArrayBuffer !== "undefined" &&
    bytes.buffer instanceof SharedArrayBuffer
      ? bytes.slice()
      : bytes;
  return new TextDecoder().decode(view);
}

async function extractStatusField(
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<string | undefined> {
  const body = init?.body;
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const value = body.get("status");
    return typeof value === "string" ? value : undefined;
  }
  if (body instanceof URLSearchParams) {
    return body.get("status") ?? undefined;
  }
  const contentType = extractContentType(target, init);
  if (typeof body === "string") {
    return parseStatusFromString(body, contentType);
  }
  if (body instanceof ArrayBuffer) {
    const text = decodeBodyBytes(
      new Uint8Array(body),
      MAX_STATUS_INSPECT_BYTES
    );
    return text === undefined
      ? undefined
      : parseStatusFromString(text, contentType);
  }
  if (ArrayBuffer.isView(body)) {
    const text = decodeBodyBytes(
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      MAX_STATUS_INSPECT_BYTES
    );
    return text === undefined
      ? undefined
      : parseStatusFromString(text, contentType);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    if (body.size > MAX_STATUS_INSPECT_BYTES) {
      return undefined;
    }
    signal?.throwIfAborted();
    const text = await readStreamTextWithDeadline(
      body.stream(),
      signal,
      timeoutMs,
      MAX_STATUS_INSPECT_BYTES
    );
    return text === undefined
      ? undefined
      : parseStatusFromString(text, contentType ?? (body.type || undefined));
  }
  if (target instanceof Request && !target.bodyUsed) {
    signal?.throwIfAborted();
    const clone = target.clone();
    if (clone.body === null) {
      return undefined;
    }
    const text = await readStreamTextWithDeadline(
      clone.body,
      signal,
      timeoutMs,
      MAX_STATUS_INSPECT_BYTES
    );
    return text === undefined
      ? undefined
      : parseStatusFromString(text, contentType);
  }
  return undefined;
}

async function readStreamTextWithDeadline(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  maxBytes: number
): Promise<string | undefined> {
  if (signal?.aborted) {
    // Do not await cancelling one branch of a Request.clone() tee: it cannot
    // settle until the original Request body is also consumed or cancelled.
    stream.cancel(signal.reason).catch(noop);
    throw signal.reason;
  }
  const reader = stream.getReader();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onCallerAbort = () => {
    controller.abort(signal?.reason);
  };
  const onAbort = () => {
    reader.cancel(controller.signal.reason).catch(noop);
  };

  signal?.addEventListener("abort", onCallerAbort, { once: true });
  controller.signal.addEventListener("abort", onAbort, { once: true });
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(
        new DOMException("The Slack API request timed out.", "TimeoutError")
      );
    }, timeoutMs);
    timer.unref?.();
  }

  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (controller.signal.aborted) {
        throw controller.signal.reason;
      }
      if (done) {
        text += decoder.decode();
        return text;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        // Fire-and-forget cancellation of the cloned tee branch so the caller
        // does not deadlock waiting for the original Request to be consumed.
        reader.cancel().catch(noop);
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    if (controller.signal.aborted) {
      throw controller.signal.reason;
    }
    return undefined;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    signal?.removeEventListener("abort", onCallerAbort);
    controller.signal.removeEventListener("abort", onAbort);
  }
}

function parseStatusFromString(
  body: string,
  contentType?: string
): string | undefined {
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (contentType?.toLowerCase().includes("multipart/form-data")) {
    return parseStatusFromMultipart(body, contentType);
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { status?: unknown };
      return typeof parsed.status === "string" ? parsed.status : undefined;
    } catch {
      return undefined;
    }
  }
  return new URLSearchParams(trimmed).get("status") ?? undefined;
}

function parseStatusFromMultipart(
  body: string,
  contentType: string
): string | undefined {
  const match = MULTIPART_BOUNDARY_PATTERN.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) {
    return undefined;
  }
  const delimiter = `--${boundary}`;
  const parts = body.split(delimiter);
  for (const part of parts) {
    if (part.startsWith("--")) {
      continue;
    }
    const crlfIndex = part.indexOf("\r\n\r\n");
    const lfIndex = crlfIndex === -1 ? part.indexOf("\n\n") : -1;
    const sepIndex = crlfIndex !== -1 ? crlfIndex : lfIndex;
    const sepLen = crlfIndex !== -1 ? 4 : 2;
    if (sepIndex === -1) {
      continue;
    }
    const partHeaders = part.slice(0, sepIndex);
    if (!MULTIPART_STATUS_FIELD_PATTERN.test(partHeaders)) {
      continue;
    }
    const rawValue = part.slice(sepIndex + sepLen);
    return rawValue.replace(TRAILING_LINE_BREAK_PATTERN, "");
  }
  return undefined;
}

function collectCallerSignals(
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1]
): AbortSignal[] {
  const signals: AbortSignal[] = [];
  if (init?.signal !== undefined && init.signal !== null) {
    signals.push(init.signal);
  }
  if (
    target instanceof Request &&
    target.signal !== undefined &&
    !signals.includes(target.signal)
  ) {
    signals.push(target.signal);
  }
  return signals;
}

function combineSignals(
  signals: readonly AbortSignal[]
): { readonly cleanup: () => void; readonly signal: AbortSignal } | undefined {
  if (signals.length === 0) {
    return undefined;
  }
  if (signals.length === 1) {
    return { cleanup: noop, signal: signals[0] as AbortSignal };
  }
  const controller = new AbortController();
  const listeners: Array<() => void> = [];
  const cleanup = () => {
    for (const remove of listeners) {
      remove();
    }
    listeners.length = 0;
  };
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      cleanup();
      return { cleanup: noop, signal: controller.signal };
    }
    const onAbort = () => {
      cleanup();
      controller.abort(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    listeners.push(() => {
      signal.removeEventListener("abort", onAbort);
    });
  }
  return { cleanup, signal: controller.signal };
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

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Execute `rawFetch` while keeping the timeout and all caller `AbortSignal`s
 * active until the response body finishes reading, errors, or is cancelled.
 */
async function fetchWithDeadline(
  rawFetch: SlackFetch,
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
  callerSignals: readonly AbortSignal[],
  timeoutMs: number
): Promise<Response> {
  if (timeoutMs <= 0 && callerSignals.length === 0) {
    return rawFetch(target, init);
  }

  const controller = new AbortController();
  const removeListeners: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    for (const remove of removeListeners) {
      remove();
    }
    removeListeners.length = 0;
  };

  for (const callerSignal of callerSignals) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
      break;
    }
    const onAbort = () => {
      controller.abort(callerSignal.reason);
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });
    removeListeners.push(() => {
      callerSignal.removeEventListener("abort", onAbort);
    });
  }

  if (controller.signal.aborted) {
    cleanup();
    throw controller.signal.reason;
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(
        new DOMException("The Slack API request timed out.", "TimeoutError")
      );
    }, timeoutMs);
    timer.unref?.();
  }

  let response: Response;
  try {
    response = await rawFetch(target, { ...init, signal: controller.signal });
  } catch (error) {
    cleanup();
    throw error;
  }

  if (
    response.body === null ||
    response.body.locked ||
    NULL_BODY_STATUSES.has(response.status)
  ) {
    cleanup();
    return response;
  }

  const reader = response.body.getReader();
  let streamClosed = false;

  const wrappedBody = new ReadableStream<Uint8Array>({
    start(streamController) {
      const onSignalAbort = () => {
        if (streamClosed) {
          return;
        }
        streamClosed = true;
        const reason = controller.signal.reason;
        cleanup();
        reader.cancel(reason).catch(noop);
        try {
          streamController.error(reason);
        } catch {
          // Stream already closed or errored.
        }
      };

      if (controller.signal.aborted) {
        onSignalAbort();
        return;
      }

      controller.signal.addEventListener("abort", onSignalAbort, {
        once: true,
      });
      removeListeners.push(() => {
        controller.signal.removeEventListener("abort", onSignalAbort);
      });
    },
    async pull(streamController) {
      try {
        const { done, value } = await reader.read();
        if (streamClosed) {
          return;
        }
        if (done) {
          streamClosed = true;
          cleanup();
          streamController.close();
          return;
        }
        streamController.enqueue(value);
      } catch (error) {
        if (!streamClosed) {
          streamClosed = true;
          cleanup();
          streamController.error(error);
        }
      }
    },
    async cancel(reason) {
      streamClosed = true;
      cleanup();
      await reader.cancel(reason).catch(noop);
    },
  });

  return new Response(wrappedBody, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

export async function waitUntilTimestamp(
  untilMs: number,
  signal?: AbortSignal
): Promise<void> {
  while (true) {
    const remainingMs = untilMs - Date.now();
    if (remainingMs <= 0) {
      signal?.throwIfAborted();
      return;
    }
    await waitWithSignal(remainingMs, signal);
  }
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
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
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
