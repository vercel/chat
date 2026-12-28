import { createHmac } from "node:crypto";
import {
  createMockChatInstance,
  selfMessageContract,
  threadIdContract,
  unsupportedMessageContract,
} from "@chat-adapter/tests";
import {
  type Adapter,
  type Message,
  NotImplementedError,
  type StreamChunk,
} from "chat";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import fixture from "../fixtures/comment-updates.fixture.json";
import {
  createTikTokAdapter,
  type TikTokComment,
  type TikTokThreadId,
} from "./index";

const config = {
  businessId: "test-business",
  accessToken: "token",
  appSecret: "secret",
  uniqueIdentifier: "creator",
};
function fixtureBody(name: string) {
  const entry = fixture.cases.find((item) => item.name === name);
  if (!entry) {
    throw new Error(`Missing fixture: ${name}`);
  }
  return entry.input.body;
}

const event = fixtureBody("comment-reply");
const comment = fixtureBody("top-level-comment");
const thread = "tiktok:test-business:7203946942097902851:7235861947622916867";

function request(
  body = JSON.stringify(event),
  offset = 0,
  secret = config.appSecret
) {
  const t = Math.floor(Date.now() / 1000) + offset;
  const s = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return new Request("https://example.org/webhooks/tiktok", {
    method: "POST",
    body,
    headers: { "TikTok-Signature": `t=${t},s=${s}` },
  });
}

