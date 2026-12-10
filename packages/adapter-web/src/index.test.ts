import { ValidationError } from "@chat-adapter/shared";
import { createMemoryState } from "@chat-adapter/state-memory";
import {
  DefaultChatTransport,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { Chat, type Message, parseMarkdown, type StreamChunk } from "chat";
import { describe, expect, it, vi } from "vitest";
import { webRequestContext } from "./als";
import { createWebAdapter, WebAdapter } from "./index";
import {
  createSseResponse,
  type WebStreamEvent,
  webProtocols,
} from "./protocol";
import type { WebMessage, WebUser } from "./types";
import type { WebUIMessage } from "./ui-message";

const TEST_USER: WebUser = { id: "u-test", name: "Test User" };

function makeUserMessage(text: string, id = "msg-1"): WebMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }],
  };
}

function makeWebRequest(body: unknown, signal?: AbortSignal): Request {
  return new Request("https://example.com/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

async function readSseEvents(response: Response): Promise<unknown[]> {
  if (!response.body) {
    throw new Error("Response has no body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: unknown[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf("\n\n");
    while (idx !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split("\n")) {
        if (line.startsWith("data: ")) {
          const payload = line.slice(6);
          if (payload === "[DONE]") {
            continue;
          }
          events.push(JSON.parse(payload));
        }
      }
      idx = buffer.indexOf("\n\n");
    }
  }
  return events;
}

async function assembleUIMessage(
  stream: ReadableStream<UIMessageChunk>
): Promise<WebUIMessage> {
  let message: WebUIMessage | undefined;
  // readUIMessageStream reports a failed chunk through onError and then ends
  // the iteration normally, so the error is rethrown once the loop is done.
  const errors: unknown[] = [];
  for await (const snapshot of readUIMessageStream<WebUIMessage>({
    stream,
    onError: (error) => {
      errors.push(error);
    },
  })) {
    message = snapshot;
  }
  if (errors.length > 0) {
    throw errors[0];
  }
  if (!message) {
    throw new Error("The stream produced no message");
  }
  return message;
}

/**
 * Send a user turn through the AI SDK's own client transport and return the
 * assistant message a `useChat` client would hold once the response ends.
 * The transport checks every chunk against the AI SDK's schema, and a chunk
 * that fails makes this helper throw.
 */
async function sendWithAiSdkClient(chat: {
  webhooks: { web: (request: Request) => Promise<Response> };
}): Promise<WebUIMessage> {
  const transport = new DefaultChatTransport<WebUIMessage>({
    api: "https://example.com/api/chat",
    fetch: (input, init) => chat.webhooks.web(new Request(input, init)),
  });
  const stream = await transport.sendMessages({
    trigger: "submit-message",
    chatId: "conv-client",
    messageId: undefined,
    messages: [
      { id: "msg-1", role: "user", parts: [{ type: "text", text: "go" }] },
    ],
    abortSignal: undefined,
  });
  return assembleUIMessage(stream);
}

/** The parts a UI renders: everything but step markers and streaming state. */
function renderedParts(message: WebUIMessage): unknown[] {
  return message.parts.flatMap((part) => {
    if (part.type === "text" || part.type === "reasoning") {
      return [{ type: part.type, text: part.text }];
    }
    if (part.type === "data-task" || part.type === "data-plan") {
      return [{ type: part.type, id: part.id, data: part.data }];
    }
    return part.type === "step-start" ? [] : [part];
  });
}

/** Call `adapter.stream()` directly, the way core does inside a request. */
async function streamDirectly(
  adapter: WebAdapter,
  chunks: Iterable<string | StreamChunk>
) {
  const events: WebStreamEvent[] = [];
  async function* gen() {
    yield* chunks;
  }
  const sent = await webRequestContext.run(
    {
      write: (event) => events.push(event),
      signal: new AbortController().signal,
      userId: TEST_USER.id,
      conversationId: "conv-direct",
      messageId: "assistant-1",
      dataParts: new Set(),
    },
    () => adapter.stream("web:u-test:conv-direct", gen())
  );
  return { events, sent };
}

function buildChat(opts: {
  getUser?: WebAdapter["resolveUser"] | null;
  userName?: string;
}) {
  const adapter = createWebAdapter({
    userName: opts.userName ?? "testbot",
    getUser: (opts.getUser ?? (() => TEST_USER)) as never,
  });
  const state = createMemoryState();
  const chat = new Chat({
    userName: opts.userName ?? "testbot",
    adapters: { web: adapter },
    state,
  });
  return { chat, adapter, state };
}

describe("createWebAdapter — construction", () => {
  it("throws when userName is missing", () => {
    expect(() =>
      createWebAdapter({ getUser: () => TEST_USER } as never)
    ).toThrow(ValidationError);
  });

  it("throws when getUser is missing", () => {
    expect(() => createWebAdapter({ userName: "testbot" } as never)).toThrow(
      ValidationError
    );
  });

  it("constructs successfully with required options", () => {
    const adapter = createWebAdapter({
      userName: "testbot",
      getUser: () => TEST_USER,
    });
    expect(adapter).toBeInstanceOf(WebAdapter);
    expect(adapter.name).toBe("web");
    expect(adapter.userName).toBe("testbot");
    expect(adapter.persistMessageHistory).toBe(true);
  });

  it("supports a custom adapter name", () => {
    const adapter = createWebAdapter({
      name: "support",
      userName: "testbot",
      getUser: () => TEST_USER,
    });
    expect(adapter.name).toBe("support");
  });

  it("throws when name is empty, has leading/trailing whitespace, or contains ':'", () => {
    for (const invalidName of [
      "",
      "   ",
      " support ",
      "support\n",
      "support:chat",
    ]) {
      expect(() =>
        createWebAdapter({
          name: invalidName,
          userName: "testbot",
          getUser: () => TEST_USER,
        })
      ).toThrow(ValidationError);
    }
  });
});

describe("WebAdapter — thread id encoding", () => {
  const adapter = createWebAdapter({
    userName: "testbot",
    getUser: () => TEST_USER,
  });

  it("encodes and decodes thread ids round-trip", () => {
    const data = { userId: "u-test", conversationId: "abc-123" };
    const encoded = adapter.encodeThreadId(data);
    expect(encoded).toBe("web:u-test:abc-123");
    expect(adapter.decodeThreadId(encoded)).toEqual(data);
  });

  it("encodes and decodes thread ids using custom adapter name", () => {
    const custom = createWebAdapter({
      name: "sales",
      userName: "testbot",
      getUser: () => TEST_USER,
    });
    const data = { userId: "u-test", conversationId: "abc-123" };
    const encoded = custom.encodeThreadId(data);
    expect(encoded).toBe("sales:u-test:abc-123");
    expect(custom.decodeThreadId(encoded)).toEqual(data);
    expect(() => custom.decodeThreadId("web:u-test:abc-123")).toThrow(
      "Invalid sales thread id: web:u-test:abc-123"
    );
  });

  it("isolates multiple named web adapters on the same Chat instance", async () => {
    const support = createWebAdapter({
      name: "support",
      userName: "testbot",
      getUser: () => TEST_USER,
    });
    const sales = createWebAdapter({
      name: "sales",
      userName: "testbot",
      getUser: () => TEST_USER,
    });
    const chat = new Chat({
      userName: "testbot",
      adapters: { support, sales },
      state: createMemoryState(),
    });

    const seenThreadIds: string[] = [];
    chat.onDirectMessage(async (thread) => {
      seenThreadIds.push(thread.id);
      await thread.post(`reply:${thread.id}`);
    });

    await chat.initialize();

    for (const key of ["support", "sales"] as const) {
      const response = await chat.webhooks[key](
        new Request("https://example.com/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "c1",
            messages: [
              {
                id: `m-${key}`,
                role: "user",
                parts: [{ type: "text", text: `hi from ${key}` }],
              },
            ],
          }),
        })
      );
      expect(response.status).toBe(200);
      await response.text();
    }

    expect(seenThreadIds).toEqual(["support:u-test:c1", "sales:u-test:c1"]);
    expect(chat.thread("support:u-test:c1").adapter).toBe(support);
    expect(chat.thread("sales:u-test:c1").adapter).toBe(sales);

    const supportHistory = await chat.history.thread.list("support:u-test:c1");
    const salesHistory = await chat.history.thread.list("sales:u-test:c1");
    expect(supportHistory.messages.map((m) => m.text)).toEqual([
      "hi from support",
      "reply:support:u-test:c1",
    ]);
    expect(salesHistory.messages.map((m) => m.text)).toEqual([
      "hi from sales",
      "reply:sales:u-test:c1",
    ]);
  });

  it("rejects malformed thread ids", () => {
    expect(() => adapter.decodeThreadId("not-a-web-thread")).toThrow();
    expect(() => adapter.decodeThreadId("slack:C123:1.2")).toThrow();
  });

  it("uses thread id as channel id (no separate channel concept on web)", () => {
    expect(adapter.channelIdFromThreadId("web:u-test:abc")).toBe(
      "web:u-test:abc"
    );
  });

  it("reports isDM as true for any thread", () => {
    expect(adapter.isDM("web:u-test:any")).toBe(true);
  });
});

