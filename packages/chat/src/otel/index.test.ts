import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { clearChatSingleton } from "../chat-singleton";
import { ChannelImpl, Chat, type ChatTelemetry, ThreadImpl } from "../index";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
  mockLogger,
} from "../mock-adapter";
import { traceOperation } from "../telemetry";
import { OpenTelemetry } from "./index";

function setup(telemetry?: ChatTelemetry) {
  const adapter = createMockAdapter();
  const chat = new Chat({
    adapters: { slack: adapter },
    logger: mockLogger,
    state: createMockState(),
    telemetry,
    userName: "bot",
  });
  return { adapter, chat };
}

describe("OpenTelemetry", () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });

  beforeAll(() => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable()
    );
    trace.setGlobalTracerProvider(provider);
  });
  beforeEach(() => exporter.reset());
  afterAll(async () => {
    trace.disable();
    context.disable();
    await provider.shutdown();
  });

  function span(name: string) {
    const result = exporter.getFinishedSpans().find((s) => s.name === name);
    if (!result) {
      throw new Error(`Missing span: ${name}`);
    }
    return result;
  }

  it("acknowledges a webhook before a deferred handler fails and keeps its trace private", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const message = createTestMessage("private-id", "@slack-bot private-text", {
      raw: { token: "private-token" },
      threadId: "slack:private-channel:private-thread",
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const error = new Error("private-exception");
    chat.onNewMention(async (thread) => {
      await gate;
      await thread.post("private-reply");
      throw error;
    });
    let task: Promise<void> | undefined;
    vi.mocked(adapter.handleWebhook).mockImplementation(async (_, options) => {
      task = chat.processMessage(adapter, message.threadId, message, options);
      return new Response("ok");
    });
    const request = new Request("https://example.com/?key=private-key", {
      method: "POST",
      headers: { authorization: "Bearer private-secret" },
      body: "private-body",
    });
    const tracked: Promise<unknown>[] = [];
    const response = await chat.webhooks.slack(request, {
      waitUntil: (promise) => tracked.push(promise),
    });
    const finishedAtResponse = exporter.getFinishedSpans().map((s) => s.name);
    release();
    await expect(task).rejects.toBe(error);
    await expect(Promise.all(tracked)).resolves.toEqual([undefined]);

    expect(response.status).toBe(200);
    expect(finishedAtResponse).toContain("chat.webhook");
    expect(finishedAtResponse).not.toContain("chat.processMessage");
    const webhook = span("chat.webhook");
    expect(webhook.attributes).toMatchObject({
      "chat.platform": "slack",
      "http.response.status_code": 200,
    });
    expect(adapter.postMessage).toHaveBeenCalledWith(
      message.threadId,
      "private-reply"
    );
    const processing = span("chat.processMessage");
    const handler = span("chat.onNewMention");
    const post = span("chat.thread.post");
    expect(processing.parentSpanContext?.spanId).toBe(
      webhook.spanContext().spanId
    );
    expect(handler.parentSpanContext?.spanId).toBe(
      processing.spanContext().spanId
    );
    expect(post.parentSpanContext?.spanId).toBe(handler.spanContext().spanId);
    expect(webhook.status.code).toBe(SpanStatusCode.UNSET);
    expect(webhook.attributes["chat.outcome"]).toBe("success");
    expect(handler.attributes["chat.outcome"]).toBe("error");
    expect(processing.status.code).toBe(SpanStatusCode.ERROR);
    expect(handler.status.code).toBe(SpanStatusCode.ERROR);

    const data = JSON.stringify(
      exporter
        .getFinishedSpans()
        .map((s) => [s.name, s.attributes, s.events, s.status, s.links])
    );
    for (const value of [
      "private-",
      message.author.userId,
      message.author.userName,
      "msg-1",
    ]) {
      expect(data).not.toContain(value);
    }
  });

  it("keeps concurrent handlers in their caller's active trace", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const tracer = trace.getTracer("app");
    chat.onNewMention((_, message) => {
      tracer.startSpan(`work-${message.id}`).end();
    });
    await Promise.all(
      ["one", "two"].map((id) =>
        tracer.startActiveSpan(id, async (root) => {
          const threadId = `slack:C123:${id}`;
          const message = createTestMessage(id, "@slack-bot hello", {
            threadId,
          });
          await chat.processMessage(adapter, threadId, message);
          root.end();
        })
      )
    );
    for (const id of ["one", "two"]) {
      const work = span(`work-${id}`);
      expect(work.spanContext().traceId).toBe(span(id).spanContext().traceId);
      const parent = exporter
        .getFinishedSpans()
        .find((s) => s.spanContext().spanId === work.parentSpanContext?.spanId);
      expect(parent?.name).toBe("chat.onNewMention");
    }
    expect(trace.getActiveSpan()).toBeUndefined();
  });

  it.each([
    [400, "rejected", SpanStatusCode.UNSET],
    [503, "error", SpanStatusCode.ERROR],
  ] as const)("preserves a %i webhook response while recording its outcome", async (status, outcome, spanStatus) => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const response = new Response("private response", { status });
    vi.mocked(adapter.handleWebhook).mockResolvedValue(response);
    const returned = await chat.webhooks.slack(
      new Request("https://example.com")
    );
    expect(returned).toBe(response);
    expect(returned.bodyUsed).toBe(false);
    expect(span("chat.webhook").status.code).toBe(spanStatus);
    expect(span("chat.webhook").attributes).toMatchObject({
      "http.response.status_code": status,
      "chat.outcome": outcome,
    });
  });

  it("records duplicate deliveries without dispatching the handler again", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const handler = vi.fn();
    chat.onNewMention(handler);
    const message = createTestMessage("id", "@slack-bot hello");
    await chat.processMessage(adapter, message.threadId, message);
    await chat.processMessage(adapter, message.threadId, message);
    expect(handler).toHaveBeenCalledOnce();
    expect(
      exporter
        .getFinishedSpans()
        .filter((s) => s.name === "chat.deduplicate")
        .map((s) => s.attributes["chat.duplicate"])
    ).toEqual([false, true]);
    expect(span("chat.acquireLock").attributes["chat.lock.acquired"]).toBe(
      true
    );
  });

  it.each([
    "start",
    "before",
    "after",
    "end",
  ])("does not drop or replay posts if instrumentation fails at %s", async (stage) => {
    function fail(at: string) {
      if (stage === at) {
        throw new Error("instrumentation failed");
      }
    }
    const { adapter, chat } = setup({
      startSpan() {
        fail("start");
        return {
          run(callback) {
            fail("before");
            callback();
            fail("after");
          },
          end() {
            fail("end");
          },
        };
      },
    });
    const thread = chat.thread("slack:C123:thread");
    const failure = new Error("post failed");
    vi.mocked(adapter.postMessage).mockRejectedValueOnce(failure);
    await expect(thread.post("first")).rejects.toBe(failure);
    await expect(thread.post("second")).resolves.toMatchObject({ id: "msg-1" });
    expect(adapter.postMessage).toHaveBeenCalledTimes(2);
  });

  it("releases the lock and preserves application failures when a metric hook throws", async () => {
    const { adapter, chat } = setup({
      startSpan: () => undefined,
      record() {
        throw new Error("meter failed");
      },
    });
    const failure = new Error("handler failed");
    const ids: string[] = [];
    chat.onNewMention((_, message) => {
      ids.push(message.id);
      if (message.id === "first") {
        throw failure;
      }
    });
    const first = createTestMessage("first", "@slack-bot hello");
    const second = createTestMessage("second", "@slack-bot hello");
    await expect(
      chat.processMessage(adapter, first.threadId, first)
    ).rejects.toBe(failure);
    await chat.processMessage(adapter, second.threadId, second);
    expect(ids).toEqual(["first", "second"]);
  });

  it("emits no spans by default even with a global tracer provider", async () => {
    const { adapter, chat } = setup();
    const handler = vi.fn();
    chat.onNewMention(handler);
    const message = createTestMessage("id", "@slack-bot hello");
    await chat.processMessage(adapter, message.threadId, message);
    expect(handler).toHaveBeenCalledOnce();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it("still ends the span if describe throws in traceOperation", async () => {
    const end = vi.fn();
    const telemetry: ChatTelemetry = {
      startSpan: () => ({ end }),
    };
    const result = await traceOperation(
      telemetry,
      "chat.webhook",
      { "chat.platform": "slack" },
      async () => "ok",
      () => {
        throw new Error("describe failed");
      }
    );
    expect(result).toBe("ok");
    expect(end).toHaveBeenCalledWith({ error: false, attributes: undefined });
  });

  it("marks chat.webhook ERROR without an HTTP status when the adapter throws", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const failure = new Error("adapter crashed");
    vi.mocked(adapter.handleWebhook).mockRejectedValueOnce(failure);
    await expect(
      chat.webhooks.slack(new Request("https://example.com"))
    ).rejects.toBe(failure);
    const webhook = span("chat.webhook");
    expect(webhook.status.code).toBe(SpanStatusCode.ERROR);
    expect(webhook.attributes["chat.outcome"]).toBe("error");
    expect(webhook.attributes["http.response.status_code"]).toBeUndefined();
  });

  it("traces thread.reply, thread.postEphemeral, and channel.postEphemeral", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    adapter.reply = vi.fn().mockResolvedValue({
      id: "reply-1",
      threadId: "slack:C123:thread",
      raw: {},
    });
    adapter.postEphemeral = vi.fn().mockResolvedValue({
      id: "eph-1",
      threadId: "slack:C123:thread",
      usedFallback: false,
      raw: {},
    });

    const thread = chat.thread("slack:C123:thread");
    await thread.reply("msg-0", "reply text");
    await thread.postEphemeral("U123", "thread secret", {
      fallbackToDM: false,
    });
    await thread.channel.postEphemeral("U123", "channel secret", {
      fallbackToDM: false,
    });

    for (const name of [
      "chat.thread.reply",
      "chat.thread.postEphemeral",
      "chat.channel.postEphemeral",
    ]) {
      const recorded = span(name);
      expect(recorded.attributes).toMatchObject({
        "chat.platform": "slack",
        "chat.outcome": "success",
      });
    }
  });

  it("traces posts on deserialized threads and channels via ChatBinding", async () => {
    const { chat } = setup(new OpenTelemetry());
    try {
      const reviver = chat.reviver();
      const originalThread = chat.thread("slack:C123:restored");
      const originalChannel = chat.channel("slack:C123");

      const revivedThread = JSON.parse(
        JSON.stringify(originalThread),
        reviver
      ) as ThreadImpl;
      const revivedChannel = JSON.parse(
        JSON.stringify(originalChannel),
        reviver
      ) as ChannelImpl;

      await revivedThread.post("from revived thread");
      await revivedChannel.post("from revived channel");

      const singletonThread = ThreadImpl.fromJSON(originalThread.toJSON());
      const singletonChannel = ChannelImpl.fromJSON(originalChannel.toJSON());
      await singletonThread.post("from singleton thread");
      await singletonChannel.post("from singleton channel");

      expect(
        exporter.getFinishedSpans().filter((s) => s.name === "chat.thread.post")
      ).toHaveLength(2);
      expect(
        exporter
          .getFinishedSpans()
          .filter((s) => s.name === "chat.channel.post")
      ).toHaveLength(2);
    } finally {
      clearChatSingleton();
    }
  });

  it("wraps modal and lifecycle events in chat.process* parent spans", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    chat.onModalSubmit("feedback", () => ({ action: "clear" }));
    chat.onModalClose("feedback", () => {
      throw new Error("close failed");
    });
    chat.onAssistantThreadStarted(() => undefined);
    chat.onInstalled(() => undefined);

    const user = {
      userId: "U1",
      userName: "alice",
      fullName: "Alice",
      isBot: false,
      isMe: false,
    };

    await chat.processModalSubmit({
      adapter,
      callbackId: "feedback",
      viewId: "V1",
      values: {},
      user,
      raw: {},
    });

    const waitTasks: Promise<unknown>[] = [];
    const waitUntil = (p: Promise<unknown>) => {
      waitTasks.push(p);
    };

    chat.processModalClose(
      {
        adapter,
        callbackId: "feedback",
        viewId: "V1",
        user,
        raw: {},
      },
      undefined,
      { waitUntil }
    );
    chat.processAssistantThreadStarted(
      {
        adapter,
        threadId: "slack:C123:t1",
        channelId: "slack:C123",
        userId: "U1",
        context: {},
        raw: {},
      },
      { waitUntil }
    );
    chat.processInstalled(
      {
        adapter,
        id: "act-1",
        conversationId: "conv-1",
        channelId: "slack:C123",
        raw: {},
      },
      { waitUntil }
    );
    await Promise.all(waitTasks);

    const modalSubmit = span("chat.processModalSubmit");
    const onModalSubmit = span("chat.onModalSubmit");
    expect(onModalSubmit.parentSpanContext?.spanId).toBe(
      modalSubmit.spanContext().spanId
    );

    const modalClose = span("chat.processModalClose");
    const onModalClose = span("chat.onModalClose");
    expect(onModalClose.parentSpanContext?.spanId).toBe(
      modalClose.spanContext().spanId
    );
    expect(modalClose.status.code).toBe(SpanStatusCode.ERROR);
    expect(onModalClose.status.code).toBe(SpanStatusCode.ERROR);

    const assistantStarted = span("chat.processAssistantThreadStarted");
    expect(
      span("chat.onAssistantThreadStarted").parentSpanContext?.spanId
    ).toBe(assistantStarted.spanContext().spanId);

    const installed = span("chat.processInstalled");
    expect(span("chat.onInstalled").parentSpanContext?.spanId).toBe(
      installed.spanContext().spanId
    );
  });
});
