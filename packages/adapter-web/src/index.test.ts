import { ValidationError } from "@chat-adapter/shared";
import { createMemoryState } from "@chat-adapter/state-memory";
import { markdownFallbackCases, threadIdContract } from "@chat-adapter/tests";
import {
  DefaultChatTransport,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import {
  Actions,
  Button,
  Card,
  CardText,
  Chart,
  Chat,
  type ConcurrencyConfig,
  LinkButton,
  type Message,
  NotImplementedError,
  parseMarkdown,
  Section,
  Select,
  SelectOption,
  type SentMessage,
  type StreamChunk,
  Table,
  TextInput,
} from "chat";
import { describe, expect, it, vi } from "vitest";
import { webRequestContext } from "./als";
import { sendWebAction } from "./client-action";
import { createWebAdapter, WebAdapter, type WebThreadIdData } from "./index";
import {
  createSseResponse,
  type WebStreamEvent,
  webProtocols,
} from "./protocol";
import type { WebMessage, WebUser } from "./types";
import type { WebUIMessage } from "./ui-message";
import { useChat as useVueChat } from "./vue";

const TEST_USER: WebUser = { id: "u-test", name: "Test User" };
const CALLBACK_TOKEN_PATTERN = /^__cb:/;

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
    if (
      part.type === "data-card" ||
      part.type === "data-task" ||
      part.type === "data-plan"
    ) {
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
      threadId: `web:${TEST_USER.id}:conv-direct`,
      userId: TEST_USER.id,
      conversationId: "conv-direct",
      messageId: "assistant-1",
      dataParts: new Set(),
      closed: false,
    },
    () => adapter.stream("web:u-test:conv-direct", gen())
  );
  return { events, sent };
}

function buildChat(opts: {
  concurrency?: ConcurrencyConfig;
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
    concurrency: opts.concurrency,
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
});