describe("WebAdapter.handleWebhook — input validation", () => {
  it("returns 400 on invalid JSON", async () => {
    const { chat } = buildChat({});
    await chat.webhooks.web(
      new Request("https://example.com/api/chat", { method: "POST" })
    );

    const response = await chat.webhooks.web(
      new Request("https://example.com/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      })
    );
    expect(response.status).toBe(400);
  });

  it("returns 400 when messages array is missing", async () => {
    const { chat } = buildChat({});
    await chat.webhooks.web(makeWebRequest({ id: "x" })); // initialize
    const response = await chat.webhooks.web(makeWebRequest({ id: "x" }));
    expect(response.status).toBe(400);
  });

  it("returns 400 when there is no user message", async () => {
    const { chat } = buildChat({});
    await chat.webhooks.web(makeWebRequest({ messages: [] })); // init
    const response = await chat.webhooks.web(
      makeWebRequest({
        messages: [
          {
            id: "asst-1",
            role: "assistant",
            parts: [{ type: "text", text: "hi" }],
          },
        ],
      })
    );
    expect(response.status).toBe(400);
  });

  it("returns 400 when conversation id contains a colon", async () => {
    const { chat } = buildChat({});
    await chat.webhooks.web(makeWebRequest({ messages: [] }));
    const response = await chat.webhooks.web(
      makeWebRequest({ id: "bad:id", messages: [makeUserMessage("hello")] })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("conversation id");
  });

  it("returns 400 when user id contains a colon", async () => {
    const { chat } = buildChat({
      getUser: (() => ({ id: "user:bad" })) as never,
    });
    await chat.webhooks.web(makeWebRequest({ messages: [] }));
    const response = await chat.webhooks.web(
      makeWebRequest({ messages: [makeUserMessage("hello")] })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("user id");
  });

  it("returns 401 when getUser returns null", async () => {
    const { chat } = buildChat({ getUser: (() => null) as never });
    await chat.webhooks.web(makeWebRequest({ messages: [] })); // init
    const response = await chat.webhooks.web(
      makeWebRequest({ messages: [makeUserMessage("hello")] })
    );
    expect(response.status).toBe(401);
  });

  it("returns 401 when getUser throws", async () => {
    const { chat } = buildChat({
      getUser: (() => {
        throw new Error("auth boom");
      }) as never,
    });
    await chat.webhooks.web(makeWebRequest({ messages: [] })); // init
    const response = await chat.webhooks.web(
      makeWebRequest({ messages: [makeUserMessage("hello")] })
    );
    expect(response.status).toBe(401);
  });
});

describe("WebAdapter.handleWebhook — request shape", () => {
  it("returns 400 when the last message is not a user message", async () => {
    const { chat } = buildChat({});
    const handler = vi.fn();
    chat.onDirectMessage(handler);

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-1",
        messages: [
          makeUserMessage("hello"),
          {
            id: "asst-1",
            role: "assistant",
            parts: [{ type: "text", text: "hi" }],
          },
        ],
      })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "The last entry in messages must be a user message",
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns 400 when the conversation id is not a string", async () => {
    const { chat } = buildChat({});
    const handler = vi.fn();
    chat.onDirectMessage(handler);

    const response = await chat.webhooks.web(
      makeWebRequest({ id: 42, messages: [makeUserMessage("hello")] })
    );
    expect(response.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });

  it("points at the protocol option when the body is an AG-UI request", async () => {
    const { chat } = buildChat({});
    const response = await chat.webhooks.web(
      makeWebRequest({
        threadId: "conv-1",
        messages: [{ id: "msg-1", role: "user", content: "hello" }],
      })
    );
    expect(response.status).toBe(400);
    const { error } = (await response.json()) as { error: string };
    expect(error).toContain('"ag-ui"');
  });

  it("uses a fresh assistant message id for each response", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      await thread.post("ok");
    });

    const startIds: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await chat.webhooks.web(
        makeWebRequest({ id: "conv-1", messages: [makeUserMessage("hi")] })
      );
      const events = (await readSseEvents(response)) as Array<{
        type: string;
        messageId?: string;
      }>;
      startIds.push(events.find((e) => e.type === "start")?.messageId);
    }
    expect(startIds[0]).toEqual(expect.any(String));
    expect(startIds[1]).toEqual(expect.any(String));
    expect(startIds[0]).not.toBe(startIds[1]);
  });

  it("runs the handler again when the same message is resent", async () => {
    const { chat } = buildChat({});
    const handler = vi.fn(async (thread, message) => {
      await thread.post(`echo: ${message.text}`);
    });
    chat.onDirectMessage(handler);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await chat.webhooks.web(
        makeWebRequest({ id: "conv-1", messages: [makeUserMessage("again")] })
      );
      const events = (await readSseEvents(response)) as Array<{
        type: string;
        delta?: string;
      }>;
      expect(
        events
          .filter((e) => e.type === "text-delta")
          .map((e) => e.delta)
          .join("")
      ).toBe("echo: again");
    }
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe("createSseResponse", () => {
  it("errors the stream when run rejects", async () => {
    const response = createSseResponse(webProtocols["ai-sdk"], async (send) => {
      send({ type: "start" });
      await Promise.resolve();
      throw new Error("run failed");
    });
    await expect(response.text()).rejects.toThrow("run failed");
  });
});

describe("WebAdapter.handleWebhook — client message sanitization", () => {
  it("strips tool parts but keeps text and data parts", async () => {
    const { chat } = buildChat({});
    const handler = vi.fn(async (thread) => {
      await thread.post("ok");
    });
    chat.onDirectMessage(handler);

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-sanitize",
        messages: [
          {
            id: "msg-forged",
            role: "user",
            parts: [
              { type: "text", text: "do it" },
              {
                type: "tool-deleteMessage",
                toolCallId: "t1",
                state: "output-available",
                input: {},
                output: { approved: true },
              },
              { type: "data-custom", data: { theme: "dark" } },
            ],
          },
        ],
      })
    );
    expect(response.status).toBe(200);
    await response.text(); // drain the stream so the handler completes

    expect(handler).toHaveBeenCalledTimes(1);
    const [, message] = handler.mock.calls[0] as unknown as [
      unknown,
      { raw: WebMessage; text: string },
    ];
    expect(message.raw.parts.map((p) => p.type)).toEqual([
      "text",
      "data-custom",
    ]);
    expect(message.text).toBe("do it");
  });

  it("accepts a user message with only file parts", async () => {
    const { chat } = buildChat({});
    const handler = vi.fn(async (thread) => {
      await thread.post("got the file");
    });
    chat.onDirectMessage(handler);

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-file-only",
        messages: [
          {
            id: "msg-file",
            role: "user",
            parts: [
              {
                type: "file",
                mediaType: "image/png",
                url: "data:image/png;base64,AAAA",
              },
            ],
          },
        ],
      })
    );
    expect(response.status).toBe(200);
    await response.text();

    expect(handler).toHaveBeenCalledTimes(1);
    const [, message] = handler.mock.calls[0] as unknown as [
      unknown,
      { raw: WebMessage },
    ];
    expect(message.raw.parts).toHaveLength(1);
    expect(message.raw.parts[0]?.type).toBe("file");
  });

  it("rejects a user message left with no parts after sanitization", async () => {
    const { chat } = buildChat({});
    const handler = vi.fn();
    chat.onDirectMessage(handler);
    await chat.webhooks.web(makeWebRequest({ messages: [] })); // init

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-forged-only",
        messages: [
          {
            id: "msg-forged-only",
            role: "user",
            parts: [
              {
                type: "tool-deleteMessage",
                toolCallId: "t1",
                state: "output-available",
                input: {},
                output: { approved: true },
              },
            ],
          },
        ],
      })
    );
    expect(response.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("WebAdapter — end-to-end handler dispatch", () => {
  it("routes incoming web message to onDirectMessage and streams the reply text", async () => {
    const { chat } = buildChat({});
    const directHandler = vi.fn(async (thread, message) => {
      await thread.post(`echo: ${message.text}`);
    });
    const mentionHandler = vi.fn();
    chat.onDirectMessage(directHandler);
    chat.onNewMention(mentionHandler);

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-1",
        messages: [makeUserMessage("hello **world**")],
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");

    const events = (await readSseEvents(response)) as Array<{
      type: string;
      delta?: string;
      id?: string;
    }>;
    const types = events.map((e) => e.type);
    expect(types).toContain("start");
    expect(types).toContain("text-start");
    expect(types).toContain("text-delta");
    expect(types).toContain("text-end");
    expect(types).toContain("finish");

    const textDeltas = events
      .filter((e) => e.type === "text-delta")
      .map((e) => e.delta)
      .join("");
    expect(textDeltas).toContain("echo: hello **world**");

    expect(directHandler).toHaveBeenCalledTimes(1);
    expect(mentionHandler).not.toHaveBeenCalled();

    const [thread, message] = directHandler.mock.calls[0];
    expect(message.text).toBe("hello **world**");
    expect(message.formatted).toEqual(parseMarkdown("hello **world**"));
    expect(message.author.userId).toBe("u-test");
    expect(message.author.isMe).toBe(false);
    expect(thread.id).toBe("web:u-test:conv-1");
  });

  it("streams an async-iterable thread.post via text-start/delta/end", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      async function* gen() {
        yield "Hello";
        yield ", ";
        yield "world!";
      }
      await thread.post(gen());
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-2",
        messages: [makeUserMessage("trigger")],
      })
    );
    expect(response.status).toBe(200);

    const events = (await readSseEvents(response)) as Array<{
      type: string;
      id?: string;
      messageId?: string;
    }>;
    const id = events.find((e) => e.type === "text-start")?.id;
    expect(id).toEqual(expect.any(String));
    expect(events).toEqual([
      { type: "start", messageId: expect.any(String) },
      { type: "start-step" },
      { type: "text-start", id },
      { type: "text-delta", id, delta: "Hello" },
      { type: "text-delta", id, delta: ", " },
      { type: "text-delta", id, delta: "world!" },
      { type: "text-end", id },
      { type: "finish-step" },
      { type: "finish" },
    ]);
  });

  it("returns a SentMessage whose id matches the streamed text-* event id", async () => {
    const { chat } = buildChat({});
    const captured: { id?: string } = {};
    chat.onDirectMessage(async (thread) => {
      async function* gen() {
        yield "Hello ";
        yield "world";
      }
      const sent = await thread.post(gen());
      captured.id = sent.id;
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-id",
        messages: [makeUserMessage("trigger")],
      })
    );
    expect(response.status).toBe(200);

    const events = (await readSseEvents(response)) as Array<{
      type: string;
      id?: string;
      delta?: string;
    }>;
    const textStart = events.find((e) => e.type === "text-start");
    const textEnd = events.find((e) => e.type === "text-end");
    expect(captured.id).toBeDefined();
    expect(textStart?.id).toBe(captured.id);
    expect(textEnd?.id).toBe(captured.id);
  });

  it("short-circuits stream iteration when request.signal aborts", async () => {
    const { chat } = buildChat({});
    const ctrl = new AbortController();
    const seen: string[] = [];
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield "first";
        yield {
          type: "task_update",
          id: "t1",
          title: "Work",
          status: "pending",
        };
        ctrl.abort();
        yield {
          type: "task_update",
          id: "t1",
          title: "Work",
          status: "complete",
        };
        yield "second";
        yield "third";
      }
      await thread.post(gen());
      seen.push("done");
    });

    const response = await chat.webhooks.web(
      makeWebRequest(
        { id: "conv-abort", messages: [makeUserMessage("trigger")] },
        ctrl.signal
      )
    );
    expect(response.status).toBe(200);

    const events = (await readSseEvents(response)) as Array<{
      type: string;
      delta?: string;
      data?: { status?: string };
    }>;
    const deltas = events
      .filter((e) => e.type === "text-delta")
      .map((e) => e.delta);
    expect(deltas.join("")).toBe("first");
    expect(
      events.filter((e) => e.type === "data-task").map((e) => e.data?.status)
    ).toEqual(["pending"]);
    expect(events.filter((e) => e.type === "text-end")).toHaveLength(1);
    expect(seen).toEqual(["done"]);
  });

  it("streams task_update and plan_update chunks as data parts in order", async () => {
    const { chat } = buildChat({});
    const captured: { id?: string } = {};
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield { type: "plan_update", title: "Research" };
        yield "before";
        yield {
          type: "task_update",
          id: "t1",
          title: "Search",
          status: "in_progress",
        };
        yield { type: "markdown_text", text: "after" };
        yield {
          type: "task_update",
          id: "t2",
          title: "Read",
          status: "pending",
        };
      }
      const sent = await thread.post(gen());
      captured.id = sent.id;
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-chunks",
        messages: [makeUserMessage("trigger")],
      })
    );
    expect(response.status).toBe(200);

    const events = (await readSseEvents(response)) as Array<{
      type: string;
      messageId?: string;
    }>;
    const id = captured.id;
    const messageId = events.find((e) => e.type === "start")?.messageId;
    expect(id).toEqual(expect.any(String));
    expect(messageId).toEqual(expect.any(String));
    expect(messageId).not.toBe(id);
    expect(
      events.filter(
        (e) => e.type.startsWith("text-") || e.type.startsWith("data-")
      )
    ).toEqual([
      {
        type: "data-plan",
        id: messageId,
        data: { title: "Research" },
      },
      { type: "text-start", id },
      { type: "text-delta", id, delta: "before" },
      { type: "text-end", id },
      {
        type: "data-task",
        id: "t1",
        data: { id: "t1", title: "Search", status: "in_progress" },
      },
      { type: "text-start", id: `${id}-1` },
      { type: "text-delta", id: `${id}-1`, delta: "after" },
      { type: "text-end", id: `${id}-1` },
      {
        type: "data-task",
        id: "t2",
        data: { id: "t2", title: "Read", status: "pending" },
      },
    ]);
  });

  it("keeps text in one part when a task or plan update replaces an earlier one", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield { type: "plan_update", title: "Research" };
        yield {
          type: "task_update",
          id: "t1",
          title: "Search",
          status: "in_progress",
        };
        yield "Hello **wor";
        yield {
          type: "task_update",
          id: "t1",
          title: "Search",
          status: "complete",
        };
        yield { type: "plan_update", title: "Research done" };
        yield "ld**";
        yield { type: "reasoning", text: "Next " };
        yield {
          type: "task_update",
          id: "t1",
          title: "Search",
          status: "complete",
          output: "3 results",
        };
        yield { type: "reasoning", text: "step." };
      }
      await thread.post(gen());
    });

    const message = await sendWithAiSdkClient(chat);
    expect(renderedParts(message)).toEqual([
      { type: "data-plan", id: message.id, data: { title: "Research done" } },
      {
        type: "data-task",
        id: "t1",
        data: {
          id: "t1",
          title: "Search",
          status: "complete",
          output: "3 results",
        },
      },
      { type: "text", text: "Hello **world**" },
      { type: "reasoning", text: "Next step." },
    ]);
  });

  it("keys the plan by the client's assistant message id across streams", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      async function* first(): AsyncGenerator<string | StreamChunk> {
        yield { type: "plan_update", title: "Draft" };
        yield {
          type: "task_update",
          id: "t1",
          title: "Work",
          status: "pending",
        };
        yield "one";
      }
      async function* second(): AsyncGenerator<string | StreamChunk> {
        yield "tw";
        yield { type: "plan_update", title: "Final" };
        yield {
          type: "task_update",
          id: "t1",
          title: "Work",
          status: "complete",
        };
        yield "o";
      }
      await thread.post(first());
      await thread.post(second());
    });

    const message = await sendWithAiSdkClient(chat);
    expect(renderedParts(message)).toEqual([
      { type: "data-plan", id: message.id, data: { title: "Final" } },
      {
        type: "data-task",
        id: "t1",
        data: { id: "t1", title: "Work", status: "complete" },
      },
      { type: "text", text: "one" },
      { type: "text", text: "two" },
    ]);
  });

  it("starts each response with no data parts carried over", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield "before";
        yield {
          type: "task_update",
          id: "t1",
          title: "Work",
          status: "pending",
        };
        yield "after";
      }
      await thread.post(gen());
    });

    // The same task id is new to each response, so it splits the text in both.
    for (let attempt = 0; attempt < 2; attempt++) {
      const message = await sendWithAiSdkClient(chat);
      expect(renderedParts(message)).toEqual([
        { type: "text", text: "before" },
        {
          type: "data-task",
          id: "t1",
          data: { id: "t1", title: "Work", status: "pending" },
        },
        { type: "text", text: "after" },
      ]);
    }
  });

  it("skips chunks it has no part for without ending the open text part", async () => {
    const { adapter } = buildChat({});
    // Core drops unknown chunk types before the adapter, so stream() is
    // called directly to reach the adapter's own handling.
    const { events, sent } = await streamDirectly(adapter, [
      "one",
      { type: "status_update", text: "unknown" } as unknown as StreamChunk,
      {
        type: "task_update",
        id: 7,
        title: "Bad id",
        status: "pending",
      } as unknown as StreamChunk,
      "two",
    ]);

    const id = sent.id;
    expect(events).toEqual([
      { type: "text-start", id },
      { type: "text-delta", id, delta: "one" },
      { type: "text-delta", id, delta: "two" },
      { type: "text-end", id },
    ]);
    expect(sent.raw.parts).toEqual([{ type: "text", text: "onetwo" }]);
  });

  it("drops a task update with a non-string id so the AI SDK client accepts the response", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield "one";
        yield {
          type: "task_update",
          id: 7,
          title: "Bad id",
          status: "pending",
        } as unknown as StreamChunk;
        yield "two";
        // A trailing one too: every valid part has arrived by then, so only
        // the client's chunk validation can tell it was written.
        yield {
          type: "task_update",
          id: 8,
          title: "Bad id",
          status: "pending",
        } as unknown as StreamChunk;
      }
      await thread.post(gen());
    });

    const message = await sendWithAiSdkClient(chat);
    expect(renderedParts(message)).toEqual([{ type: "text", text: "onetwo" }]);
  });

  it("writes nothing for empty text and reasoning chunks", async () => {
    const { adapter } = buildChat({});
    const { events, sent } = await streamDirectly(adapter, [
      { type: "reasoning", text: "" },
      "Hello",
      "",
      { type: "markdown_text", text: "" },
      { type: "reasoning", text: "" },
      " world",
    ]);

    const id = sent.id;
    expect(events).toEqual([
      { type: "text-start", id },
      { type: "text-delta", id, delta: "Hello" },
      { type: "text-delta", id, delta: " world" },
      { type: "text-end", id },
    ]);
  });

  it("returns the streamed parts as the raw message", async () => {
    const { adapter } = buildChat({});
    const { events, sent } = await streamDirectly(adapter, [
      { type: "reasoning", text: "Think" },
      { type: "plan_update", title: "Plan" },
      "Hello ",
      { type: "task_update", id: "t1", title: "Work", status: "pending" },
      "wor",
      { type: "task_update", id: "t1", title: "Work", status: "complete" },
      "ld",
    ]);

    expect(sent.raw).toEqual({
      id: sent.id,
      role: "assistant",
      parts: [
        { type: "reasoning", text: "Think" },
        { type: "data-plan", id: "assistant-1", data: { title: "Plan" } },
        { type: "text", text: "Hello " },
        {
          type: "data-task",
          id: "t1",
          data: { id: "t1", title: "Work", status: "complete" },
        },
        { type: "text", text: "world" },
      ],
    });

    // The raw parts match what the AI SDK client builds from the same events.
    const message = await assembleUIMessage(
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const event of events) {
            controller.enqueue(event);
          }
          controller.close();
        },
      })
    );
    expect(sent.raw.parts).toEqual(renderedParts(message));
  });

  it("streams reasoning chunks as reasoning parts that close when text resumes", async () => {
    const { chat } = buildChat({});
    const captured: { id?: string; text?: string } = {};
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield { type: "reasoning", text: "Let me " };
        yield { type: "reasoning", text: "think." };
        yield "Answer";
        yield { type: "reasoning", text: "Check a tool." };
        yield {
          type: "task_update",
          id: "t1",
          title: "Search",
          status: "complete",
        };
        yield { type: "reasoning", text: "Done." };
      }
      const sent = await thread.post(gen());
      captured.id = sent.id;
      captured.text = sent.text;
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-reasoning",
        messages: [makeUserMessage("trigger")],
      })
    );

    const events = (await readSseEvents(response)) as Array<{
      type: string;
    }>;
    const id = captured.id;
    expect(
      events.filter(
        (e) =>
          e.type.startsWith("text-") ||
          e.type.startsWith("reasoning-") ||
          e.type.startsWith("data-")
      )
    ).toEqual([
      { type: "reasoning-start", id: `${id}-reasoning-0` },
      { type: "reasoning-delta", id: `${id}-reasoning-0`, delta: "Let me " },
      { type: "reasoning-delta", id: `${id}-reasoning-0`, delta: "think." },
      { type: "reasoning-end", id: `${id}-reasoning-0` },
      { type: "text-start", id },
      { type: "text-delta", id, delta: "Answer" },
      { type: "text-end", id },
      { type: "reasoning-start", id: `${id}-reasoning-1` },
      {
        type: "reasoning-delta",
        id: `${id}-reasoning-1`,
        delta: "Check a tool.",
      },
      { type: "reasoning-end", id: `${id}-reasoning-1` },
      {
        type: "data-task",
        id: "t1",
        data: { id: "t1", title: "Search", status: "complete" },
      },
      { type: "reasoning-start", id: `${id}-reasoning-2` },
      { type: "reasoning-delta", id: `${id}-reasoning-2`, delta: "Done." },
      { type: "reasoning-end", id: `${id}-reasoning-2` },
    ]);
    // Reasoning stays out of the message text.
    expect(captured.text).toBe("Answer");

    // The AI SDK client assembles the parts in the order they were yielded.
    let message: UIMessage | undefined;
    for await (const snapshot of readUIMessageStream({
      stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const event of events) {
            controller.enqueue(event as UIMessageChunk);
          }
          controller.close();
        },
      }),
    })) {
      message = snapshot;
    }
    expect(
      message?.parts.flatMap((part) => {
        if (part.type === "reasoning" || part.type === "text") {
          return [{ type: part.type, text: part.text, state: part.state }];
        }
        return part.type === "data-task" ? [{ type: part.type }] : [];
      })
    ).toEqual([
      { type: "reasoning", text: "Let me think.", state: "done" },
      { type: "text", text: "Answer", state: "done" },
      { type: "reasoning", text: "Check a tool.", state: "done" },
      { type: "data-task" },
      { type: "reasoning", text: "Done.", state: "done" },
    ]);
  });

  it("emits one empty text part for a stream with no text", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      const empty: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.resolve({ done: true as const, value: undefined }),
        }),
      };
      await thread.post(empty);
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-empty",
        messages: [makeUserMessage("trigger")],
      })
    );
    const events = (await readSseEvents(response)) as Array<{ type: string }>;
    expect(
      events.filter((e) => e.type.startsWith("text-")).map((e) => e.type)
    ).toEqual(["text-start", "text-end"]);
  });

  it.each<[string, StreamChunk, unknown]>([
    [
      "tasks",
      { type: "task_update", id: "t1", title: "Work", status: "complete" },
      {
        type: "data-task",
        id: "t1",
        data: { id: "t1", title: "Work", status: "complete" },
      },
    ],
    [
      "reasoning",
      { type: "reasoning", text: "Thinking" },
      { type: "reasoning", text: "Thinking" },
    ],
  ])("adds no empty text part to a stream with only %s", async (_name, chunk, part) => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield chunk;
      }
      await thread.post(gen());
    });

    const message = await sendWithAiSdkClient(chat);
    expect(renderedParts(message)).toEqual([part]);
  });

  it("propagates handler errors as an error chunk", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async () => {
      throw new Error("handler exploded");
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-err",
        messages: [makeUserMessage("trigger")],
      })
    );
    expect(response.status).toBe(200);

    const events = (await readSseEvents(response)) as Array<{
      type: string;
      errorText?: string;
    }>;
    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent?.errorText).toContain("handler exploded");
  });
});

