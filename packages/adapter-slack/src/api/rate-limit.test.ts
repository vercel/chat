import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callSlackApi,
  createSlackApiFetch,
  createSlackRateLimitTracker,
  parseSlackRetryAfterMs,
} from "./index";

afterEach(() => {
  vi.useRealTimers();
});

describe("Slack API transport rate-limit and timeout handling", () => {
  it("never retries transient status writes on short 429s and suppresses follow-ups during cooldown", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(
        async () =>
          new Response("", { headers: { "retry-after": "2" }, status: 429 })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    for (const [method, firstStatus, secondStatus] of [
      ["assistant.threads.setStatus", "Working...", ""],
      ["agents.sessions.setStatus", "processing", "processing"],
    ] as const) {
      fetchMock.mockClear();
      await expect(
        callSlackApi(
          method,
          {
            channel_id: "C01",
            status: firstStatus,
            thread_ts: "1700000000.000001",
          },
          { fetch: wrapped, token: "xoxb-status" }
        )
      ).rejects.toMatchObject({
        name: "SlackApiError",
        retryAfter: 2,
        status: 429,
      });

      await expect(
        callSlackApi(
          method,
          {
            channel_id: "C01",
            status: secondStatus,
            thread_ts: "1700000000.000001",
          },
          { fetch: wrapped, token: "xoxb-status" }
        )
      ).rejects.toMatchObject({
        name: "SlackApiError",
        retryAfter: 2,
        status: 429,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    await vi.advanceTimersByTimeAsync(2_000);
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    await expect(
      callSlackApi(
        "assistant.threads.setStatus",
        {
          channel_id: "C01",
          status: "Working...",
          thread_ts: "1700000000.000001",
        },
        { fetch: wrapped, token: "xoxb-status" }
      )
    ).resolves.toEqual({ ok: true });
  });

  it("shares per-method read cooldowns, fails fast on 10s read 429s, and allows one recovery probe", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "10" }, status: 429 })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    await expect(
      callSlackApi(
        "conversations.replies",
        { channel: "C01", ts: "1700000000.000001" },
        { fetch: wrapped, token: "xoxb-read" }
      )
    ).rejects.toMatchObject({
      name: "SlackApiError",
      retryAfter: 10,
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    await expect(
      callSlackApi(
        "conversations.replies",
        { channel: "C02", ts: "1700000000.000002" },
        { fetch: wrapped, token: "xoxb-read" }
      )
    ).rejects.toMatchObject({
      name: "SlackApiError",
      retryAfter: 6,
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    fetchMock.mockResolvedValueOnce(Response.json({ messages: [], ok: true }));
    const recovery = callSlackApi(
      "conversations.replies",
      { channel: "C03", ts: "1700000000.000003" },
      { fetch: wrapped, token: "xoxb-read" }
    );
    const bystander = callSlackApi(
      "conversations.replies",
      { channel: "C04", ts: "1700000000.000004" },
      { fetch: wrapped, token: "xoxb-read" }
    );

    await expect(bystander).rejects.toMatchObject({
      name: "SlackApiError",
      retryAfter: 2,
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(recovery).resolves.toEqual({ messages: [], ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("isolates cooldowns across bot tokens, methods, and custom apiUrl without blocking chat.postMessage", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "15" }, status: 429 })
      )
      .mockResolvedValueOnce(Response.json({ ok: true, user: { id: "U01" } }))
      .mockResolvedValueOnce(
        Response.json({ channel: { id: "C01" }, ok: true })
      )
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "2" }, status: 429 })
      )
      .mockResolvedValueOnce(Response.json({ ok: true, ts: "1.0" }));
    const apiUrl = "https://sim.example/api";
    const wrapped = createSlackApiFetch({ apiUrl, fetch: fetchMock });

    await expect(
      callSlackApi(
        "conversations.info",
        { channel: "C01" },
        { apiUrl: `${apiUrl}/`, fetch: wrapped, token: "xoxb-workspace-a" }
      )
    ).rejects.toMatchObject({
      name: "SlackApiError",
      retryAfter: 15,
      status: 429,
    });

    await expect(
      callSlackApi(
        "users.info",
        { user: "U01" },
        { apiUrl: `${apiUrl}/`, fetch: wrapped, token: "xoxb-workspace-a" }
      )
    ).resolves.toEqual({ ok: true, user: { id: "U01" } });

    await expect(
      callSlackApi(
        "conversations.info",
        { channel: "C01" },
        { apiUrl: `${apiUrl}/`, fetch: wrapped, token: "xoxb-workspace-b" }
      )
    ).resolves.toEqual({ channel: { id: "C01" }, ok: true });

    const post = callSlackApi(
      "chat.postMessage",
      { channel: "C02", text: "hi" },
      { apiUrl: `${apiUrl}/`, fetch: wrapped, token: "xoxb-workspace-a" }
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(post).resolves.toEqual({ ok: true, ts: "1.0" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("does not queue concurrent retries during a short read cooldown or queue recovery for chat.getPermalink", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "2" }, status: 429 })
      )
      .mockResolvedValueOnce(Response.json({ ok: true, user: { id: "U01" } }))
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "10" }, status: 429 })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    const first = callSlackApi(
      "users.info",
      { user: "U01" },
      { fetch: wrapped, token: "xoxb-short" }
    );
    await vi.advanceTimersByTimeAsync(1);
    const second = callSlackApi(
      "users.info",
      { user: "U02" },
      { fetch: wrapped, token: "xoxb-short" }
    );

    await expect(second).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first).resolves.toEqual({ ok: true, user: { id: "U01" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(
      callSlackApi(
        "chat.getPermalink",
        { channel: "C01", message_ts: "1.0" },
        { fetch: wrapped, token: "xoxb-short" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    await vi.advanceTimersByTimeAsync(8_000);
    await expect(
      callSlackApi(
        "chat.getPermalink",
        { channel: "C01", message_ts: "2.0" },
        { fetch: wrapped, token: "xoxb-short" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps a longer cooldown and avoids retrying when a concurrent in-flight read returns a shorter 429", async () => {
    vi.useFakeTimers();
    let resolveSlow!: (response: Response) => void;
    const slowResponse = new Promise<Response>((resolve) => {
      resolveSlow = resolve;
    });
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(slowResponse)
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "30" }, status: 429 })
      )
      .mockResolvedValueOnce(
        Response.json({ channel: { id: "C03" }, ok: true })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    const slowCall = callSlackApi(
      "conversations.info",
      { channel: "C01" },
      { fetch: wrapped, token: "xoxb-race" }
    );
    const longCall = callSlackApi(
      "conversations.info",
      { channel: "C02" },
      { fetch: wrapped, token: "xoxb-race" }
    );

    await expect(longCall).rejects.toMatchObject({
      name: "SlackApiError",
      retryAfter: 30,
      status: 429,
    });
    resolveSlow(
      new Response("", { headers: { "retry-after": "2" }, status: 429 })
    );
    await expect(slowCall).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(28_000);
    const recovery = callSlackApi(
      "conversations.info",
      { channel: "C03" },
      { fetch: wrapped, token: "xoxb-race" }
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(recovery).resolves.toEqual({
      channel: { id: "C03" },
      ok: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("shares cooldowns across separate fetch wrappers that share one rateLimitTracker", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "10" }, status: 429 })
      );
    const rateLimitTracker = createSlackRateLimitTracker();
    const standardFetch = createSlackApiFetch({
      fetch: fetchMock,
      rateLimitTracker,
      timeoutMs: 15_000,
    });
    const slowFetch = createSlackApiFetch({
      fetch: fetchMock,
      rateLimitTracker,
      timeoutMs: 60_000,
    });

    await expect(
      callSlackApi(
        "users.info",
        { user: "U01" },
        { fetch: standardFetch, token: "xoxb-shared" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    await expect(
      callSlackApi(
        "users.info",
        { user: "U02" },
        { fetch: slowFetch, token: "xoxb-shared" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("enforces per-request timeouts and handles non-JSON 429 responses in callSlackApi", async () => {
    vi.useFakeTimers();
    const hangingFetch = vi.fn<typeof globalThis.fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          });
        })
    );
    const wrapped = createSlackApiFetch({
      fetch: hangingFetch,
      timeoutMs: 500,
    });

    const pending = callSlackApi(
      "chat.postMessage",
      { channel: "C01", text: "hi" },
      { fetch: wrapped, token: "xoxb-timeout" }
    );
    const assertion = expect(pending).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await vi.advanceTimersByTimeAsync(500);
    await assertion;

    const plain429 = vi.fn<typeof globalThis.fetch>().mockImplementation(
      async () =>
        new Response("rate limited", {
          headers: {
            "content-encoding": "gzip",
            "content-length": "12",
            "content-type": "text/plain",
            "retry-after": "12",
          },
          status: 429,
        })
    );
    const normalized = await createSlackApiFetch({
      fetch: plain429,
      timeoutMs: 0,
    })("https://slack.com/api/chat.postMessage", {
      headers: { authorization: "Bearer xoxb-plain" },
      method: "POST",
    });
    expect(normalized.status).toBe(429);
    expect(normalized.headers.get("content-type")).toContain(
      "application/json"
    );
    expect(normalized.headers.get("content-encoding")).toBeNull();
    expect(normalized.headers.get("retry-after")).toBe("12");
    await expect(normalized.json()).resolves.toEqual({
      error: "ratelimited",
      ok: false,
    });

    await expect(
      callSlackApi(
        "chat.postMessage",
        { channel: "C01", text: "hi" },
        { fetch: plain429, token: "xoxb-plain" }
      )
    ).rejects.toMatchObject({
      method: "chat.postMessage",
      name: "SlackApiError",
      response: { error: "ratelimited", ok: false },
      retryAfter: 12,
      status: 429,
    });
  });

  it("parses numeric and HTTP-date Retry-After headers", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T00:00:00.000Z"));

    expect(parseSlackRetryAfterMs("5")).toBe(5_000);
    expect(parseSlackRetryAfterMs("0")).toBe(0);
    expect(parseSlackRetryAfterMs("Sat, 19 Dec 2026 00:00:07 GMT")).toBe(7_000);
    expect(parseSlackRetryAfterMs(null)).toBe(1_000);
    expect(parseSlackRetryAfterMs("invalid", 2_500)).toBe(2_500);
  });

  it("does not clear a newer cooldown when a stale in-flight request succeeds or fails with 5xx", async () => {
    vi.useFakeTimers();
    let resolveStaleOk!: (response: Response) => void;
    let resolveStale500!: (response: Response) => void;
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveStaleOk = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveStale500 = resolve;
        })
      )
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "30" }, status: 429 })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    const staleOk = callSlackApi(
      "conversations.info",
      { channel: "C01" },
      { fetch: wrapped, token: "xoxb-stale" }
    );
    const stale500 = callSlackApi(
      "conversations.info",
      { channel: "C02" },
      { fetch: wrapped, token: "xoxb-stale" }
    );
    const rateLimited = callSlackApi(
      "conversations.info",
      { channel: "C03" },
      { fetch: wrapped, token: "xoxb-stale" }
    );

    await expect(rateLimited).rejects.toMatchObject({
      name: "SlackApiError",
      retryAfter: 30,
      status: 429,
    });

    resolveStaleOk(Response.json({ channel: { id: "C01" }, ok: true }));
    await expect(staleOk).resolves.toEqual({
      channel: { id: "C01" },
      ok: true,
    });

    resolveStale500(
      Response.json({ error: "internal_error", ok: false }, { status: 500 })
    );
    await expect(stale500).rejects.toMatchObject({
      name: "SlackApiError",
      status: 500,
    });

    // Cooldown must still block new callers without hitting Slack.
    await expect(
      callSlackApi(
        "conversations.info",
        { channel: "C04" },
        { fetch: wrapped, token: "xoxb-stale" }
      )
    ).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("rechecks extended cooldowns before dispatching a sleeping retry and preserves retry reservations", async () => {
    vi.useFakeTimers();
    let resolveExtended!: (response: Response) => void;
    let resolveThird!: (response: Response) => void;
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "1" }, status: 429 })
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveExtended = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveThird = resolve;
        })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    const first = callSlackApi(
      "users.info",
      { user: "U01" },
      { fetch: wrapped, token: "xoxb-extend" }
    );
    const second = callSlackApi(
      "users.info",
      { user: "U02" },
      { fetch: wrapped, token: "xoxb-extend" }
    );
    const third = callSlackApi(
      "users.info",
      { user: "U03" },
      { fetch: wrapped, token: "xoxb-extend" }
    );

    // Let first receive its 1s 429 and enter sleep; second extends cooldown to 30s.
    await vi.advanceTimersByTimeAsync(100);
    resolveExtended(
      new Response("", { headers: { "retry-after": "30" }, status: 429 })
    );
    await expect(second).rejects.toMatchObject({
      name: "SlackApiError",
      retryAfter: 30,
      status: 429,
    });

    // Third receives a 2s 429 while reservation is held: must NOT reserve a second retry.
    resolveThird(
      new Response("", { headers: { "retry-after": "2" }, status: 429 })
    );
    await expect(third).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });

    // When first wakes up after 1s, it must recheck and abort without a 4th fetch.
    const firstAssertion = expect(first).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await firstAssertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("preserves reservation when a concurrent 429 extends a short cooldown within the read window", async () => {
    vi.useFakeTimers();
    let resolveB!: (response: Response) => void;
    let resolveC!: (response: Response) => void;
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "1" }, status: 429 })
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveB = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveC = resolve;
        })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    const callA = callSlackApi(
      "conversations.replies",
      { channel: "C01", ts: "1.0" },
      { fetch: wrapped, token: "xoxb-preserve" }
    );
    const callB = callSlackApi(
      "conversations.replies",
      { channel: "C02", ts: "2.0" },
      { fetch: wrapped, token: "xoxb-preserve" }
    );
    const callC = callSlackApi(
      "conversations.replies",
      { channel: "C03", ts: "3.0" },
      { fetch: wrapped, token: "xoxb-preserve" }
    );

    await vi.advanceTimersByTimeAsync(50);
    // B extends cooldown from 1s to 2s, but A still owns the single reservation.
    resolveB(
      new Response("", { headers: { "retry-after": "2" }, status: 429 })
    );
    await expect(callB).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });

    // C returns 2s 429 and a new caller D arrives: both must be rejected because A still holds reservation.
    resolveC(
      new Response("", { headers: { "retry-after": "2" }, status: 429 })
    );
    await expect(callC).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });
    await expect(
      callSlackApi(
        "conversations.replies",
        { channel: "C04", ts: "4.0" },
        { fetch: wrapped, token: "xoxb-preserve" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    // A wakes at 1s, sees cooldown was extended to ~2s, and fails fast without dispatching.
    const aAssertion = expect(callA).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await aAssertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps timeout and caller abort alive while reading a stalled response body", async () => {
    vi.useFakeTimers();
    const stalledStream = () =>
      new ReadableStream<Uint8Array>({
        start() {
          // Never enqueues or closes.
        },
      });

    const timeoutFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(stalledStream(), {
        headers: { "content-type": "application/json" },
        status: 200,
      })
    );
    const wrappedTimeout = createSlackApiFetch({
      fetch: timeoutFetch,
      timeoutMs: 250,
    });

    const res1 = await wrappedTimeout(
      "https://slack.com/api/chat.postMessage",
      {
        headers: { authorization: "Bearer xoxb-body" },
        method: "POST",
      }
    );
    const bodyPromise = res1.text();
    const timeoutAssertion = expect(bodyPromise).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await vi.advanceTimersByTimeAsync(250);
    await timeoutAssertion;

    const abortController = new AbortController();
    const abortFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(stalledStream(), {
        headers: { "content-type": "application/json" },
        status: 200,
      })
    );
    const wrappedAbort = createSlackApiFetch({
      fetch: abortFetch,
      timeoutMs: 10_000,
    });

    const res2 = await wrappedAbort("https://slack.com/api/chat.postMessage", {
      headers: { authorization: "Bearer xoxb-body" },
      method: "POST",
      signal: abortController.signal,
    });
    const abortedBody = res2.text();
    abortController.abort(new Error("caller-cancelled"));
    await expect(abortedBody).rejects.toThrow("caller-cancelled");
  });

  it("honors Request.signal, skips buffering/replaying Request bodies, and handles init.body = null safely", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    let notifyDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      notifyDispatched = resolve;
    });
    const abortingFetch = vi.fn<typeof globalThis.fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          seenSignal = init?.signal;
          notifyDispatched();
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          });
        })
    );
    const wrappedAbort = createSlackApiFetch({
      fetch: abortingFetch,
      timeoutMs: 10_000,
    });

    const req = new Request("https://slack.com/api/chat.postMessage", {
      body: "channel=C01&text=hi",
      headers: { authorization: "Bearer xoxb-req" },
      method: "POST",
      signal: ac.signal,
    });
    const pending = wrappedAbort(req);
    await dispatched;
    ac.abort(new Error("request-aborted"));
    await expect(pending).rejects.toThrow("request-aborted");
    expect(seenSignal?.aborted).toBe(true);

    // Request with a body (including init.body = null) must not clone/buffer or
    // throw TypeError on a retryable 429; it returns the normalized 429 cleanly.
    const retryFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (input instanceof Request) {
        await input.text();
      }
      return new Response("", {
        headers: { "retry-after": "0" },
        status: 429,
      });
    });
    const wrappedRetry = createSlackApiFetch({
      fetch: retryFetch,
      timeoutMs: 5_000,
    });

    const reqWithBody = new Request("https://slack.com/api/chat.postMessage", {
      body: "channel=C01&text=once",
      headers: {
        authorization: "Bearer xoxb-req",
        "content-type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    });
    const cloneSpy = vi.spyOn(reqWithBody, "clone");
    const res1 = await wrappedRetry(reqWithBody);
    expect(res1.status).toBe(429);
    expect(cloneSpy).not.toHaveBeenCalled();

    const reqWithNullInitBody = new Request(
      "https://slack.com/api/chat.postMessage",
      {
        body: "channel=C01&text=inherited",
        headers: {
          authorization: "Bearer xoxb-req",
          "content-type": "application/x-www-form-urlencoded",
        },
        method: "POST",
      }
    );
    const res2 = await wrappedRetry(reqWithNullInitBody, { body: null });
    expect(res2.status).toBe(429);
    expect(retryFetch).toHaveBeenCalledTimes(2);
  });

  it("does not suppress terminal agents.sessions.setStatus transitions across form, JSON, FormData, and multipart Request bodies", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "15" }, status: 429 })
      )
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "15" }, status: 429 })
      )
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "15" }, status: 429 })
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    await expect(
      callSlackApi(
        "agents.sessions.setStatus",
        { channel_id: "C01", status: "processing", thread_ts: "1.0" },
        { fetch: wrapped, token: "xoxb-session" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    // Another processing update is suppressed during cooldown.
    await expect(
      callSlackApi(
        "agents.sessions.setStatus",
        { channel_id: "C02", status: "processing", thread_ts: "2.0" },
        { fetch: wrapped, token: "xoxb-session" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Terminal active transition via form-encoded callSlackApi bypasses cooldown.
    await expect(
      callSlackApi(
        "agents.sessions.setStatus",
        { channel_id: "C01", status: "active", thread_ts: "1.0" },
        { fetch: wrapped, token: "xoxb-session" }
      )
    ).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Re-establish cooldown, then test FormData init.body bypass.
    await expect(
      callSlackApi(
        "agents.sessions.setStatus",
        { channel_id: "C01", status: "processing", thread_ts: "1.0" },
        { fetch: wrapped, token: "xoxb-session" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    const formData = new FormData();
    formData.set("channel_id", "C01");
    formData.set("status", "active");
    const formRes = await wrapped(
      "https://slack.com/api/agents.sessions.setStatus",
      {
        body: formData,
        headers: { authorization: "Bearer xoxb-session" },
        method: "POST",
      }
    );
    expect(formRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Re-establish cooldown, then test serialized multipart Request bypass.
    await expect(
      callSlackApi(
        "agents.sessions.setStatus",
        { channel_id: "C01", status: "processing", thread_ts: "1.0" },
        { fetch: wrapped, token: "xoxb-session" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    const multipartForm = new FormData();
    multipartForm.set("channel_id", "C01");
    multipartForm.set("status", "active");
    const multipartReq = new Request(
      "https://slack.com/api/agents.sessions.setStatus",
      {
        body: multipartForm,
        headers: { authorization: "Bearer xoxb-session" },
        method: "POST",
      }
    );
    const multipartRes = await wrapped(multipartReq);
    expect(multipartRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("honors timeout, abort, large bodies, and signal cleanup when inspecting agents.sessions.setStatus Request bodies during cooldown", async () => {
    vi.useFakeTimers();
    const stalledBody = () =>
      new ReadableStream<Uint8Array>({
        start() {
          // Never enqueues or closes.
        },
      });
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "15" }, status: 429 })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock, timeoutMs: 25 });

    // Establish an active cooldown on agents.sessions.setStatus first.
    await expect(
      callSlackApi(
        "agents.sessions.setStatus",
        { channel_id: "C01", status: "processing", thread_ts: "1.0" },
        { fetch: wrapped, token: "xoxb-stream" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    // 1. Stalled streaming Request times out and cleans up reusable init.signal listeners.
    const reusableController = new AbortController();
    const removeSpy = vi.spyOn(
      reusableController.signal,
      "removeEventListener"
    );
    const timedOutReq = new Request(
      "https://slack.com/api/agents.sessions.setStatus",
      {
        body: stalledBody(),
        // @ts-expect-error Node fetch supports duplex for streaming request bodies
        duplex: "half",
        headers: { authorization: "Bearer xoxb-stream" },
        method: "POST",
      }
    );
    const pendingTimeout = wrapped(timedOutReq, {
      signal: reusableController.signal,
    });
    const timeoutAssertion = expect(pendingTimeout).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await vi.advanceTimersByTimeAsync(25);
    await timeoutAssertion;
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    // 2. Stalled streaming Request aborts via Request.signal.
    const ac = new AbortController();
    const abortedReq = new Request(
      "https://slack.com/api/agents.sessions.setStatus",
      {
        body: stalledBody(),
        // @ts-expect-error Node fetch supports duplex for streaming request bodies
        duplex: "half",
        headers: { authorization: "Bearer xoxb-stream" },
        method: "POST",
        signal: ac.signal,
      }
    );
    const pendingAbort = wrapped(abortedReq);
    ac.abort(new Error("stream-body-aborted"));
    await expect(pendingAbort).rejects.toThrow("stream-body-aborted");

    // 3. Already-aborted Request rejects immediately without hanging on tee cancellation.
    const preAborted = new AbortController();
    preAborted.abort(new Error("already-aborted"));
    const preAbortedReq = new Request(
      "https://slack.com/api/agents.sessions.setStatus",
      {
        body: "channel_id=C01&status=active",
        headers: { authorization: "Bearer xoxb-stream" },
        method: "POST",
        signal: preAborted.signal,
      }
    );
    await expect(wrapped(preAbortedReq)).rejects.toThrow("already-aborted");

    // 4. Request exceeding the 64 KiB inspection cap does not hang on tee cancellation.
    const largeReq = new Request(
      "https://slack.com/api/agents.sessions.setStatus",
      {
        body: `channel_id=C01&status=processing&pad=${"x".repeat(70 * 1024)}`,
        headers: { authorization: "Bearer xoxb-stream" },
        method: "POST",
      }
    );
    const largeRes = await wrapped(largeReq);
    expect(largeRes.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry non-replayable ReadableStream init.body on HTTP 429", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if (init?.body instanceof ReadableStream) {
        const reader = init.body.getReader();
        while (!(await reader.read()).done) {
          // Consume stream to mirror native fetch behavior.
        }
      }
      return new Response("", {
        headers: { "retry-after": "1" },
        status: 429,
      });
    });
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("channel=C01&text=hi"));
        controller.close();
      },
    });
    const response = await wrapped("https://slack.com/api/chat.postMessage", {
      body,
      // @ts-expect-error Node fetch supports duplex for streaming request bodies
      duplex: "half",
      headers: { authorization: "Bearer xoxb-stream-init" },
      method: "POST",
    });

    expect(response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(response.json()).resolves.toEqual({
      error: "ratelimited",
      ok: false,
    });
  });

  it("waits through early timer wakeups instead of spuriously rejecting recovery probes", async () => {
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const delays: number[] = [];
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      ms?: number
    ) => {
      const delay = Number(ms ?? 0);
      delays.push(delay);
      // First wakeup arrives 1 ms early; second finishes the remaining 1 ms.
      now += delays.length === 1 ? Math.max(0, delay - 1) : delay;
      queueMicrotask(callback);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);

    try {
      const tracker = createSlackRateLimitTracker({ maxReadRetryAfterMs: 500 });
      const decision = tracker.onRateLimit(
        "conversations.info",
        "xoxb-early-wake",
        50,
        { allowRetry: false }
      );
      expect(decision.retry).toBe(false);
      expect(decision.until).toBe(1_050);

      const gate = await tracker.beforeCall(
        "conversations.info",
        "xoxb-early-wake"
      );
      expect(gate.action).toBe("probe");
      expect(delays).toEqual([50, 1]);
      expect(now).toBeGreaterThanOrEqual(decision.until);
      if (gate.action === "probe") {
        gate.release();
      }
    } finally {
      timeoutSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("retries terminal agents.sessions.setStatus writes once on bounded 429s", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "2" }, status: 429 })
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    const activePromise = callSlackApi(
      "agents.sessions.setStatus",
      { channel_id: "C01", status: "active", thread_ts: "1.0" },
      { fetch: wrapped, token: "xoxb-terminal-retry" }
    );

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(activePromise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not hang on cloned 429 responses during retry or non-JSON normalization", async () => {
    vi.useFakeTimers();
    const unreadRetryOriginal = new Response("rate limited", {
      headers: { "content-type": "text/plain", "retry-after": "1" },
      status: 429,
    });
    const unreadNormOriginal = new Response("rate limited", {
      headers: { "content-type": "text/plain", "retry-after": "30" },
      status: 429,
    });
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(unreadRetryOriginal.clone())
      .mockResolvedValueOnce(Response.json({ ok: true, user: { id: "U01" } }))
      .mockResolvedValueOnce(unreadNormOriginal.clone());
    const wrapped = createSlackApiFetch({ fetch: fetchMock, timeoutMs: 500 });

    const retryPromise = callSlackApi(
      "users.info",
      { user: "U01" },
      { fetch: wrapped, token: "xoxb-cloned-429" }
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(retryPromise).resolves.toEqual({
      ok: true,
      user: { id: "U01" },
    });

    await expect(
      callSlackApi(
        "conversations.info",
        { channel: "C01" },
        { fetch: wrapped, token: "xoxb-cloned-429" }
      )
    ).rejects.toMatchObject({
      name: "SlackApiError",
      retryAfter: 30,
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("honors Retry-After when tracker maxCooldownMs is shorter than Retry-After", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "1" }, status: 429 })
      )
      .mockResolvedValueOnce(Response.json({ ok: true, user: { id: "U01" } }));
    const tracker = createSlackRateLimitTracker({ maxCooldownMs: 100 });
    const wrapped = createSlackApiFetch({
      fetch: fetchMock,
      rateLimitTracker: tracker,
    });

    const pending = callSlackApi(
      "users.info",
      { user: "U01" },
      { fetch: wrapped, token: "xoxb-capped-cooldown" }
    );

    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: true, user: { id: "U01" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("revalidates cooldown state after an async bypassCooldown callback resolves in beforeCall", async () => {
    vi.useFakeTimers();
    const tracker = createSlackRateLimitTracker({ maxReadRetryAfterMs: 3_000 });
    tracker.onRateLimit("conversations.info", "xoxb-revalidate", 2_000, {
      allowRetry: false,
    });

    let resolveBypass!: (value: boolean) => void;
    const gatePromise = tracker.beforeCall(
      "conversations.info",
      "xoxb-revalidate",
      {
        bypassCooldown: () =>
          new Promise<boolean>((resolve) => {
            resolveBypass = resolve;
          }),
      }
    );

    // Cooldown extends beyond the 3s read window while bypassCooldown awaits.
    tracker.onRateLimit("conversations.info", "xoxb-revalidate", 30_000, {
      allowRetry: false,
    });
    resolveBypass(false);

    await expect(gatePromise).resolves.toMatchObject({
      action: "reject",
      retryAfterSeconds: 30,
    });

    // If cooldown expires while bypassCooldown awaits, the caller proceeds.
    tracker.clear();
    tracker.onRateLimit("conversations.info", "xoxb-revalidate", 1_000, {
      allowRetry: false,
    });
    let resolveExpiredBypass!: (value: boolean) => void;
    const expiredGatePromise = tracker.beforeCall(
      "conversations.info",
      "xoxb-revalidate",
      {
        bypassCooldown: () =>
          new Promise<boolean>((resolve) => {
            resolveExpiredBypass = resolve;
          }),
      }
    );
    await vi.advanceTimersByTimeAsync(1_500);
    resolveExpiredBypass(false);
    await expect(expiredGatePromise).resolves.toMatchObject({
      action: "proceed",
    });
  });

  it("recognizes terminal agents.sessions.setStatus bodies encoded as Uint8Array, Buffer, ArrayBuffer, and Blob", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "15" }, status: 429 })
      )
      .mockResolvedValue(Response.json({ ok: true }));
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    await expect(
      callSlackApi(
        "agents.sessions.setStatus",
        { channel_id: "C01", status: "processing", thread_ts: "1.0" },
        { fetch: wrapped, token: "xoxb-bytes" }
      )
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    const encoder = new TextEncoder();
    // Byte-encoded processing update stays suppressed during cooldown.
    const suppressedRes = await wrapped(
      "https://slack.com/api/agents.sessions.setStatus",
      {
        body: encoder.encode(
          JSON.stringify({ channel_id: "C01", status: "processing" })
        ),
        headers: {
          authorization: "Bearer xoxb-bytes",
          "content-type": "application/json",
        },
        method: "POST",
      }
    );
    expect(suppressedRes.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const activeJson = JSON.stringify({ channel_id: "C01", status: "active" });
    const bytes = encoder.encode(activeJson);
    const bodies: Array<{ body: BodyInit; contentType?: string }> = [
      { body: bytes, contentType: "application/json" },
      { body: Buffer.from(activeJson), contentType: "application/json" },
      {
        body: bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        ),
        contentType: "application/json",
      },
      { body: new Blob([activeJson], { type: "application/json" }) },
    ];

    let expectedFetches = 1;
    for (const entry of bodies) {
      // Advance past any active cooldown, then establish a fresh cooldown before each variant.
      await vi.advanceTimersByTimeAsync(15_000);
      fetchMock.mockResolvedValueOnce(
        new Response("", { headers: { "retry-after": "15" }, status: 429 })
      );
      await expect(
        callSlackApi(
          "agents.sessions.setStatus",
          { channel_id: "C01", status: "processing", thread_ts: "1.0" },
          { fetch: wrapped, token: "xoxb-bytes" }
        )
      ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
      expectedFetches += 1;

      const headers: Record<string, string> = {
        authorization: "Bearer xoxb-bytes",
      };
      if (entry.contentType !== undefined) {
        headers["content-type"] = entry.contentType;
      }
      const res = await wrapped(
        "https://slack.com/api/agents.sessions.setStatus",
        {
          body: entry.body,
          headers,
          method: "POST",
        }
      );
      expectedFetches += 1;
      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(expectedFetches);
    }
  });

  it("preserves AbortError and TimeoutError when reading unsuccessful response bodies in callSlackApi", async () => {
    vi.useFakeTimers();

    const abortingBodyFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(
                new DOMException("The operation was aborted.", "AbortError")
              );
            },
          }),
          { headers: { "content-type": "application/json" }, status: 503 }
        )
      );
    await expect(
      callSlackApi(
        "chat.postMessage",
        { channel: "C01", text: "hi" },
        { fetch: abortingBodyFetch, token: "xoxb-abort-body" }
      )
    ).rejects.toMatchObject({ name: "AbortError" });

    const stalled429Fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start() {
            // Never enqueues or closes.
          },
        }),
        {
          headers: {
            "content-type": "application/json",
            "retry-after": "30",
          },
          status: 429,
        }
      )
    );
    const wrapped = createSlackApiFetch({
      fetch: stalled429Fetch,
      timeoutMs: 100,
    });
    const pending = callSlackApi(
      "chat.postMessage",
      { channel: "C01", text: "hi" },
      { fetch: wrapped, token: "xoxb-timeout-429" }
    );
    const assertion = expect(pending).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });
});