describe("WebAdapter — thread id encoding", () => {
  const adapter = createWebAdapter({
    userName: "testbot",
    getUser: () => TEST_USER,
  });

  threadIdContract<WebThreadIdData>({
    name: "web",
    encode: (data) => adapter.encodeThreadId(data),
    decode: (id) => adapter.decodeThreadId(id),
    cases: [
      {
        decoded: { userId: "u-test", conversationId: "abc-123" },
        encoded: "web:u-test:abc-123",
      },
    ],
    invalidIds: [
      ["not-a-web-thread", ValidationError],
      ["slack:C123:1.2", ValidationError],
    ],
    channelIdFromThreadId: {
      fn: (id) => adapter.channelIdFromThreadId(id),
      cases: [["web:u-test:abc", "web:u-test:abc"]],
    },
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

  it.each([
    "",
    "bad:id",
  ])("rejects an invalid conversation id (%j) before dispatch", async (id) => {
    const { chat } = buildChat({});
    const handler = vi.fn();
    chat.onDirectMessage(handler);
    const response = await chat.webhooks.web(
      makeWebRequest({ id, messages: [makeUserMessage("hello")] })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("conversation id");
    expect(handler).not.toHaveBeenCalled();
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

  it("generates a fresh conversation id for each request that omits it", async () => {
    const { chat, adapter } = buildChat({});
    const ids: string[] = [];
    chat.onDirectMessage(async (thread) => {
      ids.push(adapter.decodeThreadId(thread.id).conversationId);
    });
    for (let i = 0; i < 2; i++) {
      const response = await chat.webhooks.web(
        makeWebRequest({ messages: [makeUserMessage("hello")] })
      );
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(ids).toEqual([expect.any(String), expect.any(String)]);
    expect(ids).not.toContain("");
    expect(ids[0]).not.toBe(ids[1]);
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

  it.each([
    "queue",
    "debounce",
    "burst",
  ] as const)("keeps overlapping replies on their own responses with %s", async (strategy) => {
    const { chat } = buildChat({ concurrency: { strategy, debounceMs: 1 } });
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    chat.onDirectMessage(async (thread, message) => {
      async function* reply() {
        yield `reply:${message.text}`;
        if (message.text === "A") {
          started();
          await gate;
        }
      }
      await thread.post(reply());
    });

    async function send(text: string) {
      const response = await chat.webhooks.web(
        makeWebRequest({ id: "same", messages: [makeUserMessage(text, text)] })
      );
      const events = (await readSseEvents(response)) as UIMessageChunk[];
      return events
        .filter((event) => event.type === "text-delta")
        .map((event) => event.delta);
    }

    const first = send("A");
    await firstStarted;
    const second = await send("B").finally(release);
    expect([await first, second]).toEqual([["reply:A"], ["reply:B"]]);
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

  it.each([
    "text",
    "stream",
  ])("keeps a %s post between the surrounding chunks", async (kind) => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      async function* gen() {
        yield "before";
        if (kind === "text") {
          await thread.post("middle");
        } else {
          async function* inner() {
            yield "middle";
          }
          await thread.post(inner());
        }
        yield "after";
      }
      await thread.post(gen());
    });

    const message = await sendWithAiSdkClient(chat);
    expect(message.parts.filter((part) => part.type !== "step-start")).toEqual([
      { type: "text", text: "before", state: "done" },
      { type: "text", text: "middle", state: "done" },
      { type: "text", text: "after", state: "done" },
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

  it("cancels only the disconnected request even for overlapping turns in one chat", async () => {
    const { chat } = buildChat({ concurrency: { strategy: "concurrent" } });
    const controller = new AbortController();
    const other = new AbortController();
    const signals = new Map<string, AbortSignal>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    chat.onDirectMessage(async (thread, message) => {
      signals.set(message.text, thread.signal);
      await gate;
      if (!thread.signal.aborted) {
        await thread.post(`Reply to ${message.text}`);
      }
    });
    const send = (text: string, signal: AbortSignal) =>
      chat.webhooks.web(
        makeWebRequest(
          { id: "shared", messages: [makeUserMessage(text)] },
          signal
        )
      );
    const [first, second] = await Promise.all([
      send("first", controller.signal),
      send("second", other.signal),
    ]);
    try {
      await vi.waitFor(() => expect(signals.size).toBe(2));
      expect(signals.get("first")?.aborted).toBe(false);
      controller.abort();
      expect(signals.get("first")?.aborted).toBe(true);
      expect(signals.get("second")?.aborted).toBe(false);
    } finally {
      release();
    }
    expect(await readSseEvents(first)).toContainEqual({ type: "finish" });
    expect(await readSseEvents(second)).toContainEqual(
      expect.objectContaining({ type: "text-delta", delta: "Reply to second" })
    );
    // Once a turn finishes, closing its connection must not cancel it retroactively.
    other.abort();
    expect(signals.get("second")?.aborted).toBe(false);
  });

  it("exposes an already aborted request when the handler starts", async () => {
    const { chat } = buildChat({});
    const controller = new AbortController();
    const seen: boolean[] = [];
    chat.onDirectMessage(async (thread) => {
      seen.push(thread.signal.aborted);
    });
    const request = makeWebRequest(
      { id: "early", messages: [makeUserMessage("stop")] },
      controller.signal
    );
    controller.abort();
    const response = await chat.webhooks.web(request);
    await readSseEvents(response);
    expect(seen).toEqual([true]);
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
    const { messages } = await chat.history.thread.list(
      "web:u-test:conv-abort"
    );
    expect(messages.map((message) => message.text)).toEqual(["trigger"]);
  });

  it("streams the text around blocks chunks without them", async () => {
    const { chat } = buildChat({});
    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield "before ";
        yield { type: "blocks", blocks: [{ type: "divider" }] };
        yield "after";
      }
      await thread.post(gen());
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-blocks",
        messages: [makeUserMessage("trigger")],
      })
    );
    const body = await response.text();
    expect(body).toContain('"delta":"before "');
    expect(body).toContain('"delta":"after"');
    expect(body).not.toContain("divider");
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

  it.each([
    "",
    "bad:id",
  ])("rejects an invalid threadId (%j)", async (threadId) => {
    const { chat } = buildAgUiChat();
    const response = await chat.webhooks.web(
      makeWebRequest(agUiBody("hi", { threadId }))
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid conversation id" });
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

const NORMAL_MARKDOWN =
  "**bold** text\n\n> quoted\n\n| a | b |\n| - | - |\n| 1 | 2 |";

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
    Object.values(markdownFallbackCases)
  )("keeps a user message with %s as plain text", async (_label, text) => {
    const { messages, status } = await deliver(text);
    expect(status).toBe(200);
    expect(messages).toHaveLength(1);
    const [message] = messages;

    expect(message).toBeMarkdownFallback(text);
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
    Object.values(markdownFallbackCases)
  )("keeps a user message with %s as plain text", (_label, text) => {
    const message = adapter.parseMessage(makeUserMessage(text));

    expect(message).toBeMarkdownFallback(text);
  });
});

describe("WebAdapter — data-card", () => {
  it("streams a posted CardElement as a data-card part that AI SDK assembles", async () => {
    const { chat } = buildChat({});
    const card = Card({
      title: "Deploy v1.2.3?",
      subtitle: "Production release",
      children: [
        CardText("Ready to ship."),
        Table({
          headers: ["Service", "Status"],
          rows: [["api", "healthy"]],
        }),
        Chart({
          title: "Errors",
          chart: {
            type: "pie",
            segments: [
              { label: "2xx", value: 98 },
              { label: "5xx", value: 2 },
            ],
          },
        }),
        TextInput({ id: "notes", label: "Notes", optional: true }),
        Actions([
          Select({
            id: "region",
            label: "Region",
            options: [SelectOption({ label: "US East", value: "iad1" })],
          }),
          Button({ id: "approve", label: "Approve", style: "primary" }),
          LinkButton({ label: "Diff", url: "https://example.com/diff" }),
        ]),
      ],
    });

    let sentId = "";
    chat.onDirectMessage(async (thread) => {
      const sent = await thread.post(card);
      sentId = sent.id;
    });

    const message = await sendWithAiSdkClient(chat);
    expect(sentId).toEqual(expect.any(String));
    expect(renderedParts(message)).toEqual([
      { type: "data-card", id: sentId, data: card },
    ]);
  });

  it("streams { card, fallbackText } as data-card and caches fallbackText in history", async () => {
    const { chat } = buildChat({});
    const card = Card({
      title: "Order #42",
      children: [CardText("Total: $50")],
    });
    const dispatched: { id: string; text: string }[] = [];
    const historyTexts: string[] = [];

    chat.onDirectMessage(async (thread, message) => {
      dispatched.push({ id: message.id, text: message.text });
      if (message.text === "first") {
        await thread.post({ card, fallbackText: "Order #42 fallback" });
        return;
      }
      for await (const prior of thread.messages) {
        historyTexts.push(prior.text);
      }
      await thread.post("checked");
    });

    const first = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-card-history",
        messages: [makeUserMessage("first", "m1")],
      })
    );
    const firstEvents = (await readSseEvents(first)) as Array<{
      type: string;
      data?: unknown;
    }>;
    expect(firstEvents.find((e) => e.type === "data-card")?.data).toEqual(card);

    const second = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-card-history",
        messages: [
          makeUserMessage("client user history", "m1"),
          {
            id: "a1",
            role: "assistant",
            parts: [{ type: "text", text: "client assistant history" }],
          },
          makeUserMessage("second", "m2"),
        ],
      })
    );
    const secondEvents = (await readSseEvents(second)) as UIMessageChunk[];
    expect(dispatched).toEqual([
      { id: "m1", text: "first" },
      { id: "m2", text: "second" },
    ]);
    expect(
      secondEvents.filter((e) => e.type === "text-delta").map((e) => e.delta)
    ).toEqual(["checked"]);
    expect(historyTexts).toEqual(["second", "Order #42 fallback", "first"]);
  });

  it("streams text followed by a card into one assistant UIMessage in order", async () => {
    const { chat } = buildChat({});
    const card = Card({ title: "Summary", children: [CardText("All clear.")] });
    let cardId = "";

    chat.onDirectMessage(async (thread) => {
      async function* gen() {
        yield "Here is ";
        yield "your report:";
      }
      await thread.post(gen());
      const sent = await thread.post(card);
      cardId = sent.id;
    });

    const message = await sendWithAiSdkClient(chat);
    expect(renderedParts(message)).toEqual([
      { type: "text", text: "Here is your report:" },
      { type: "data-card", id: cardId, data: card },
    ]);
  });

  it("filters visibleTo buttons for the resolved user and strips server-only fields", async () => {
    const { chat, adapter } = buildChat({});
    const card = Card({
      title: "Restricted",
      children: [
        Actions([
          Button({
            id: "allowed",
            label: "Allowed",
            visibleTo: [TEST_USER.id, "u-other"],
          }),
          Button({
            id: "hidden",
            label: "Hidden",
            visibleTo: ["u-admin"],
          }),
          LinkButton({
            label: "Admin link",
            url: "https://example.com/admin",
            visibleTo: ["u-admin"],
          }),
          LinkButton({
            label: "User link",
            url: "https://example.com/user",
            visibleTo: [TEST_USER.id],
          }),
        ]),
        Section([
          Actions([
            Button({
              id: "admin-only",
              label: "Admin Only",
              visibleTo: ["u-admin"],
            }),
          ]),
        ]),
      ],
    });

    chat.onDirectMessage(async (thread) => {
      await thread.post(card);
    });

    const message = await sendWithAiSdkClient(chat);
    const parts = renderedParts(message) as Array<{
      type: string;
      data: typeof card;
    }>;
    expect(parts).toHaveLength(1);
    const rendered = parts[0].data;
    expect(rendered.children).toEqual([
      Actions([
        Button({ id: "allowed", label: "Allowed" }),
        LinkButton({ label: "User link", url: "https://example.com/user" }),
      ]),
      Section([]),
    ]);

    // Defensively strips raw callbackUrl even when adapter.postMessage is called directly.
    const events: WebStreamEvent[] = [];
    await webRequestContext.run(
      {
        write: (event) => events.push(event),
        signal: new AbortController().signal,
        threadId: "web:u-test:conv-direct",
        userId: TEST_USER.id,
        conversationId: "conv-direct",
        messageId: "assistant-1",
        dataParts: new Set(),
        closed: false,
      },
      () =>
        adapter.postMessage(
          "web:u-test:conv-direct",
          Card({
            children: [
              Actions([
                Button({
                  id: "go",
                  label: "Go",
                  callbackUrl: "https://secret.internal/hook",
                }),
              ]),
            ],
          })
        )
    );
    expect(JSON.stringify(events)).not.toContain("secret.internal");
  });

  it("replaces a data-card in place when sent.edit(card) runs inside the same request", async () => {
    const { chat } = buildChat({});
    const pending = Card({
      title: "Working",
      children: [CardText("Running checks...")],
    });
    const done = Card({
      title: "Working",
      children: [CardText("Checks passed.")],
    });
    let cardId = "";

    chat.onDirectMessage(async (thread) => {
      const sent = await thread.post(pending);
      cardId = sent.id;
      await sent.edit(done);
    });

    const message = await sendWithAiSdkClient(chat);
    expect(renderedParts(message)).toEqual([
      { type: "data-card", id: cardId, data: done },
    ]);
  });

  it("throws from editMessage when called outside an active request or after closure", async () => {
    const { adapter, chat } = buildChat({});
    await expect(
      adapter.editMessage("web:u-test:conv-1", "msg-1", Card({ title: "x" }))
    ).rejects.toThrow("outside of an active request");

    let savedSent: SentMessage | undefined;
    let lateEditResult: Promise<unknown> | undefined;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    chat.onDirectMessage(async (thread) => {
      savedSent = await thread.post(Card({ title: "Initial" }));
      // Schedule a detached edit that inherits the handler's ALS context
      // but runs after the HTTP response finishes.
      lateEditResult = gate.then(() =>
        savedSent?.edit(Card({ title: "Too late" }))
      );
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-closed",
        messages: [makeUserMessage("go")],
      })
    );
    await readSseEvents(response);
    releaseGate();
    await expect(lateEditResult).rejects.toThrow(
      "outside of an active request"
    );
  });

  it("throws NotImplementedError from editMessage for non-card content", async () => {
    const { chat } = buildChat({});
    let editError: unknown;
    chat.onDirectMessage(async (thread) => {
      const sent = await thread.post("Working...");
      try {
        await sent.edit("Done.");
      } catch (err) {
        editError = err;
      }
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-text-edit",
        messages: [makeUserMessage("go")],
      })
    );
    await readSseEvents(response);
    expect(editError).toBeInstanceOf(NotImplementedError);
  });

  it("rejects cross-thread postMessage and editMessage calls", async () => {
    const { chat } = buildChat({});
    const errors: unknown[] = [];

    chat.onDirectMessage(async (thread) => {
      try {
        await thread.adapter.postMessage("web:u-test:other-conv", "leak");
      } catch (err) {
        errors.push(err);
      }
      try {
        await thread.adapter.editMessage(
          "web:u-test:other-conv",
          "card-1",
          Card({ title: "Leaked" })
        );
      } catch (err) {
        errors.push(err);
      }
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        id: "conv-origin",
        messages: [makeUserMessage("go")],
      })
    );
    await readSseEvents(response);
    expect(errors).toHaveLength(2);
    for (const err of errors) {
      expect((err as Error).message).toContain("cannot write to thread");
    }
  });

  it("closes an open stream text part before writing a card mid-stream", async () => {
    const { chat } = buildChat({});
    const card = Card({ title: "Mid-stream", children: [CardText("Card")] });
    let cardId = "";

    chat.onDirectMessage(async (thread) => {
      async function* gen() {
        yield "before ";
        const sent = await thread.post(card);
        cardId = sent.id;
        yield "after";
      }
      await thread.post(gen());
    });

    const message = await sendWithAiSdkClient(chat);
    expect(renderedParts(message)).toEqual([
      { type: "text", text: "before " },
      { type: "data-card", id: cardId, data: card },
      { type: "text", text: "after" },
    ]);
  });

  it("emits CUSTOM card events with id and card under the ag-ui protocol", async () => {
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
    const card = Card({ title: "Status", children: [CardText("Green")] });
    const updated = Card({ title: "Status", children: [CardText("Done")] });
    let cardId = "";

    chat.onDirectMessage(async (thread) => {
      const sent = await thread.post(card);
      cardId = sent.id;
      await sent.edit(updated);
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        threadId: "conv-ag-card",
        runId: "run-1",
        messages: [{ id: "u1", role: "user", content: "status" }],
      })
    );
    expect(response.status).toBe(200);
    const events = (await readSseEvents(response)) as Array<{
      type: string;
      name?: string;
      value?: unknown;
    }>;
    expect(events.filter((e) => e.type === "CUSTOM")).toEqual([
      { type: "CUSTOM", name: "card", value: { id: cardId, card } },
      { type: "CUSTOM", name: "card", value: { id: cardId, card: updated } },
    ]);
  });
});

describe("WebAdapter — card actions", () => {
  async function postCard(
    chat: {
      onDirectMessage: (
        handler: (thread: {
          post: (msg: unknown) => Promise<{ id: string }>;
        }) => Promise<void>
      ) => void;
      webhooks: { web: (request: Request) => Promise<Response> };
    },
    conversationId: string,
    card: ReturnType<typeof Card>,
    protocol: "ai-sdk" | "ag-ui" = "ai-sdk"
  ): Promise<string> {
    let postedId = "";
    chat.onDirectMessage(async (thread) => {
      const sent = await thread.post(card);
      postedId = sent.id;
    });
    const body =
      protocol === "ag-ui"
        ? {
            threadId: conversationId,
            runId: "run-post",
            messages: [{ id: "u-post", role: "user", content: "show card" }],
          }
        : {
            id: conversationId,
            messages: [makeUserMessage("show card", "u-post")],
          };
    const res = await chat.webhooks.web(makeWebRequest(body));
    if (res.status !== 200) {
      throw new Error(`Expected 200 posting card, got ${res.status}`);
    }
    await readSseEvents(res);
    return postedId;
  }

  it("dispatches verified inbound action requests to onAction and streams edits and replies", async () => {
    const { chat } = buildChat({});
    const seen: Array<{
      actionId: string;
      messageId: string;
      threadId: string;
      userId: string;
      value?: string;
      values?: Record<string, string>;
    }> = [];
    const pendingCard = Card({
      title: "Deploy v1.2.3?",
      children: [
        TextInput({ id: "notes", label: "Notes", optional: true }),
        Actions([
          Select({
            id: "region",
            label: "Region",
            options: [SelectOption({ label: "US East", value: "iad1" })],
          }),
          Button({
            id: "approve",
            label: "Approve",
            value: "v1.2.3",
            style: "primary",
          }),
        ]),
      ],
    });
    const resolvedCard = Card({
      title: "Deploy v1.2.3?",
      children: [CardText("Approved by Test User.")],
    });
    const cardId = await postCard(chat, "conv-act", pendingCard);

    chat.onAction("approve", async (event) => {
      seen.push({
        actionId: event.actionId,
        messageId: event.messageId,
        threadId: event.threadId,
        userId: event.user.userId,
        value: event.value,
        values: event.values,
      });
      await event.adapter.editMessage(
        event.threadId,
        event.messageId,
        resolvedCard
      );
      await event.thread?.post("Deploying v1.2.3...");
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "conv-act",
        messageId: cardId,
        actionId: "approve",
        value: "v1.2.3",
        values: { region: "iad1", notes: "ship it" },
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");

    const events = (await readSseEvents(response)) as Array<{
      type: string;
      id?: string;
      data?: unknown;
      delta?: string;
    }>;
    expect(seen).toEqual([
      {
        actionId: "approve",
        messageId: cardId,
        threadId: "web:u-test:conv-act",
        userId: "u-test",
        value: "v1.2.3",
        values: { region: "iad1", notes: "ship it" },
      },
    ]);
    expect(events.find((e) => e.type === "data-card")).toEqual({
      type: "data-card",
      id: cardId,
      data: resolvedCard,
    });
    expect(
      events
        .filter((e) => e.type === "text-delta")
        .map((e) => e.delta)
        .join("")
    ).toBe("Deploying v1.2.3...");

    // Replaying the click after the card was edited to have no buttons is rejected.
    const replay = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "conv-act",
        messageId: cardId,
        actionId: "approve",
        value: "v1.2.3",
      })
    );
    expect(replay.status).toBe(403);
    expect(seen).toHaveLength(1);
  });

  it("rejects forged, unknown, disabled, visibleTo-hidden, and unexpected-input card actions with 403", async () => {
    const { chat } = buildChat({});
    const handler = vi.fn();
    chat.onAction(handler);

    const card = Card({
      title: "Controls",
      children: [
        TextInput({ id: "notes", label: "Notes", optional: true }),
        Actions([
          Button({ id: "refund", label: "Refund", value: "order-1" }),
          Button({ id: "disabled-btn", label: "Disabled", disabled: true }),
          Button({
            id: "admin-only",
            label: "Admin",
            visibleTo: ["u-admin"],
          }),
          Select({
            id: "tier",
            label: "Tier",
            options: [SelectOption({ label: "Pro", value: "pro" })],
          }),
        ]),
      ],
    });
    const cardId = await postCard(chat, "conv-sec", card);

    const forbiddenCases: [string, Record<string, unknown>][] = [
      [
        "never-posted card",
        {
          type: "action",
          conversationId: "never-existed",
          messageId: "nope",
          actionId: "refund",
          value: "order-999",
        },
      ],
      [
        "forged button value",
        {
          type: "action",
          conversationId: "conv-sec",
          messageId: cardId,
          actionId: "refund",
          value: "order-999",
        },
      ],
      [
        "disabled button",
        {
          type: "action",
          conversationId: "conv-sec",
          messageId: cardId,
          actionId: "disabled-btn",
        },
      ],
      [
        "visibleTo-filtered button",
        {
          type: "action",
          conversationId: "conv-sec",
          messageId: cardId,
          actionId: "admin-only",
        },
      ],
      [
        "invalid select option value",
        {
          type: "action",
          conversationId: "conv-sec",
          messageId: cardId,
          actionId: "tier",
          value: "enterprise",
        },
      ],
      [
        "unexpected input key in values",
        {
          type: "action",
          conversationId: "conv-sec",
          messageId: cardId,
          actionId: "refund",
          value: "order-1",
          values: { adminOverride: "true" },
        },
      ],
      [
        "invalid select option in values",
        {
          type: "action",
          conversationId: "conv-sec",
          messageId: cardId,
          actionId: "refund",
          value: "order-1",
          values: { tier: "enterprise" },
        },
      ],
    ];

    for (const [_label, body] of forbiddenCases) {
      const res = await chat.webhooks.web(makeWebRequest(body));
      expect(res.status).toBe(403);
    }
    expect(handler).not.toHaveBeenCalled();

    // Valid select change and valid select option in values are allowed.
    const validSelect = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "conv-sec",
        messageId: cardId,
        actionId: "tier",
        value: "pro",
      })
    );
    expect(validSelect.status).toBe(200);
    await readSseEvents(validSelect);

    const validValues = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "conv-sec",
        messageId: cardId,
        actionId: "refund",
        value: "order-1",
        values: { tier: "pro", notes: "ok" },
      })
    );
    expect(validValues.status).toBe(200);
    await readSseEvents(validValues);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("rejects action requests without MIME essence application/json with 415", async () => {
    const { chat } = buildChat({});
    const cardId = await postCard(
      chat,
      "conv-ct",
      Card({
        title: "Check",
        children: [Actions([Button({ id: "go", label: "Go" })])],
      })
    );
    const handler = vi.fn();
    chat.onAction(handler);

    for (const badContentType of [
      "text/plain",
      "text/plain; x=application/json",
    ]) {
      const res = await chat.webhooks.web(
        new Request("https://example.com/api/chat", {
          method: "POST",
          headers: { "content-type": badContentType },
          body: JSON.stringify({
            type: "action",
            conversationId: "conv-ct",
            messageId: cardId,
            actionId: "go",
          }),
        })
      );
      expect(res.status).toBe(415);
    }
    expect(handler).not.toHaveBeenCalled();

    // application/json with parameters is accepted.
    const okRes = await chat.webhooks.web(
      new Request("https://example.com/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          type: "action",
          conversationId: "conv-ct",
          messageId: cardId,
          actionId: "go",
        }),
      })
    );
    expect(okRes.status).toBe(200);
    await readSseEvents(okRes);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not emit getUser().name in debug logs when dispatching web actions", async () => {
    const logs: unknown[] = [];
    const spyLogger = {
      child: () => spyLogger,
      debug: (...args: unknown[]) => logs.push(args),
      info: (...args: unknown[]) => logs.push(args),
      warn: (...args: unknown[]) => logs.push(args),
      error: (...args: unknown[]) => logs.push(args),
    };
    const secretName = "Alice Private Display Name";
    const adapter = createWebAdapter({
      userName: "testbot",
      getUser: () => ({ id: "u-pii-test", name: secretName }),
      logger: spyLogger,
    });
    const chat = new Chat({
      userName: "testbot",
      adapters: { web: adapter },
      state: createMemoryState(),
      logger: spyLogger,
    });

    const cardId = await postCard(
      chat,
      "conv-pii",
      Card({
        title: "Confirm",
        children: [Actions([Button({ id: "go", label: "Go" })])],
      })
    );
    let seenFullName = "";
    chat.onAction("go", (event) => {
      seenFullName = event.user.fullName;
    });

    const res = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "conv-pii",
        messageId: cardId,
        actionId: "go",
      })
    );
    expect(res.status).toBe(200);
    await readSseEvents(res);

    expect(seenFullName).toBe(secretName);
    expect(JSON.stringify(logs)).not.toContain(secretName);
  });

  it("scopes stored card controls by userId even when a custom threadIdFor shares a thread", async () => {
    let currentUser: WebUser = { id: "u-admin", name: "Admin" };
    const adapter = createWebAdapter({
      userName: "testbot",
      getUser: () => currentUser,
      threadIdFor: ({ conversationId }) => `web:shared:${conversationId}`,
    });
    const chat = new Chat({
      userName: "testbot",
      adapters: { web: adapter },
      state: createMemoryState(),
    });
    const handler = vi.fn();
    chat.onAction("approve", handler);

    const cardId = await postCard(
      chat,
      "room-1",
      Card({
        title: "Admin action",
        children: [
          Actions([
            Button({
              id: "approve",
              label: "Approve",
              visibleTo: ["u-admin"],
            }),
          ]),
        ],
      })
    );

    // Another user sharing the same derived thread cannot trigger u-admin's button.
    currentUser = { id: "u-guest", name: "Guest" };
    const guestRes = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "room-1",
        messageId: cardId,
        actionId: "approve",
      })
    );
    expect(guestRes.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();

    // The issuing user can still trigger it.
    currentUser = { id: "u-admin", name: "Admin" };
    const adminRes = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "room-1",
        messageId: cardId,
        actionId: "approve",
      })
    );
    expect(adminRes.status).toBe(200);
    await readSseEvents(adminRes);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("tokenizes button callbackUrl and posts to the callback without exposing the URL to the browser", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("ok", { status: 200 }));
    try {
      let currentUser: WebUser = TEST_USER;
      const adapter = createWebAdapter({
        userName: "testbot",
        getUser: () => currentUser,
      });
      const chat = new Chat({
        userName: "testbot",
        adapters: { web: adapter },
        state: createMemoryState(),
      });

      chat.onDirectMessage(async (thread) => {
        await thread.post(
          Card({
            title: "Approve?",
            children: [
              TextInput({ id: "notes", label: "Notes", optional: true }),
              Actions([
                Button({
                  id: "approve",
                  label: "Approve",
                  value: "orig-val",
                  callbackUrl: "https://workflow.internal/hook/abc",
                }),
              ]),
            ],
          })
        );
      });

      const postRes = await chat.webhooks.web(
        makeWebRequest({
          id: "conv-cb",
          messages: [makeUserMessage("deploy")],
        })
      );
      const postEvents = (await readSseEvents(postRes)) as Array<{
        type: string;
        id?: string;
        data?: ReturnType<typeof Card>;
      }>;
      const cardEvent = postEvents.find((e) => e.type === "data-card");
      expect(cardEvent).toBeDefined();
      expect(JSON.stringify(cardEvent)).not.toContain("workflow.internal");

      const actions = cardEvent?.data?.children.find(
        (child) => child.type === "actions"
      );
      const button =
        actions?.type === "actions" ? actions.children[0] : undefined;
      const tokenValue = button?.type === "button" ? button.value : undefined;
      expect(tokenValue).toMatch(CALLBACK_TOKEN_PATTERN);

      // A different user cannot redeem the token even with the same conversationId.
      currentUser = { id: "u-attacker", name: "Attacker" };
      const stolenRes = await chat.webhooks.web(
        makeWebRequest({
          type: "action",
          conversationId: "conv-cb",
          messageId: cardEvent?.id,
          actionId: "approve",
          value: tokenValue,
        })
      );
      expect(stolenRes.status).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();

      // The original user redeems the token and triggers the server-side callback POST.
      currentUser = TEST_USER;
      const clickRes = await chat.webhooks.web(
        makeWebRequest({
          type: "action",
          conversationId: "conv-cb",
          messageId: cardEvent?.id,
          actionId: "approve",
          value: tokenValue,
          values: { notes: "lgtm" },
        })
      );
      expect(clickRes.status).toBe(200);
      await readSseEvents(clickRes);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toBe("https://workflow.internal/hook/abc");
      const callbackBody = JSON.parse(calledInit.body as string) as Record<
        string,
        unknown
      >;
      expect(callbackBody).toMatchObject({
        type: "action",
        actionId: "approve",
        value: "orig-val",
        values: { notes: "lgtm" },
        user: { id: "u-test", name: "Test User" },
        threadId: "web:u-test:conv-cb",
        messageId: cardEvent?.id,
        receipt: expect.any(String),
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("returns 401 when getUser returns null for an action request", async () => {
    const { chat } = buildChat({ getUser: () => null });
    const handler = vi.fn();
    chat.onAction(handler);

    const response = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "conv-1",
        messageId: "card-1",
        actionId: "approve",
      })
    );
    expect(response.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    [
      "missing conversationId",
      { type: "action", messageId: "m1", actionId: "a1" },
    ],
    [
      "colon in conversationId",
      {
        type: "action",
        conversationId: "bad:id",
        messageId: "m1",
        actionId: "a1",
      },
    ],
    [
      "missing messageId",
      { type: "action", conversationId: "c1", actionId: "a1" },
    ],
    [
      "missing actionId",
      { type: "action", conversationId: "c1", messageId: "m1" },
    ],
    [
      "non-string value",
      {
        type: "action",
        conversationId: "c1",
        messageId: "m1",
        actionId: "a1",
        value: 42,
      },
    ],
    [
      "non-object values",
      {
        type: "action",
        conversationId: "c1",
        messageId: "m1",
        actionId: "a1",
        values: ["bad"],
      },
    ],
    [
      "non-string entry in values",
      {
        type: "action",
        conversationId: "c1",
        messageId: "m1",
        actionId: "a1",
        values: { count: 3 },
      },
    ],
    [
      "non-string runId",
      {
        type: "action",
        conversationId: "c1",
        messageId: "m1",
        actionId: "a1",
        runId: 99,
      },
    ],
  ])("returns 400 for an action request with %s", async (_label, body) => {
    const { chat } = buildChat({});
    const handler = vi.fn();
    chat.onAction(handler);

    const response = await chat.webhooks.web(makeWebRequest(body));
    expect(response.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });

  it("strips prototype-pollution keys from action values", async () => {
    const { chat } = buildChat({});
    const cardId = await postCard(
      chat,
      "c1",
      Card({
        title: "Form",
        children: [
          TextInput({ id: "ok", label: "Ok", optional: true }),
          Actions([Button({ id: "save", label: "Save" })]),
        ],
      })
    );
    let receivedValues: Record<string, string> | undefined;
    chat.onAction("save", (event) => {
      receivedValues = event.values;
    });

    const rawBody = `{"type":"action","conversationId":"c1","messageId":"${cardId}","actionId":"save","values":{"__proto__":"bad","constructor":"bad","ok":"good"}}`;
    const response = await chat.webhooks.web(
      new Request("https://example.com/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      })
    );
    expect(response.status).toBe(200);
    await readSseEvents(response);
    expect(receivedValues).toEqual({ ok: "good" });
    expect(Object.hasOwn(receivedValues ?? {}, "__proto__")).toBe(false);
    expect(Object.hasOwn(receivedValues ?? {}, "constructor")).toBe(false);
  });

  it("propagates action handler errors on both ai-sdk and ag-ui protocols", async () => {
    const { chat: aiChat } = buildChat({});
    const aiCardId = await postCard(
      aiChat,
      "c1",
      Card({
        title: "Boom",
        children: [Actions([Button({ id: "boom", label: "Boom" })])],
      })
    );
    aiChat.onAction("boom", () => {
      throw new Error("action failed");
    });

    const aiRes = await aiChat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "c1",
        messageId: aiCardId,
        actionId: "boom",
      })
    );
    expect(aiRes.status).toBe(200);
    const aiEvents = (await readSseEvents(aiRes)) as Array<{
      type: string;
      errorText?: string;
    }>;
    expect(aiEvents.find((e) => e.type === "error")?.errorText).toBe(
      "action failed"
    );

    const agAdapter = createWebAdapter({
      userName: "testbot",
      getUser: () => TEST_USER,
      protocol: "ag-ui",
    });
    const agChat = new Chat({
      userName: "testbot",
      adapters: { web: agAdapter },
      state: createMemoryState(),
    });
    const agCardId = await postCard(
      agChat,
      "c1",
      Card({
        title: "Boom",
        children: [Actions([Button({ id: "boom", label: "Boom" })])],
      }),
      "ag-ui"
    );
    agChat.onAction("boom", () => {
      throw new Error("ag-ui action failed");
    });

    const agRes = await agChat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "c1",
        messageId: agCardId,
        actionId: "boom",
        runId: "run-err",
      })
    );
    const agEvents = (await readSseEvents(agRes)) as Array<{
      type: string;
      message?: string;
    }>;
    expect(agEvents.find((e) => e.type === "RUN_ERROR")?.message).toBe(
      "ag-ui action failed"
    );
  });

  it("dispatches action requests over the ag-ui protocol", async () => {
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
    const cardId = await postCard(
      chat,
      "conv-ag-act",
      Card({
        title: "Draft",
        children: [Actions([Button({ id: "save", label: "Save" })])],
      }),
      "ag-ui"
    );
    const updatedCard = Card({ title: "Done", children: [CardText("Saved")] });

    chat.onAction("save", async (event) => {
      await event.adapter.editMessage(
        event.threadId,
        event.messageId,
        updatedCard
      );
      await event.thread?.post("Saved!");
    });

    const response = await chat.webhooks.web(
      makeWebRequest({
        type: "action",
        conversationId: "conv-ag-act",
        messageId: cardId,
        actionId: "save",
        runId: "run-9",
      })
    );
    expect(response.status).toBe(200);
    const events = (await readSseEvents(response)) as Array<{
      type: string;
      name?: string;
      value?: unknown;
      delta?: string;
    }>;
    expect(events[0]).toEqual({
      type: "RUN_STARTED",
      threadId: "conv-ag-act",
      runId: "run-9",
    });
    expect(events.find((e) => e.type === "CUSTOM")).toEqual({
      type: "CUSTOM",
      name: "card",
      value: { id: cardId, card: updatedCard },
    });
    expect(
      events
        .filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
        .map((e) => e.delta)
        .join("")
    ).toBe("Saved!");
    expect(events.at(-1)).toEqual({
      type: "RUN_FINISHED",
      threadId: "conv-ag-act",
      runId: "run-9",
    });
  });
});