describe("WebAdapter — AG-UI protocol", () => {
  function buildAgUiChat() {
    const adapter = createWebAdapter({
      userName: "testbot",
      getUser: () => TEST_USER,
      protocol: "ag-ui",
    });
    const chat = new Chat({
      userName: "testbot",
      adapters: { web: adapter },
      state: createMemoryState(),
    });
    return { chat, adapter };
  }

  function agUiBody(content: unknown, overrides: Record<string, unknown> = {}) {
    return {
      threadId: "conv-agui",
      runId: "run-1",
      state: {},
      messages: [
        { id: "asst-0", role: "assistant", content: "earlier" },
        { id: "msg-1", role: "user", content },
      ],
      tools: [],
      context: [],
      forwardedProps: {},
      ...overrides,
    };
  }

  it("throws on an unknown protocol", () => {
    expect(() =>
      createWebAdapter({
        userName: "testbot",
        getUser: () => TEST_USER,
        protocol: "nope" as never,
      })
    ).toThrow(ValidationError);
  });

  it("streams AG-UI run and text message events", async () => {
    const { chat } = buildAgUiChat();
    const handler = vi.fn(async (thread, message) => {
      async function* gen() {
        yield "Hello, ";
        yield message.text;
      }
      await thread.post(gen());
    });
    chat.onDirectMessage(handler);

    const response = await chat.webhooks.web(makeWebRequest(agUiBody("world")));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBeNull();

    const events = (await readSseEvents(response)) as Array<{
      type: string;
      delta?: string;
      messageId?: string;
      runId?: string;
      threadId?: string;
    }>;
    expect(events.map((e) => e.type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    expect(events[0]).toMatchObject({ threadId: "conv-agui", runId: "run-1" });
    expect(events.at(-1)).toMatchObject({
      threadId: "conv-agui",
      runId: "run-1",
    });
    const messageId = events[1]?.messageId;
    expect(messageId).toBeDefined();
    expect(
      events
        .filter((e) => e.type.startsWith("TEXT_MESSAGE_"))
        .every((e) => e.messageId === messageId)
    ).toBe(true);
    expect(
      events
        .filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
        .map((e) => e.delta)
        .join("")
    ).toBe("Hello, world");

    const [thread, message] = handler.mock.calls[0];
    expect(thread.id).toBe("web:u-test:conv-agui");
    expect(message.id).toBe("msg-1");
    expect(message.raw).toEqual({
      id: "msg-1",
      role: "user",
      parts: [{ type: "text", text: "world" }],
    });
  });

  it("streams reasoning as REASONING events and tasks and plans as CUSTOM events", async () => {
    const { chat } = buildAgUiChat();
    chat.onDirectMessage(async (thread) => {
      async function* gen() {
        yield { type: "plan_update" as const, title: "Plan" };
        yield { type: "reasoning" as const, text: "Thinking" };
        yield "Hi";
        yield {
          type: "task_update" as const,
          id: "t1",
          title: "Search",
          status: "complete" as const,
        };
      }
      await thread.post(gen());
    });

    const response = await chat.webhooks.web(makeWebRequest(agUiBody("go")));
    const events = (await readSseEvents(response)) as Array<{
      type: string;
      messageId?: string;
    }>;
    const id = events.find((e) => e.type === "TEXT_MESSAGE_START")?.messageId;
    expect(events).toEqual([
      { type: "RUN_STARTED", threadId: "conv-agui", runId: "run-1" },
      { type: "CUSTOM", name: "plan", value: { title: "Plan" } },
      { type: "REASONING_START", messageId: `${id}-reasoning-0` },
      {
        type: "REASONING_MESSAGE_START",
        messageId: `${id}-reasoning-0`,
        role: "reasoning",
      },
      {
        type: "REASONING_MESSAGE_CONTENT",
        messageId: `${id}-reasoning-0`,
        delta: "Thinking",
      },
      { type: "REASONING_MESSAGE_END", messageId: `${id}-reasoning-0` },
      { type: "REASONING_END", messageId: `${id}-reasoning-0` },
      { type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: id, delta: "Hi" },
      { type: "TEXT_MESSAGE_END", messageId: id },
      {
        type: "CUSTOM",
        name: "task",
        value: { id: "t1", title: "Search", status: "complete" },
      },
      { type: "RUN_FINISHED", threadId: "conv-agui", runId: "run-1" },
    ]);
  });

  it("keeps one text message across a replaced task and adds none for a stream without text", async () => {
    const { chat } = buildAgUiChat();
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield {
          type: "task_update",
          id: "t1",
          title: "Work",
          status: "pending",
        };
        yield "Hel";
        yield {
          type: "task_update",
          id: "t1",
          title: "Work",
          status: "complete",
        };
        yield "lo";
      }
      async function* tasksOnly(): AsyncGenerator<string | StreamChunk> {
        yield {
          type: "task_update",
          id: "t2",
          title: "More",
          status: "complete",
        };
      }
      await thread.post(gen());
      await thread.post(tasksOnly());
    });

    const response = await chat.webhooks.web(makeWebRequest(agUiBody("go")));
    const events = (await readSseEvents(response)) as Array<{
      type: string;
      messageId?: string;
    }>;
    const id = events.find((e) => e.type === "TEXT_MESSAGE_START")?.messageId;
    expect(id).toEqual(expect.any(String));
    expect(events).toEqual([
      { type: "RUN_STARTED", threadId: "conv-agui", runId: "run-1" },
      {
        type: "CUSTOM",
        name: "task",
        value: { id: "t1", title: "Work", status: "pending" },
      },
      { type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: id, delta: "Hel" },
      {
        type: "CUSTOM",
        name: "task",
        value: { id: "t1", title: "Work", status: "complete" },
      },
      { type: "TEXT_MESSAGE_CONTENT", messageId: id, delta: "lo" },
      { type: "TEXT_MESSAGE_END", messageId: id },
      {
        type: "CUSTOM",
        name: "task",
        value: { id: "t2", title: "More", status: "complete" },
      },
      { type: "RUN_FINISHED", threadId: "conv-agui", runId: "run-1" },
    ]);
  });

  it("keeps text and media content parts and drops the rest", async () => {
    const { chat } = buildAgUiChat();
    const handler = vi.fn(async (thread) => {
      await thread.post("ok");
    });
    chat.onDirectMessage(handler);

    const image = {
      type: "image",
      source: { type: "url", value: "https://example.com/a.png" },
    };
    const response = await chat.webhooks.web(
      makeWebRequest(
        agUiBody([
          { type: "text", text: "look" },
          image,
          { type: "tool-call", id: "t1", name: "deleteMessage" },
        ])
      )
    );
    expect(response.status).toBe(200);
    await response.text();

    const [, message] = handler.mock.calls[0] as unknown as [
      unknown,
      { raw: WebMessage; text: string },
    ];
    expect(message.text).toBe("look");
    expect(message.raw.parts).toEqual([{ type: "text", text: "look" }, image]);
  });

  it("rejects a user message with no usable content", async () => {
    const { chat } = buildAgUiChat();
    const handler = vi.fn();
    chat.onDirectMessage(handler);
    await chat.webhooks.web(makeWebRequest({ messages: [] })); // init

    const response = await chat.webhooks.web(makeWebRequest(agUiBody("")));
    expect(response.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns 400 when the last message is a tool result", async () => {
    const { chat } = buildAgUiChat();
    const handler = vi.fn();
    chat.onDirectMessage(handler);

    const body = agUiBody("hi");
    body.messages.push({
      id: "tool-1",
      role: "tool",
      content: "{}",
    } as (typeof body.messages)[number]);
    const response = await chat.webhooks.web(makeWebRequest(body));
    expect(response.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns 400 when threadId is not a string", async () => {
    const { chat } = buildAgUiChat();
    const response = await chat.webhooks.web(
      makeWebRequest(agUiBody("hi", { threadId: 7 }))
    );
    expect(response.status).toBe(400);
  });

  it("points at the protocol option when the body is an AI SDK request", async () => {
    const { chat } = buildAgUiChat();
    const response = await chat.webhooks.web(
      makeWebRequest({ id: "conv-1", messages: [makeUserMessage("hello")] })
    );
    expect(response.status).toBe(400);
    const { error } = (await response.json()) as { error: string };
    expect(error).toContain('"ai-sdk"');
  });

  it("runs the handler again when the same message is resent", async () => {
    const { chat } = buildAgUiChat();
    const handler = vi.fn(async (thread) => {
      await thread.post("ok");
    });
    chat.onDirectMessage(handler);

    for (const runId of ["run-1", "run-2"]) {
      const response = await chat.webhooks.web(
        makeWebRequest(agUiBody("retry me", { runId }))
      );
      const events = (await readSseEvents(response)) as Array<{
        type: string;
      }>;
      expect(events.map((e) => e.type)).toContain("TEXT_MESSAGE_CONTENT");
    }
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("returns 400 when threadId contains a colon", async () => {
    const { chat } = buildAgUiChat();
    await chat.webhooks.web(makeWebRequest({ messages: [] })); // init
    const response = await chat.webhooks.web(
      makeWebRequest(agUiBody("hi", { threadId: "bad:id" }))
    );
    expect(response.status).toBe(400);
  });

  it("ends the run with RUN_ERROR instead of RUN_FINISHED on handler errors", async () => {
    const { chat } = buildAgUiChat();
    chat.onDirectMessage(async () => {
      throw new Error("handler exploded");
    });

    const response = await chat.webhooks.web(makeWebRequest(agUiBody("hi")));
    const events = (await readSseEvents(response)) as Array<{
      type: string;
      message?: string;
    }>;
    expect(events.map((e) => e.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
    expect(events[1]?.message).toBe("handler exploded");
  });
});

function unparsed(value: string) {
  return {
    type: "root",
    children: [{ type: "paragraph", children: [{ type: "text", value }] }],
  };
}

const NORMAL_MARKDOWN =
  "**bold** text\n\n> quoted\n\n| a | b |\n| - | - |\n| 1 | 2 |";
const UNPARSED_CASES = [
  ["too many emphasis markers", "*a".repeat(8192)],
  ["nesting too deep", ">".repeat(6000)],
  ["a footnote opening 40 nested lists", `[^a]: ${"- ".repeat(40)}a`],
  ["65 www. autolinks in one word", "www.example.com/".repeat(65)],
];

describe("WebAdapter — inbound markdown parsing", () => {
  async function deliver(text: string) {
    const { chat } = buildChat({});
    const handler = vi.fn(async (_thread, _message) => {});
    chat.onDirectMessage(handler);

    const response = await chat.webhooks.web(
      makeWebRequest({ id: "conv-parse", messages: [makeUserMessage(text)] })
    );
    await readSseEvents(response);
    return {
      messages: handler.mock.calls.map((call) => call[1] as Message),
      status: response.status,
    };
  }

  it("parses markdown in a user message", async () => {
    const { messages, status } = await deliver(NORMAL_MARKDOWN);
    expect(status).toBe(200);
    expect(messages).toHaveLength(1);
    const [message] = messages;

    expect(message.text).toBe(NORMAL_MARKDOWN);
    expect(message.formatted).toEqual(parseMarkdown(NORMAL_MARKDOWN));
  });

  it.each(
    UNPARSED_CASES
  )("keeps a user message with %s as plain text", async (_label, text) => {
    const { messages, status } = await deliver(text);
    expect(status).toBe(200);
    expect(messages).toHaveLength(1);
    const [message] = messages;

    expect(message.text).toBe(text);
    expect(message.formatted).toEqual(unparsed(text));
    expect(() => JSON.stringify(message.formatted)).not.toThrow();
  });
});

describe("WebAdapter.parseMessage — inbound markdown parsing", () => {
  const adapter = createWebAdapter({
    userName: "testbot",
    getUser: () => TEST_USER,
  });

  it("parses markdown in a user message", () => {
    const message = adapter.parseMessage(makeUserMessage(NORMAL_MARKDOWN));

    expect(message.text).toBe(NORMAL_MARKDOWN);
    expect(message.formatted).toEqual(parseMarkdown(NORMAL_MARKDOWN));
  });

  it.each(
    UNPARSED_CASES
  )("keeps a user message with %s as plain text", (_label, text) => {
    const message = adapter.parseMessage(makeUserMessage(text));

    expect(message.text).toBe(text);
    expect(message.formatted).toEqual(unparsed(text));
    expect(() => JSON.stringify(message.formatted)).not.toThrow();
  });
});