async function setup() {
  const adapter = createTikTokAdapter(config);
  const chat = createMockChatInstance({ userName: "shop" });
  await adapter.initialize(chat);
  return { adapter, chat, process: vi.mocked(chat.processMessage) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("TikTok comment webhooks", () => {
  it("authenticates the original bytes and preserves text, timestamps and IDs in a serializable message", async () => {
    const { adapter, process } = await setup();
    mockApi({ comments: [root] });
    const options = { waitUntil: vi.fn() };
    const payload = {
      ...event,
      content: event.content.replace("And which lens?", "**hi** 🎥"),
    };
    const response = await adapter.handleWebhook(
      request(JSON.stringify(payload, null, 2)),
      options
    );
    expect(response.status).toBe(200);
    expect(process).toHaveBeenCalledExactlyOnceWith(
      adapter,
      thread,
      expect.objectContaining({
        id: "7247303576418566915",
        metadata: expect.objectContaining({
          dateSent: new Date(1687394510222),
        }),
        formatted: expect.objectContaining({
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: "**hi** 🎥" }],
            },
          ],
        }),
      }),
      options
    );
    const raw = (process.mock.calls[0][2] as Message).raw;
    expect(JSON.parse(JSON.stringify(raw))).toMatchObject({
      comment_id: "7247303576418566915",
      parent_comment_id: "7235861947622916867",
      video_id: "7203946942097902851",
    });
  });

  it("routes a reply to the original root even when the immediate parent is the bot's answer", async () => {
    const { adapter, process } = await setup();
    const fetchMock = mockApi({ comments: [second] }, { comments: [root] });
    const nested = {
      ...event,
      content: event.content.replace(root.comment_id, "22"),
    };
    const waitUntil = vi.fn();
    await adapter.handleWebhook(request(JSON.stringify(nested)), { waitUntil });
    expect(
      fetchMock.mock.calls.map(([url]) =>
        new URL(String(url)).searchParams.get("comment_ids")
      )
    ).toEqual(['["22"]', '["7235861947622916867"]']);
    expect(process).toHaveBeenCalledExactlyOnceWith(
      adapter,
      thread,
      expect.objectContaining({
        threadId: thread,
        raw: expect.objectContaining({ parent_comment_id: "22" }),
      }),
      { waitUntil }
    );
  });

  it.each([
    429,
    503,
    "timeout",
    "throttled",
  ] as const)("requests redelivery after a parent lookup fails (%s) and dispatches the retry once", async (failure) => {
    const { adapter, process } = await setup();
    const fetchMock = mockApi();
    if (failure === "timeout") {
      fetchMock.mockRejectedValueOnce(
        new DOMException("Timeout", "TimeoutError")
      );
    } else {
      fetchMock.mockResolvedValueOnce(
        failure === "throttled"
          ? Response.json({ code: 40100 })
          : new Response(null, { status: failure })
      );
    }
    fetchMock.mockResolvedValueOnce(
      Response.json({ code: 0, data: { comments: [root] } })
    );
    const options = { waitUntil: vi.fn() };
    expect((await adapter.handleWebhook(request(), options)).status).toBe(503);
    expect(options.waitUntil).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
    expect((await adapter.handleWebhook(request(), options)).status).toBe(200);
    expect(process).toHaveBeenCalledExactlyOnceWith(
      adapter,
      thread,
      expect.objectContaining({ id: "7247303576418566915" }),
      options
    );
  });

  it("doesn't route a reply under a hidden parent or follow circular ancestors", async () => {
    const { adapter, process } = await setup();
    mockApi(
      { comments: [] },
      { comments: [{ ...root, parent_comment_id: root.comment_id }] }
    );
    const waitUntil = vi.fn();
    const options = { waitUntil, propagateHandlerErrors: true };
    expect((await adapter.handleWebhook(request(), options)).status).toBe(200);
    expect((await adapter.handleWebhook(request(), options)).status).toBe(200);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
  });

  it("acknowledges a routed reply without waiting for the handler", async () => {
    const { adapter, process } = await setup();
    mockApi({ comments: [root] });
    process.mockReturnValueOnce(new Promise<void>(() => {}));
    expect((await adapter.handleWebhook(request())).status).toBe(200);
    expect(process).toHaveBeenCalledOnce();
  });

  it("rejects non-POST requests and signals when a signed message must be retried after initialization", async () => {
    const adapter = createTikTokAdapter(config);
    expect(
      (
        await adapter.handleWebhook(
          new Request("https://example.org/webhooks/tiktok")
        )
      ).status
    ).toBe(405);
    expect((await adapter.handleWebhook(request())).status).toBe(503);
  });

  it("allows signature rotation but rejects conflicting timestamps", async () => {
    const { adapter, process } = await setup();
    const signed = request(JSON.stringify(comment));
    signed.headers.append("TikTok-Signature", `s=${"a".repeat(64)},v=1`);
    const invalid = signed.clone();
    invalid.headers.append("TikTok-Signature", "t=123");
    expect((await adapter.handleWebhook(invalid)).status).toBe(401);
    expect((await adapter.handleWebhook(signed)).status).toBe(200);
    expect(process).toHaveBeenCalledOnce();
  });

  it("rejects forged, unsigned, expired and future deliveries before dispatch", async () => {
    const { adapter, process } = await setup();
    const unsigned = request();
    unsigned.headers.delete("TikTok-Signature");
    const tampered = new Request(request(), {
      body: JSON.stringify({
        ...event,
        content: event.content.replace("lens", "camera"),
      }),
    });
    for (const input of [
      unsigned,
      tampered,
      request(undefined, -301),
      request(undefined, 3600),
      request(undefined, 0, "wrong"),
    ]) {
      expect((await adapter.handleWebhook(input)).status).toBe(401);
    }
    expect(process).not.toHaveBeenCalled();
  });

  it("acknowledges other accounts, non-inserts, and echoes but delivers the original reply once", async () => {
    const { adapter, process } = await setup();
    mockApi({ comments: [root] });
    const waitUntil = vi.fn();
    for (const payload of [
      { ...event, user_openid: "other" },
      { ...event, event: "post.publish.complete" },
      { ...event, content: event.content.replace("insert", "delete") },
      { ...event, content: event.content.replace("insert", "set_to_public") },
      { ...event, content: event.content.replace("+Test/Reader", "creator") },
      event,
    ]) {
      expect(
        (
          await adapter.handleWebhook(request(JSON.stringify(payload)), {
            waitUntil,
          })
        ).status
      ).toBe(200);
    }
    expect(process).toHaveBeenCalledExactlyOnceWith(
      adapter,
      thread,
      expect.objectContaining({
        author: expect.objectContaining({ userId: "+Test/Reader" }),
      }),
      { waitUntil }
    );
  });

  it("rejects malformed content and replies missing a parent rather than starting a new thread", async () => {
    const { adapter, process } = await setup();
    for (const content of [
      "{",
      event.content.replace("parent_comment_id", "missing"),
      event.content.replace("7247303576418566915", "-3"),
    ]) {
      expect(
        (
          await adapter.handleWebhook(
            request(JSON.stringify({ ...event, content }))
          )
        ).status
      ).toBe(400);
    }
    expect(process).not.toHaveBeenCalled();
  });
});