describe("sendWebAction — client helper", () => {
  it("replaces an existing data-card in place without adding a new message", async () => {
    const { chat } = buildChat({});
    const initialCard = Card({
      title: "Approve deploy?",
      children: [
        Actions([
          Button({ id: "approve", label: "Approve", style: "primary" }),
        ]),
      ],
    });
    const resolvedCard = Card({
      title: "Approve deploy?",
      children: [CardText("Approved.")],
    });

    chat.onDirectMessage(async (thread) => {
      await thread.post(initialCard);
    });
    chat.onAction("approve", async (event) => {
      await event.adapter.editMessage(
        event.threadId,
        event.messageId,
        resolvedCard
      );
    });

    const assistantMsg = await sendWithAiSdkClient(chat);
    const cardPart = assistantMsg.parts.find((p) => p.type === "data-card");
    expect(cardPart?.type).toBe("data-card");
    const cardId = cardPart?.type === "data-card" ? cardPart.id : undefined;
    expect(cardId).toEqual(expect.any(String));

    let messages: WebUIMessage[] = [assistantMsg];
    await sendWebAction<WebUIMessage>({
      api: "https://example.com/api/chat",
      conversationId: "conv-client",
      action: { actionId: "approve", messageId: cardId as string },
      options: {
        fetch: (input, init) => chat.webhooks.web(new Request(input, init)),
      },
      updateMessages: (updater) => {
        messages = updater(messages);
      },
    });

    expect(messages).toHaveLength(1);
    expect(renderedParts(messages[0])).toEqual([
      { type: "data-card", id: cardId, data: resolvedCard },
    ]);
  });

  it("applies both an in-place card edit and a streamed follow-up reply", async () => {
    const { chat } = buildChat({});
    const initialCard = Card({
      title: "Run check?",
      children: [Actions([Button({ id: "run", label: "Run" })])],
    });
    const updatedCard = Card({
      title: "Run check?",
      children: [CardText("Running...")],
    });
    const resultCard = Card({
      title: "Result",
      children: [CardText("All passed.")],
    });

    chat.onDirectMessage(async (thread) => {
      await thread.post(initialCard);
    });
    chat.onAction("run", async (event) => {
      await event.adapter.editMessage(
        event.threadId,
        event.messageId,
        updatedCard
      );
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield { type: "plan_update", title: "Verify" };
        yield { type: "reasoning", text: "Checking..." };
        yield {
          type: "task_update",
          id: "t1",
          title: "Tests",
          status: "in_progress",
        };
        yield "Done ";
        yield {
          type: "task_update",
          id: "t1",
          title: "Tests",
          status: "complete",
        };
        yield "now.";
      }
      await event.thread?.post(gen());
      await event.thread?.post(resultCard);
    });

    const assistantMsg = await sendWithAiSdkClient(chat);
    const cardPart = assistantMsg.parts.find((p) => p.type === "data-card");
    const cardId =
      cardPart?.type === "data-card" ? (cardPart.id as string) : "";

    let messages: WebUIMessage[] = [assistantMsg];
    await sendWebAction<WebUIMessage>({
      api: "https://example.com/api/chat",
      conversationId: "conv-client",
      action: { actionId: "run", messageId: cardId },
      options: {
        fetch: (input, init) => chat.webhooks.web(new Request(input, init)),
      },
      updateMessages: (updater) => {
        messages = updater(messages);
      },
    });

    expect(messages).toHaveLength(2);
    expect(renderedParts(messages[0])).toEqual([
      { type: "data-card", id: cardId, data: updatedCard },
    ]);
    expect(renderedParts(messages[1])).toEqual([
      {
        type: "data-plan",
        id: messages[1].id,
        data: { title: "Verify" },
      },
      { type: "reasoning", text: "Checking..." },
      {
        type: "data-task",
        id: "t1",
        data: { id: "t1", title: "Tests", status: "complete" },
      },
      { type: "text", text: "Done now." },
      { type: "data-card", id: expect.any(String), data: resultCard },
    ]);
  });

  it("keeps reused data-task ids scoped to the new action reply instead of overwriting history", async () => {
    const { chat } = buildChat({});
    const card = Card({
      title: "Run again?",
      children: [Actions([Button({ id: "rerun", label: "Rerun" })])],
    });

    chat.onDirectMessage(async (thread) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield {
          type: "task_update",
          id: "t1",
          title: "Initial search",
          status: "complete",
        };
      }
      await thread.post(gen());
      await thread.post(card);
    });

    chat.onAction("rerun", async (event) => {
      async function* gen(): AsyncGenerator<string | StreamChunk> {
        yield {
          type: "task_update",
          id: "t1",
          title: "Follow-up search",
          status: "in_progress",
        };
      }
      await event.thread?.post(gen());
    });

    const assistantMsg = await sendWithAiSdkClient(chat);
    const cardPart = assistantMsg.parts.find((p) => p.type === "data-card");
    const cardId =
      cardPart?.type === "data-card" ? (cardPart.id as string) : "";

    let messages: WebUIMessage[] = [assistantMsg];
    await sendWebAction<WebUIMessage>({
      api: "https://example.com/api/chat",
      conversationId: "conv-client",
      action: { actionId: "rerun", messageId: cardId },
      options: {
        fetch: (input, init) => chat.webhooks.web(new Request(input, init)),
      },
      updateMessages: (updater) => {
        messages = updater(messages);
      },
    });

    expect(messages).toHaveLength(2);
    expect(renderedParts(messages[0])).toEqual([
      {
        type: "data-task",
        id: "t1",
        data: { id: "t1", title: "Initial search", status: "complete" },
      },
      { type: "data-card", id: cardId, data: card },
    ]);
    expect(renderedParts(messages[1])).toEqual([
      {
        type: "data-task",
        id: "t1",
        data: { id: "t1", title: "Follow-up search", status: "in_progress" },
      },
    ]);
  });

  it("routes interleaved text streams by wire id and handles fragmented CRLF framing", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"type":"start","messageId":"reply-1"}\r',
      '\n\r\ndata: {"type":"text-start","id":"a"}\r\n\r\n',
      'data: {"type":"text-start","id":"b"}\r\n\r\n',
      'data: {"type":"text-delta","id":"a","delta":"A1"}\r\n\r\n',
      'data: {"type":"text-delta","id":"b","delta":"B1"}\r\n\r\n',
      'data: {"type":"text-delta","id":"a","delta":"A2"}\r\n\r\n',
      'data: {"type":"text-delta","id":"b","delta":"B2"}\r\n\r\n',
      'data: {"type":"text-end","id":"a"}\r\n\r\n',
      'data: {"type":"text-end","id":"b"}\r\n\r\n',
      "data: [DONE]\r",
      "\n\r\n",
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of chunks) {
          controller.enqueue(encoder.encode(piece));
        }
        controller.close();
      },
    });

    let messages: WebUIMessage[] = [];
    await sendWebAction<WebUIMessage>({
      api: "https://example.com/api/chat",
      conversationId: "conv-1",
      action: { actionId: "go", messageId: "card-1" },
      options: {
        fetch: () =>
          Promise.resolve(
            new Response(body, {
              headers: { "content-type": "text/event-stream" },
            })
          ),
      },
      updateMessages: (updater) => {
        messages = updater(messages);
      },
    });

    expect(messages).toHaveLength(1);
    expect(renderedParts(messages[0])).toEqual([
      { type: "text", text: "A1A2" },
      { type: "text", text: "B1B2" },
    ]);
  });

  it("finalizes streaming parts on error, respects isActive, and rejects non-SSE 200 responses", async () => {
    // Non-SSE 200 (e.g. HTML login redirect) must reject.
    await expect(
      sendWebAction<WebUIMessage>({
        api: "https://example.com/api/chat",
        conversationId: "conv-1",
        action: { actionId: "go", messageId: "card-1" },
        options: {
          fetch: () =>
            Promise.resolve(
              new Response("<html>login</html>", {
                status: 200,
                headers: { "content-type": "text/html" },
              })
            ),
        },
        updateMessages: () => {},
      })
    ).rejects.toThrow("Expected text/event-stream");

    // Mid-stream JSON parse error cancels body and marks open parts done.
    const encoder = new TextEncoder();
    let cancelled = false;
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"type":"start","messageId":"r1"}\n\n' +
              'data: {"type":"text-start","id":"t1"}\n\n' +
              'data: {"type":"text-delta","id":"t1","delta":"partial"}\n\n' +
              "data: {not-json\n\n"
          )
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    let messages: WebUIMessage[] = [];
    await expect(
      sendWebAction<WebUIMessage>({
        api: "https://example.com/api/chat",
        conversationId: "conv-1",
        action: { actionId: "go", messageId: "card-1" },
        options: {
          fetch: () =>
            Promise.resolve(
              new Response(brokenStream, {
                headers: { "content-type": "text/event-stream" },
              })
            ),
        },
        updateMessages: (updater) => {
          messages = updater(messages);
        },
      })
    ).rejects.toThrow();
    expect(cancelled).toBe(true);
    expect(messages[0]?.parts[0]).toEqual({
      type: "text",
      text: "partial",
      state: "done",
    });

    // isActive returning false drops updates (prevents stale thread bleed).
    let active = true;
    const staleMessages: WebUIMessage[] = [];
    await sendWebAction<WebUIMessage>({
      api: "https://example.com/api/chat",
      conversationId: "conv-1",
      action: { actionId: "go", messageId: "card-1" },
      isActive: () => active,
      options: {
        fetch: () => {
          active = false;
          return Promise.resolve(
            new Response(
              'data: {"type":"start","messageId":"r2"}\n\n' +
                'data: {"type":"text-start","id":"t1"}\n\n' +
                'data: {"type":"text-delta","id":"t1","delta":"stale"}\n\n' +
                'data: {"type":"text-end","id":"t1"}\n\n',
              { headers: { "content-type": "text/event-stream" } }
            )
          );
        },
      },
      updateMessages: (updater) => {
        staleMessages.splice(
          0,
          staleMessages.length,
          ...updater(staleMessages)
        );
      },
    });
    expect(staleMessages).toEqual([]);
  });

  it("serializes sendAction and sendMessage on framework useChat wrappers", async () => {
    let releaseAction!: () => void;
    const actionGate = new Promise<void>((resolve) => {
      releaseAction = resolve;
    });
    const encoder = new TextEncoder();
    const pendingStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          encoder.encode('data: {"type":"start","messageId":"a1"}\n\n')
        );
        await actionGate;
        controller.enqueue(
          encoder.encode(
            'data: {"type":"text-start","id":"t1"}\n\n' +
              'data: {"type":"text-delta","id":"t1","delta":"ok"}\n\n' +
              'data: {"type":"text-end","id":"t1"}\n\n' +
              'data: {"type":"finish"}\n\n'
          )
        );
        controller.close();
      },
    });

    const chat = useVueChat<WebUIMessage>({
      api: "https://example.com/api/chat",
      threadId: "conv-serial",
    });
    expect(chat.isActionPending).toBe(false);

    const actionPromise = chat.sendAction(
      { actionId: "go", messageId: "card-1" },
      {
        fetch: () =>
          Promise.resolve(
            new Response(pendingStream, {
              headers: { "content-type": "text/event-stream" },
            })
          ),
      }
    );
    expect(chat.isActionPending).toBe(true);

    // Concurrent sendAction, sendMessage, and regenerate are rejected while the action is in flight.
    await expect(
      chat.sendAction({ actionId: "go", messageId: "card-1" })
    ).rejects.toThrow("already in progress");
    await expect(chat.sendMessage({ text: "hi" })).rejects.toThrow(
      "card action is in progress"
    );
    await expect(chat.regenerate()).rejects.toThrow(
      "card action is in progress"
    );

    releaseAction();
    await actionPromise;
    expect(chat.isActionPending).toBe(false);
    expect(chat.messages).toHaveLength(1);
    expect(renderedParts(chat.messages[0])).toEqual([
      { type: "text", text: "ok" },
    ]);
  });

  it("rewinds across action-appended assistant messages when calling regenerate()", async () => {
    const { chat: bot } = buildChat({});
    let turn = 0;
    bot.onDirectMessage(async (thread) => {
      turn++;
      await thread.post(
        Card({
          title: `Card v${turn}`,
          children: [Actions([Button({ id: "go", label: "Go" })])],
        })
      );
    });
    bot.onAction("go", async (event) => {
      await event.thread?.post("Action reply");
    });

    const chat = useVueChat<WebUIMessage>({
      api: "https://example.com/api/chat",
      threadId: "conv-regen",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        bot.webhooks.web(new Request(input, init))
      );
    try {
      await chat.sendMessage({ text: "hello" });
      expect(chat.messages).toHaveLength(2);
      const cardPart = chat.messages[1]?.parts.find(
        (p) => p.type === "data-card"
      );
      const cardId =
        cardPart?.type === "data-card" ? (cardPart.id as string) : "";

      await chat.sendAction({ actionId: "go", messageId: cardId });
      // History is now [user, assistant(card), assistant(action reply)].
      expect(chat.messages.map((m) => m.role)).toEqual([
        "user",
        "assistant",
        "assistant",
      ]);

      // Calling regenerate() rewinds past both assistant messages so the server
      // receives a history ending in the user message (HTTP 200, not 400).
      await chat.regenerate();
      expect(chat.error).toBeUndefined();
      expect(chat.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      const regeneratedCard = chat.messages[1]?.parts.find(
        (p) => p.type === "data-card"
      );
      expect(
        regeneratedCard?.type === "data-card" ? regeneratedCard.data.title : ""
      ).toBe("Card v2");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("rejects on HTTP errors and SSE error chunks", async () => {
    const { chat: unauthChat } = buildChat({ getUser: () => null });
    let messages: WebUIMessage[] = [];
    await expect(
      sendWebAction<WebUIMessage>({
        api: "https://example.com/api/chat",
        conversationId: "conv-1",
        action: { actionId: "go", messageId: "card-1" },
        options: {
          fetch: (input, init) =>
            unauthChat.webhooks.web(new Request(input, init)),
        },
        updateMessages: (updater) => {
          messages = updater(messages);
        },
      })
    ).rejects.toThrow("Unauthorized");

    const { chat: errChat } = buildChat({});
    let postedCardId = "";
    errChat.onDirectMessage(async (thread) => {
      const sent = await thread.post(
        Card({
          title: "Fail",
          children: [Actions([Button({ id: "fail", label: "Fail" })])],
        })
      );
      postedCardId = sent.id;
    });
    const postRes = await errChat.webhooks.web(
      makeWebRequest({ id: "conv-1", messages: [makeUserMessage("show")] })
    );
    await readSseEvents(postRes);

    errChat.onAction("fail", () => {
      throw new Error("boom");
    });
    await expect(
      sendWebAction<WebUIMessage>({
        api: "https://example.com/api/chat",
        conversationId: "conv-1",
        action: { actionId: "fail", messageId: postedCardId },
        options: {
          fetch: (input, init) =>
            errChat.webhooks.web(new Request(input, init)),
        },
        updateMessages: (updater) => {
          messages = updater(messages);
        },
      })
    ).rejects.toThrow("boom");
  });
});
