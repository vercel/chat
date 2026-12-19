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
      .mockResolvedValue(
        new Response("", { headers: { "retry-after": "2" }, status: 429 })
      );
    const wrapped = createSlackApiFetch({ fetch: fetchMock });

    for (const method of [
      "assistant.threads.setStatus",
      "agents.sessions.setStatus",
    ]) {
      fetchMock.mockClear();
      await expect(
        callSlackApi(
          method,
          {
            channel_id: "C01",
            status: "Working...",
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
          { channel_id: "C01", status: "", thread_ts: "1700000000.000001" },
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

    const plain429 = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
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
});