const root = {
  comment_id: "7235861947622916867",
  video_id: "7203946942097902851",
  unique_identifier: "customer",
  create_time: "1687394416",
  text: "Question",
  status: "PUBLIC",
};
const first = {
  ...root,
  parent_comment_id: root.comment_id,
  comment_id: "21",
  create_time: "1687394510",
  text: "Reply",
};
const second = {
  ...first,
  comment_id: "22",
  create_time: "1687394511",
  unique_identifier: "creator",
  text: "Answer",
};
function mockApi(...responses: unknown[]) {
  const fetchMock = vi.fn<typeof fetch>();
  for (const data of responses) {
    fetchMock.mockResolvedValueOnce(Response.json({ code: 0, data }));
  }
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("TikTok conversations", () => {
  it("uses the environment for the zero-argument factory and enforces account isolation", async () => {
    vi.stubEnv("TIKTOK_BUSINESS_ID", config.businessId);
    vi.stubEnv("TIKTOK_ACCESS_TOKEN", config.accessToken);
    vi.stubEnv("TIKTOK_APP_SECRET", config.appSecret);
    vi.stubEnv("TIKTOK_UNIQUE_IDENTIFIER", config.uniqueIdentifier);
    const adapter = createTikTokAdapter();
    expectTypeOf(adapter).toExtend<Adapter<TikTokThreadId, TikTokComment>>();
    expectTypeOf(adapter.parseMessage(root).raw).toEqualTypeOf<TikTokComment>();
    expect(await adapter.fetchThread(thread)).toMatchObject({
      channelId: "tiktok:test-business:7203946942097902851",
      channelVisibility: "external",
      isDM: false,
    });
    const fetchMock = mockApi();
    for (const invalid of [
      thread.replace("test-business", "other"),
      `${thread}:extra`,
      "tiktok:test-business:1:",
      "other:test-business:1:2",
    ]) {
      await expect(adapter.postMessage(invalid, "test")).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv("TIKTOK_APP_SECRET", "");
    expect(() => createTikTokAdapter()).toThrow("TIKTOK_APP_SECRET");
  });

  it("delivers a stream as one plain text reply to the root, including the link destination", async () => {
    const { adapter } = await setup();
    const fetchMock = mockApi(second);
    async function* chunks(): AsyncGenerator<StreamChunk | string> {
      yield "**See** ";
      yield { type: "markdown_text", text: "[details](https://example.com)" };
    }
    const sent = await adapter.stream(thread, chunks());
    expect(sent).toMatchObject({ id: "22", threadId: thread });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(await new Request(url, init).json()).toMatchObject({
      video_id: root.video_id,
      comment_id: root.comment_id,
      text: "See details (https://example.com)",
    });
    expect(adapter.parseMessage(sent.raw).author).toMatchObject({
      userName: "shop",
      isMe: true,
    });
  });

  it("keeps handles distinct from display names and exposes public images in history", async () => {
    const adapter = createTikTokAdapter(config);
    mockApi({
      comments: [
        {
          ...root,
          parent_comment_id: "",
          username: "viewer",
          display_name: "A Viewer",
          text: null,
          image_url: "https://example.com/photo.png",
        },
      ],
    });
    const page = await adapter.fetchMessages(thread, {
      direction: "forward",
      limit: 1,
    });
    expect(page.messages[0]).toMatchObject({
      threadId: thread,
      author: { userName: "viewer", fullName: "A Viewer" },
      attachments: [{ type: "image", url: "https://example.com/photo.png" }],
    });
  });

  it("bounds lookups for empty pages and respects the native page budget", async () => {
    const adapter = createTikTokAdapter(config);
    const fetchMock = mockApi(
      ...Array.from({ length: 21 }, (_, i) => ({
        comments: [],
        has_more: true,
        cursor: i + 1,
      }))
    );
    const page = await adapter.fetchMessages(thread, {
      singleNativePage: true,
    });
    expect(page).toEqual({ messages: [], nextCursor: "1" });
    expect(fetchMock).toHaveBeenCalledOnce();
    await expect(
      adapter.fetchMessages(thread, { cursor: page.nextCursor })
    ).rejects.toThrow("Too many empty");
  });

  it("doesn't post a new top-level comment when given a video channel", async () => {
    const adapter = createTikTokAdapter(config);
    await expect(
      adapter.postMessage(adapter.channelIdFromThreadId(thread), "text")
    ).rejects.toBeInstanceOf(NotImplementedError);
  });

  it("rejects uploads without silently publishing the caption", async () => {
    const adapter = createTikTokAdapter(config);
    const fetchMock = mockApi();
    await expect(
      adapter.postMessage(thread, {
        raw: "Photo",
        files: [{ filename: "pic.png", data: Buffer.from("photo") }],
      })
    ).rejects.toBeInstanceOf(NotImplementedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("includes the root only once across forward pages, even with a one-message limit", async () => {
    const adapter = createTikTokAdapter(config);
    mockApi(
      { comments: [root] },
      { comments: [], has_more: true, cursor: 3 },
      { comments: [first], has_more: true, cursor: 5 },
      { comments: [second], has_more: false }
    );
    let cursor: string | undefined;
    for (const id of [root.comment_id, "21", "22"]) {
      const page = await adapter.fetchMessages(thread, {
        limit: 1,
        direction: "forward",
        cursor,
      });
      expect(page.messages.map((m) => m.id)).toEqual([id]);
      cursor = page.nextCursor;
    }
    expect(cursor).toBeUndefined();
  });

  it("keeps a nested history item in the requested root thread without losing its immediate parent", async () => {
    const adapter = createTikTokAdapter(config);
    mockApi(
      { comments: [root] },
      {
        comments: [first, { ...second, parent_comment_id: first.comment_id }],
        has_more: false,
      }
    );
    const { messages } = await adapter.fetchMessages(thread, {
      direction: "forward",
    });
    expect(messages.map((message) => message.threadId)).toEqual([
      thread,
      thread,
      thread,
    ]);
    expect(messages[2].raw.parent_comment_id).toBe("21");
  });

  it("returns backward pages in reading order and defers the root if the page is full", async () => {
    const adapter = createTikTokAdapter(config);
    mockApi(
      { comments: [second, first], has_more: false },
      { comments: [root] }
    );
    const page = await adapter.fetchMessages(thread, { limit: 2 });
    expect(page.messages.map((m) => m.id)).toEqual(["21", "22"]);
    expect(page.nextCursor).toBeDefined();
    const oldest = await adapter.fetchMessages(thread, {
      cursor: page.nextCursor,
      limit: 2,
    });
    expect(oldest.messages.map((m) => m.id)).toEqual([root.comment_id]);
    expect(oldest.nextCursor).toBeUndefined();
  });
});

const codec = createTikTokAdapter(config);
threadIdContract<TikTokThreadId>({
  name: "tiktok",
  encode: (data) => codec.encodeThreadId(data),
  decode: (id) => codec.decodeThreadId(id),
  cases: [
    {
      decoded: {
        businessId: config.businessId,
        videoId: root.video_id,
        rootCommentId: root.comment_id,
      },
      encoded: thread,
    },
  ],
  channelIdFromThreadId: {
    fn: (id) => codec.channelIdFromThreadId(id),
    cases: [[thread, "tiktok:test-business:7203946942097902851"]],
  },
});
selfMessageContract({
  name: "tiktok",
  setup,
  makeOtherMessageRequest: () => request(JSON.stringify(comment)),
  makeSelfMessageRequest: () =>
    request(
      JSON.stringify({
        ...comment,
        content: comment.content.replace("+Test/Viewer", "creator"),
      })
    ),
});
unsupportedMessageContract({
  name: "tiktok",
  createAdapter: () => createTikTokAdapter(config),
  error: NotImplementedError,
  threadId: thread,
  messageId: "21",
  reasons: {
    editMessage: /editing/,
    deleteMessage: /deletion/,
    addReaction: /reactions/,
    removeReaction: /reactions/,
  },
});
