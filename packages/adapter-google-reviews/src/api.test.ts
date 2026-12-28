import { afterEach, describe, expect, it, vi } from "vitest";
import review from "../fixtures/review.json";
import { ReviewsClient } from "./api";

const oauth = {
  clientId: "client",
  clientSecret: "private",
  refreshToken: "refresh",
};
const tokenUrl = "https://oauth2.googleapis.com/token";
const reviewUrl = `https://mybusiness.googleapis.com/v4/${review.name}`;

function token(value: string) {
  return Response.json({ access_token: value, expires_in: 120 });
}

function withResponse(response: Response) {
  return new ReviewsClient({
    accessToken: "token",
    fetch: async () => response,
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("ReviewsClient", () => {
  it.each([
    [{}, "Bearer default"],
    [{ accessToken: "override" }, "Bearer override"],
  ] as const)("resolves %j against the environment", async (config, expected) => {
    vi.stubEnv("GOOGLE_REVIEWS_ACCESS_TOKEN", "default");
    const client = new ReviewsClient({
      ...config,
      fetch: async (_, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(expected);
        return Response.json(review);
      },
    });
    await expect(client.get(review.name)).resolves.toEqual(review);
  });

  it.each([
    "",
    "  ",
  ])("rejects blank tokens (%j) before making a request", async (accessToken) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(() => new ReviewsClient({ ...oauth, accessToken, fetch })).toThrow(
      "accessToken"
    );
    const client = new ReviewsClient({
      accessToken: async () => accessToken,
      fetch,
    });
    await expect(client.get(review.name)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shares a refresh across concurrent reads and renews one minute before expiry", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GOOGLE_REVIEWS_ACCESS_TOKEN", "unrelated");
    vi.stubEnv("GOOGLE_REVIEWS_CLIENT_ID", "client");
    vi.stubEnv("GOOGLE_REVIEWS_CLIENT_SECRET", "a+b&c");
    vi.stubEnv("GOOGLE_REVIEWS_REFRESH_TOKEN", "default");
    const refresh = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(token("first"))
      .mockResolvedValueOnce(token("second"));
    const auth: (string | null)[] = [];
    const client = new ReviewsClient({
      refreshToken: "override",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        expect(request.redirect).toBe("error");
        if (request.url === tokenUrl) {
          expect(request.method).toBe("POST");
          expect(request.headers.get("content-type")).toContain(
            "application/x-www-form-urlencoded"
          );
          expect(Object.fromEntries(await request.formData())).toEqual({
            client_id: "client",
            client_secret: "a+b&c",
            refresh_token: "override",
            grant_type: "refresh_token",
          });
          return refresh();
        }
        expect(request.url).toBe(reviewUrl);
        expect(request.method).toBe("GET");
        auth.push(request.headers.get("authorization"));
        return Response.json(review);
      },
    });
    const read = () => client.get(review.name);
    await expect(Promise.all([read(), read()])).resolves.toEqual([
      review,
      review,
    ]);
    vi.advanceTimersByTime(59_999);
    await read();
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await read();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(auth).toEqual([
      "Bearer first",
      "Bearer first",
      "Bearer first",
      "Bearer second",
    ]);
  });

  it.each([
    [
      "rejected",
      Response.json({ error_description: "private" }, { status: 400 }),
    ],
    ["malformed", new Response("private")],
    ["blank", token("  ")],
    ["oversized", token("a".repeat(256 * 1024))],
  ] as const)("redacts a %s OAuth response and retries on the next read", async (_, response) => {
    vi.stubEnv("GOOGLE_REVIEWS_ACCESS_TOKEN", " ");
    vi.stubEnv("GOOGLE_REVIEWS_CLIENT_ID", "client");
    vi.stubEnv("GOOGLE_REVIEWS_CLIENT_SECRET", "private");
    vi.stubEnv("GOOGLE_REVIEWS_REFRESH_TOKEN", "refresh");
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(token("new"))
      .mockResolvedValueOnce(Response.json(review));
    const client = new ReviewsClient({ fetch });
    await expect(client.get(review.name)).rejects.toMatchObject({
      code: "AUTH_FAILED",
      message: expect.not.stringContaining("private"),
    });
    await expect(client.get(review.name)).resolves.toEqual(review);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      tokenUrl,
      tokenUrl,
      reviewUrl,
    ]);
  });

  it("does not replay a 401 write or evict a fresh token on a late 401", async () => {
    let release!: (response: Response) => void;
    const stale = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(token("old"))
      .mockReturnValueOnce(stale)
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(token("new"))
      .mockImplementation(async () => Response.json(review));
    const client = new ReviewsClient({ ...oauth, fetch });
    const read = client.get(review.name);
    await expect(client.deleteReply(review.name)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    await client.get(review.name);
    release(new Response(null, { status: 401 }));
    await expect(read).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await client.get(review.name);
    const calls = fetch.mock.calls.filter(([url]) => url !== tokenUrl);
    expect(
      calls.map(([, init]) => [
        init?.method,
        new Headers(init?.headers).get("authorization"),
      ])
    ).toEqual([
      ["GET", "Bearer old"],
      ["DELETE", "Bearer old"],
      ["GET", "Bearer new"],
      ["GET", "Bearer new"],
    ]);
    for (const [, init] of calls) {
      expect(init).not.toHaveProperty("body");
      expect(new Headers(init?.headers).has("content-type")).toBe(false);
    }
  });

  it.each([
    [oauth, new TypeError("private")],
    [{ accessToken: "token" }, new DOMException("private", "TimeoutError")],
  ] as const)("redacts transport errors for %j", async (config, error) => {
    const client = new ReviewsClient({
      ...config,
      fetch: vi.fn().mockRejectedValue(error),
    });
    await expect(client.get(review.name)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      originalError: undefined,
      message: expect.not.stringContaining("private"),
    });
  });

  it("redacts connection failures while reading the body", async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("private"));
        },
      })
    );
    await expect(withResponse(response).get(review.name)).rejects.toMatchObject(
      {
        code: "NETWORK_ERROR",
        message: expect.not.stringContaining("private"),
      }
    );
  });

  it.each([
    ["missing", new Response(null)],
    ["non-UTF8", new Response(Uint8Array.of(255))],
    ["malformed", new Response("private")],
    ["invalid", Response.json({ ...review, starRating: "private" })],
    [
      "oversized",
      Response.json({ ...review, comment: "x".repeat(256 * 1024) }),
    ],
  ] as const)("rejects a %s review response", async (_, response) => {
    const client = withResponse(response);
    await expect(client.get(review.name)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.not.stringContaining("private"),
    });
  });

  it("rejects a reply without a valid update time", async () => {
    const client = withResponse(Response.json({ comment: "Thanks" }));
    await expect(
      client.updateReply(review.name, "Thanks")
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it.each([
    [401, { code: "AUTH_FAILED" }],
    [403, { code: "PERMISSION_DENIED", requiredScope: "business.manage" }],
    [429, { code: "RATE_LIMITED", retryAfter: 17 }],
    [503, { code: "NETWORK_ERROR" }],
  ] as const)("maps HTTP %i without exposing Google's response", async (status, details) => {
    const client = withResponse(
      Response.json(
        { error: { message: "private" } },
        { status, headers: { "Retry-After": "17" } }
      )
    );
    await expect(client.get(review.name)).rejects.toMatchObject({
      ...details,
      adapter: "google-reviews",
      message: expect.not.stringContaining("private"),
    });
  });

  it.each([
    { name: "accounts/123/locations/789/reviews/abc" },
    { reviewId: "other" },
  ])("rejects a mismatched review: %j", async (mismatch) => {
    const client = withResponse(Response.json({ ...review, ...mismatch }));
    await expect(client.get(review.name)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "Google returned a different review",
    });
  });
});
