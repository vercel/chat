import { createMemoryState } from "@chat-adapter/state-memory";
import { Card, Chat, ConsoleLogger, type Message, type Thread } from "chat";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import notification from "../fixtures/notification.json";
import review from "../fixtures/review.json";
import { createGoogleReviewsAdapter } from "./index";

const config = {
  accountId: "123",
  accessToken: "test",
  subscription: "projects/project/subscriptions/reviews",
  pubsubServiceAccountEmail: "push@project.iam.gserviceaccount.com",
  pubsubAudience: "https://example.com/webhooks/google-reviews",
  logger: new ConsoleLogger("silent"),
};
const threadId = "google-reviews:123:456:abc";
const replyId = `${review.name}/reply`;
const url = `https://mybusiness.googleapis.com/v4/${review.name}`;
const updateTime = "2026-01-01T12:00:00Z";

function app(
  fetch: typeof globalThis.fetch,
  concurrency: "drop" | "queue" = "drop"
) {
  const adapter = createGoogleReviewsAdapter({
    ...config,
    fetch,
    userName: "owner",
  });
  return new Chat({
    adapters: { "google-reviews": adapter },
    userName: "owner",
    concurrency,
    state: createMemoryState(),
    logger: "silent",
  });
}

describe("review delivery through Chat", () => {
  let token: string;
  beforeAll(async () => {
    const keys = await generateKeyPair("RS256");
    const key = await exportJWK(keys.publicKey);
    vi.stubGlobal("fetch", () =>
      Promise.resolve(Response.json({ keys: [{ ...key, kid: "local" }] }))
    );
    token = await new SignJWT({
      email: config.pubsubServiceAccountEmail,
      email_verified: true,
    })
      .setProtectedHeader({ alg: "RS256", kid: "local" })
      .setIssuer("https://accounts.google.com")
      .setSubject("123")
      .setAudience(config.pubsubAudience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(keys.privateKey);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  function push(data: unknown = notification) {
    return new Request(config.pubsubAudience, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        subscription: config.subscription,
        message: {
          messageId: "101",
          data: Buffer.from(JSON.stringify(data)).toString("base64"),
        },
      }),
    });
  }

  it("routes new reviews and distinct edits once, retaining thread and message identity", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(review))
      .mockImplementation(() =>
        Promise.resolve(
          Response.json({ ...review, updateTime, comment: "Edited" })
        )
      );
    const bot = app(fetch);
    const seen = vi.fn(async (_thread: Thread, _message: Message) => {});
    const updated = vi.fn(async (_thread: Thread, _message: Message) => {});
    bot.onNewMessage(seen);
    bot.onMessageUpdated(updated);
    const deliver = bot.webhooks["google-reviews"];
    try {
      expect((await deliver(push())).status).toBe(204);
      await deliver(push());
      await deliver(
        push({
          notificationType: "UPDATED_REVIEW",
          reviewName: review.name,
          locationName: "locations/456",
        })
      );
      await deliver(
        push({
          type: "UPDATED_REVIEW",
          review_name: review.name,
          location_name: notification.location,
        })
      );
      expect(seen).toHaveBeenCalledOnce();
      expect(seen.mock.calls[0][0]).toMatchObject({
        id: threadId,
        channelId: "google-reviews:123:456",
        channelVisibility: "external",
      });
      expect(seen.mock.calls[0][1]).toMatchObject({
        id: review.name,
        text: review.comment,
        raw: { kind: "review", review },
        isMention: false,
        author: { userName: "Sample guest", isMe: false },
      });
      expect(updated).toHaveBeenCalledOnce();
      expect(updated.mock.calls[0][1]).toMatchObject({
        id: review.name,
        threadId,
        text: "Edited",
        metadata: { edited: true, editedAt: new Date(updateTime) },
      });
      fetch.mockResolvedValueOnce(
        Response.json({
          ...review,
          updateTime: "2026-01-02T12:00:00Z",
          comment: "Another edit",
        })
      );
      await deliver(push({ ...notification, type: "UPDATED_REVIEW" }));
      expect(updated.mock.calls[1][1].text).toBe("Another edit");
    } finally {
      await bot.shutdown();
    }
  });

  it("does not acknowledge a concurrent duplicate until the original handler succeeds", async () => {
    const bot = app(async () => Response.json(review));
    let release!: () => void;
    let enter!: () => void;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const finished = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = vi.fn(async () => {
      enter();
      await finished;
    });
    bot.onNewMessage(handler);
    const deliver = bot.webhooks["google-reviews"];
    const first = deliver(push());
    try {
      await started;
      expect((await deliver(push())).status).toBe(503);
      release();
      expect((await first).status).toBe(204);
      expect((await deliver(push())).status).toBe(204);
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      release();
      await bot.shutdown();
    }
  });

  it("returns handler failures to Pub/Sub instead of enqueuing or detaching them", async () => {
    const bot = app(async () => Response.json(review), "queue");
    const handler = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("retry"))
      .mockResolvedValue(undefined);
    bot.onNewMessage(handler);
    await bot.initialize();
    const state = bot.getState();
    const lock = await state.acquireLock(threadId, 30_000);
    const waitUntil = vi.fn((task: Promise<unknown>) =>
      task.catch(() => undefined)
    );
    try {
      const deliver = bot.webhooks["google-reviews"];
      expect(
        (await deliver(push(), { waitUntil, propagateHandlerErrors: true }))
          .status
      ).toBe(503);
      expect(waitUntil).not.toHaveBeenCalled();
      expect((await deliver(push())).status).toBe(204);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(await state.queueDepth(threadId)).toBe(0);
    } finally {
      if (lock) {
        await state.releaseLock(lock);
      }
      await bot.shutdown();
    }
  });

  it("retries failed reads and handlers, but acknowledges a removed review", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockImplementation(() => Promise.resolve(Response.json(review)));
    const bot = app(fetch);
    const handler = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("try again"))
      .mockResolvedValue(undefined);
    bot.onNewMessage(handler);
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        statuses.push((await bot.webhooks["google-reviews"](push())).status);
      }
      expect(statuses).toEqual([204, 503, 503, 204, 204]);
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      await bot.shutdown();
    }
  });

  it.each([
    [{ type: "NEW_CUSTOMER_MEDIA" }, 204],
    [
      { ...notification, review: "accounts/987/locations/456/reviews/abc" },
      403,
    ],
    [{ ...notification, location: "locations/23" }, 400],
    [{ ...notification, review: `${review.name}/../bad` }, 400],
    [{ type: "NEW_REVIEW" }, 400],
  ] as const)("checks the notification before loading a review: %j", async (data, status) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const bot = app(fetch);
    try {
      expect((await bot.webhooks["google-reviews"](push(data))).status).toBe(
        status
      );
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await bot.shutdown();
    }
  });
});

describe("public owner replies", () => {
  it("loads the configured account from the environment and rejects malformed settings", () => {
    vi.stubEnv("GOOGLE_REVIEWS_ACCOUNT_ID", config.accountId);
    vi.stubEnv("GOOGLE_REVIEWS_ACCESS_TOKEN", config.accessToken);
    vi.stubEnv("GOOGLE_REVIEWS_SUBSCRIPTION", config.subscription);
    vi.stubEnv("GOOGLE_REVIEWS_PUBSUB_AUDIENCE", config.pubsubAudience);
    vi.stubEnv(
      "GOOGLE_REVIEWS_PUBSUB_SERVICE_ACCOUNT_EMAIL",
      config.pubsubServiceAccountEmail
    );
    try {
      expect(createGoogleReviewsAdapter().decodeThreadId(threadId)).toEqual({
        accountId: "123",
        locationId: "456",
        reviewId: "abc",
      });
      expect(() =>
        createGoogleReviewsAdapter({ subscription: "reviews" })
      ).toThrow("subscription");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    undefined,
    "STAR_RATING_UNSPECIFIED",
  ])("handles reviews without a usable star rating: %s", async (starRating) => {
    const adapter = createGoogleReviewsAdapter({
      ...config,
      fetch: async () =>
        Response.json({ ...review, starRating, comment: undefined }),
    });
    expect((await adapter.fetchMessage(threadId, review.name))?.text).toBe(
      "Review"
    );
  });

  it("uses a single reply resource for posts, edits, history and deletion", async () => {
    const calls: unknown[] = [];
    let reviewReply: { comment: string; updateTime: string } | undefined;
    const adapter = createGoogleReviewsAdapter({
      ...config,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        calls.push([request.method, request.url, await request.clone().text()]);
        if (request.method === "GET") {
          return Response.json({ ...review, reviewReply });
        }
        if (request.method === "DELETE") {
          reviewReply = undefined;
          return Response.json({});
        }
        reviewReply = {
          ...((await request.json()) as { comment: string }),
          updateTime,
        };
        return Response.json(reviewReply);
      },
    });
    const sent = await adapter.reply(threadId, review.name, {
      markdown: "**See** [details](https://example.com)",
    });
    expect(sent.id).toBe(replyId);
    expect(adapter.parseMessage(sent.raw)).toMatchObject({
      text: "See details (https://example.com)",
      author: { isMe: true },
    });
    const edited = await adapter.editMessage(threadId, sent.id, "Thanks!");
    expect(edited.id).toBe(replyId);
    const page = await adapter.fetchMessages(threadId, { limit: 1 });
    expect(page.messages.map((m) => m.text)).toEqual(["Thanks!"]);
    if (!page.nextCursor) {
      throw new Error("Expected a cursor for the customer review");
    }
    const older = await adapter.fetchMessages(threadId, {
      cursor: page.nextCursor,
    });
    expect(older.messages.map((m) => m.id)).toEqual([review.name]);
    await adapter.deleteMessage(threadId, edited.id);
    expect(await adapter.fetchMessage(threadId, replyId)).toBeNull();
    expect(calls).toEqual([
      [
        "PUT",
        `${url}/reply`,
        JSON.stringify({ comment: "See details (https://example.com)" }),
      ],
      ["PUT", `${url}/reply`, JSON.stringify({ comment: "Thanks!" })],
      ["GET", url, ""],
      ["GET", url, ""],
      ["DELETE", `${url}/reply`, ""],
      ["GET", url, ""],
    ]);
  });

  it("keeps anonymous, rating-only reviews readable and distinct by location", async () => {
    const adapter = createGoogleReviewsAdapter({
      ...config,
      fetch: async () =>
        Response.json({
          ...review,
          reviewer: { isAnonymous: true, displayName: "Hidden" },
          comment: undefined,
        }),
    });
    const message = await adapter.fetchMessage(threadId, review.name);
    expect(message).toMatchObject({
      text: "5/5 stars",
      author: { fullName: "Anonymous", userId: `reviewer:${review.name}` },
    });
    expect(await adapter.fetchThread(threadId)).toMatchObject({
      id: threadId,
      channelId: "google-reviews:123:456",
      metadata: { locationId: "456", starRating: "FIVE" },
    });
    expect(adapter.channelIdFromThreadId("google-reviews:123:789:abc")).toBe(
      "google-reviews:123:789"
    );
  });

  it("rejects cross-account IDs, invalid targets, unsupported content and oversized UTF-8 before sending", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const adapter = createGoogleReviewsAdapter({ ...config, fetch });
    for (const id of [
      "google-reviews:999:456:abc",
      `${threadId}:extra`,
      `${threadId}/reply`,
      "google-reviews:123:456:..",
    ]) {
      await expect(adapter.postMessage(id, "text")).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });
    }
    await expect(
      adapter.editMessage(threadId, review.name, "text")
    ).rejects.toThrow("owner reply");
    await expect(
      adapter.deleteMessage(threadId, replyId.replace("abc", "def"))
    ).rejects.toThrow("owner reply");
    await expect(adapter.reply(threadId, replyId, "text")).rejects.toThrow(
      "customer review"
    );
    await expect(adapter.postMessage(threadId, "   ")).rejects.toThrow("4096");
    await expect(
      adapter.postMessage(threadId, "🌏".repeat(1025))
    ).rejects.toThrow("4096");
    await expect(
      adapter.postMessage(threadId, {
        raw: "file",
        files: [{ data: Buffer.from("a"), filename: "a.txt" }],
      })
    ).rejects.toThrow("text only");
    await expect(
      adapter.postMessage(threadId, {
        card: Card({ title: "Private action" }),
        fallbackText: "Do not publish",
      })
    ).rejects.toThrow("text only");
    await expect(
      adapter.postMessage(threadId, {
        raw: "text",
        attachments: [{ type: "image", url: "https://example.com/test.png" }],
      })
    ).rejects.toThrow("text only");
    expect(fetch).not.toHaveBeenCalled();
    const comment = "🌏".repeat(1024);
    fetch.mockResolvedValueOnce(Response.json({ comment, updateTime }));
    expect((await adapter.postMessage(threadId, comment)).id).toBe(replyId);
  });

  it("publishes only a complete stream, never a placeholder or partial response", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ comment: "Done", updateTime }));
    const adapter = createGoogleReviewsAdapter({ ...config, fetch });
    const started = vi.fn();
    async function* chunks() {
      started();
      yield { type: "plan_update", title: "Internal" } as const;
      yield "**Do";
      yield { type: "markdown_text", text: "ne**" } as const;
    }
    await expect(
      adapter.stream(threadId, chunks(), { signal: AbortSignal.abort() })
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(adapter.stream("bad-id", chunks())).rejects.toThrow(
      "thread ID"
    );
    expect(started).not.toHaveBeenCalled();
    await adapter.stream(threadId, chunks());
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]?.body).toBe('{"comment":"Done"}');
  });
});
