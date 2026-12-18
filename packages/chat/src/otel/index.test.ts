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
import {
  type Adapter,
  ChannelImpl,
  Chat,
  type ChatTelemetry,
  LockError,
  type Message,
  ThreadImpl,
} from "../index";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
  mockLogger,
} from "../mock-adapter";
import {
  type ChatSpanAttributes,
  runDetached,
  traceOperation,
} from "../telemetry";
import { OpenTelemetry } from "./index";

function setup(telemetry?: ChatTelemetry) {
  const adapter = createMockAdapter();
  const state = createMockState();
  const chat = new Chat({
    adapters: { slack: adapter },
    logger: mockLogger,
    state,
    telemetry,
    userName: "bot",
  });
  return { adapter, chat, state };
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

  function spans(name: string) {
    return exporter.getFinishedSpans().filter((s) => s.name === name);
  }

  it("keeps a listener started during initialization out of the first webhook's trace", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    chat.onNewMention(() => undefined);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let polling: Promise<void> | undefined;
    vi.mocked(adapter.initialize).mockImplementation(async () => {
      polling = (async () => {
        await gate;
        const polled = createTestMessage("polled", "@slack-bot hello", {
          threadId: "slack:C123:polled",
        });
        await chat.processMessage(adapter, polled.threadId, polled);
      })();
    });

    await chat.webhooks.slack(new Request("https://example.com"));
    expect(adapter.initialize).toHaveBeenCalledOnce();
    release();
    await polling;

    const webhook = span("chat.webhook");
    const processing = span("chat.processMessage");
    expect(processing.parentSpanContext).toBeUndefined();
    expect(processing.spanContext().traceId).not.toBe(
      webhook.spanContext().traceId
    );
  });

  it("ends a lock-conflict drop as dropped while processMessage still rejects", async () => {
    const { adapter, chat, state } = setup(new OpenTelemetry());
    const handler = vi.fn();
    chat.onNewMention(handler);
    vi.mocked(state.acquireLock).mockResolvedValueOnce(null);
    const message = createTestMessage("locked", "@slack-bot hello");
    await expect(
      chat.processMessage(adapter, message.threadId, message)
    ).rejects.toBeInstanceOf(LockError);
    expect(handler).not.toHaveBeenCalled();
    const processing = span("chat.processMessage");
    expect(processing.status.code).toBe(SpanStatusCode.UNSET);
    expect(processing.attributes["chat.outcome"]).toBe("dropped");
  });

  const entryPoints = [
    [
      "processMessage",
      (chat: Chat, adapter: Adapter, message: Message) =>
        chat.processMessage(adapter, message.threadId, message),
    ],
    [
      "processMessage without deduplication",
      (chat: Chat, adapter: Adapter, message: Message) =>
        chat.processMessage(adapter, message.threadId, message, {
          deduplicate: false,
        }),
    ],
    [
      "handleIncomingMessage",
      (chat: Chat, adapter: Adapter, message: Message) =>
        chat.handleIncomingMessage(adapter, message.threadId, message),
    ],
  ] as const;

  it.each(
    entryPoints
  )("keeps a handler that fails on a nested lock conflict as an error when delivered by %s", async (_, deliver) => {
    const { adapter, chat, state } = setup(new OpenTelemetry());
    chat.onNewMention(async (_thread, message) => {
      if (message.id !== "outer") {
        return;
      }
      vi.mocked(state.acquireLock).mockResolvedValueOnce(null);
      const nested = createTestMessage("nested", "@slack-bot hello", {
        threadId: "slack:C123:nested",
      });
      await chat.handleIncomingMessage(adapter, nested.threadId, nested);
    });
    const outer = createTestMessage("outer", "@slack-bot hello", {
      threadId: "slack:C123:outer",
    });
    await expect(deliver(chat, adapter, outer)).rejects.toBeInstanceOf(
      LockError
    );

    const handler = span("chat.onNewMention");
    const processing = spans("chat.processMessage");
    expect(processing).toHaveLength(2);
    const [nestedSpan] = processing.filter(
      (s) => s.parentSpanContext?.spanId === handler.spanContext().spanId
    );
    const [outerSpan] = processing.filter((s) => s !== nestedSpan);
    expect(nestedSpan.attributes["chat.outcome"]).toBe("dropped");
    expect(nestedSpan.status.code).toBe(SpanStatusCode.UNSET);
    expect(handler.status.code).toBe(SpanStatusCode.ERROR);
    expect(outerSpan.attributes["chat.outcome"]).toBe("error");
    expect(outerSpan.status.code).toBe(SpanStatusCode.ERROR);
  });

  function queueSetup() {
    const adapter = createMockAdapter();
    const chat = new Chat({
      adapters: { slack: adapter },
      concurrency: {
        strategy: "queue",
        maxQueueSize: 1,
        onQueueFull: "drop-newest",
      },
      logger: mockLogger,
      state: createMockState(),
      telemetry: new OpenTelemetry(),
      userName: "bot",
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const handled: string[] = [];
    chat.onNewMention(async (_thread, message) => {
      handled.push(message.id);
      started();
      await gate;
    });
    const create = (id: string) =>
      createTestMessage(id, "@slack-bot hello", {
        threadId: "slack:C123:busy",
      });
    const deliver = (id: string) => {
      const message = create(id);
      return chat.processMessage(adapter, message.threadId, message);
    };
    return { adapter, chat, create, deliver, handled, release, running };
  }

  it.each(
    entryPoints
  )("ends a queue-full drop as dropped and an enqueued message as a success when delivered by %s", async (_, deliverBy) => {
    const { adapter, chat, create, deliver, handled, release, running } =
      queueSetup();
    const first = deliver("first");
    await running;
    await deliver("queued");
    await deliverBy(chat, adapter, create("dropped"));
    expect(
      spans("chat.processMessage").map((s) => [
        s.attributes["chat.outcome"],
        s.status.code,
      ])
    ).toEqual([
      ["success", SpanStatusCode.UNSET],
      ["dropped", SpanStatusCode.UNSET],
    ]);
    release();
    await first;
    expect(handled).toEqual(["first", "queued"]);
    expect(
      spans("chat.processMessage").map((s) => s.attributes["chat.outcome"])
    ).toEqual(["success", "dropped", "success"]);
  });

  it.each([
    ["an error", new Error("override failed")],
    ["undefined", undefined],
  ])("keeps an override that rejects with %s after a queue-full drop as a span error", async (_, failure) => {
    const { chat, deliver, release, running } = queueSetup();
    const first = deliver("first");
    await running;
    await deliver("queued");
    const original = chat.handleIncomingMessage.bind(chat);
    vi.spyOn(chat, "handleIncomingMessage").mockImplementationOnce(
      async (...args) => {
        await original(...args);
        throw failure;
      }
    );
    await expect(deliver("dropped")).rejects.toBe(failure);
    const dropped = spans("chat.processMessage").at(-1);
    expect(dropped?.attributes["chat.outcome"]).toBe("error");
    expect(dropped?.status.code).toBe(SpanStatusCode.ERROR);
    release();
    await first;
  });

  function overriding(
    reroute: (
      chat: Chat,
      next: Chat["handleIncomingMessage"],
      ...args: Parameters<Chat["handleIncomingMessage"]>
    ) => Promise<void>
  ) {
    class Overriding extends Chat {
      override handleIncomingMessage(
        ...args: Parameters<Chat["handleIncomingMessage"]>
      ) {
        return reroute(
          this,
          (...next) => super.handleIncomingMessage(...next),
          ...args
        );
      }
    }
    const adapter = createMockAdapter();
    const state = createMockState();
    const chat = new Overriding({
      adapters: { slack: adapter },
      logger: mockLogger,
      state,
      telemetry: new OpenTelemetry(),
      userName: "bot",
    });
    return { adapter, chat, state };
  }

  it("gives a nested delivery its own span when an override reroutes the outer one", async () => {
    const { adapter, chat, state } = overriding(
      (self, next, target, threadId, message) =>
        message.id === "outer"
          ? self.processMessage(target, threadId, message, {
              deduplicate: false,
            })
          : next(target, threadId, message)
    );
    chat.onNewMention(async (_thread, message) => {
      if (message.id !== "outer") {
        return;
      }
      vi.mocked(state.acquireLock).mockResolvedValueOnce(null);
      const nested = createTestMessage("nested", "@slack-bot hello", {
        threadId: "slack:C123:nested",
      });
      await chat.handleIncomingMessage(adapter, nested.threadId, nested);
    });
    const outer = createTestMessage("outer", "@slack-bot hello", {
      threadId: "slack:C123:outer",
    });
    await expect(
      chat.processMessage(adapter, outer.threadId, outer)
    ).rejects.toBeInstanceOf(LockError);

    const handler = span("chat.onNewMention");
    const processing = spans("chat.processMessage");
    expect(processing).toHaveLength(3);
    const nestedSpans = processing.filter(
      (s) => s.parentSpanContext?.spanId === handler.spanContext().spanId
    );
    expect(nestedSpans.map((s) => s.attributes["chat.outcome"])).toEqual([
      "dropped",
    ]);
    expect(
      processing
        .filter((s) => !nestedSpans.includes(s))
        .map((s) => [s.attributes["chat.outcome"], s.status.code])
    ).toEqual([
      ["error", SpanStatusCode.ERROR],
      ["error", SpanStatusCode.ERROR],
    ]);
  });

  it("doesn't let another Chat instance claim a delivery's span", async () => {
    const otherAdapter = createMockAdapter("teams");
    const other = new Chat({
      adapters: { teams: otherAdapter },
      logger: mockLogger,
      state: createMockState(),
      telemetry: new OpenTelemetry(),
      userName: "bot",
    });
    const forwarded = vi.fn();
    other.onNewMention(forwarded);
    const { adapter, chat } = overriding(
      async (_self, next, target, threadId, message) => {
        const copy = createTestMessage("copy", "@teams-bot hello", {
          threadId: "teams:C123:copy",
        });
        await other.handleIncomingMessage(otherAdapter, copy.threadId, copy);
        await next(target, threadId, message);
      }
    );
    const handler = vi.fn();
    chat.onNewMention(handler);
    const message = createTestMessage("id", "@slack-bot hello");
    await chat.processMessage(adapter, message.threadId, message);

    expect(forwarded).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledOnce();
    const processing = spans("chat.processMessage");
    expect(processing.map((s) => s.attributes["chat.platform"])).toEqual([
      "teams",
      "slack",
    ]);
    const [teams, slack] = processing;
    expect(teams.parentSpanContext?.spanId).toBe(slack.spanContext().spanId);
  });

  it("ends a delivery as a success when an override recovers from a lock conflict", async () => {
    const { adapter, chat, state } = overriding(
      async (self, next, target, threadId, message) => {
        try {
          await next(target, threadId, message);
        } catch (error) {
          if (!(error instanceof LockError)) {
            throw error;
          }
          await self.processMessage(target, threadId, message, {
            deduplicate: false,
          });
        }
      }
    );
    const handler = vi.fn();
    chat.onNewMention(handler);
    vi.mocked(state.acquireLock).mockResolvedValueOnce(null);
    const message = createTestMessage("id", "@slack-bot hello");
    await chat.processMessage(adapter, message.threadId, message);

    expect(handler).toHaveBeenCalledOnce();
    expect(
      spans("chat.processMessage").map((s) => [
        s.attributes["chat.outcome"],
        s.status.code,
        s.parentSpanContext === undefined,
      ])
    ).toEqual([
      ["success", SpanStatusCode.UNSET, false],
      ["success", SpanStatusCode.UNSET, true],
    ]);
  });

  it.each([
    "webhook",
    "initialize",
  ] as const)("starts initialization outside the host's active trace when triggered by %s", async (trigger) => {
    const { adapter, chat } = setup(new OpenTelemetry());
    chat.onNewMention(() => undefined);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let polling: Promise<void> | undefined;
    vi.mocked(adapter.initialize).mockImplementation(async () => {
      polling = (async () => {
        await gate;
        const polled = createTestMessage("polled", "@slack-bot hello", {
          threadId: "slack:C123:polled",
        });
        await chat.processMessage(adapter, polled.threadId, polled);
      })();
    });

    await trace.getTracer("host").startActiveSpan("http", async (http) => {
      if (trigger === "webhook") {
        await chat.webhooks.slack(new Request("https://example.com"));
      } else {
        await chat.initialize();
      }
      http.end();
    });
    expect(adapter.initialize).toHaveBeenCalledOnce();
    release();
    await polling;

    const http = span("http");
    const processing = span("chat.processMessage");
    expect(processing.parentSpanContext).toBeUndefined();
    expect(processing.spanContext().traceId).not.toBe(
      http.spanContext().traceId
    );
    if (trigger === "webhook") {
      expect(span("chat.webhook").parentSpanContext?.spanId).toBe(
        http.spanContext().spanId
      );
    }
  });

  it.each([
    "before",
    "after",
    "skipped",
  ] as const)("initializes exactly once if the detach hook misbehaves (%s)", async (stage) => {
    const { adapter, chat, state } = setup({
      startSpan: () => undefined,
      runDetached(callback) {
        if (stage === "before") {
          throw new Error("instrumentation failed");
        }
        if (stage !== "skipped") {
          callback();
        }
        if (stage === "after") {
          throw new Error("instrumentation failed");
        }
      },
    });
    const response = await chat.webhooks.slack(
      new Request("https://example.com")
    );
    expect(await response.text()).toBe("ok");
    expect(state.connect).toHaveBeenCalledOnce();
    expect(adapter.initialize).toHaveBeenCalledOnce();
  });

  it("runs a detached callback once and rethrows what it throws", () => {
    const failure = new Error("connect failed");
    const callback = vi.fn(() => {
      throw failure;
    });
    const telemetry: ChatTelemetry = {
      startSpan: () => undefined,
      runDetached: (start) => start(),
    };
    expect(() => runDetached(telemetry, callback)).toThrow(failure);
    expect(callback).toHaveBeenCalledOnce();
    expect(runDetached(telemetry, () => "value")).toBe("value");
  });

  it("keeps a LockError from application code as a span error", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const failure = new LockError("thrown by a handler");
    chat.onNewMention(() => {
      throw failure;
    });
    const message = createTestMessage("id", "@slack-bot hello");
    await expect(
      chat.processMessage(adapter, message.threadId, message)
    ).rejects.toBe(failure);
    const processing = span("chat.processMessage");
    expect(processing.status.code).toBe(SpanStatusCode.ERROR);
    expect(processing.attributes["chat.outcome"]).toBe("error");
  });

  it("keeps a failing onLockConflict callback as a span error", async () => {
    const adapter = createMockAdapter();
    const state = createMockState();
    const failure = new Error("resolver failed");
    const chat = new Chat({
      adapters: { slack: adapter },
      logger: mockLogger,
      onLockConflict: () => {
        throw failure;
      },
      state,
      telemetry: new OpenTelemetry(),
      userName: "bot",
    });
    vi.mocked(state.acquireLock).mockResolvedValueOnce(null);
    const message = createTestMessage("id", "@slack-bot hello");
    await expect(
      chat.processMessage(adapter, message.threadId, message)
    ).rejects.toBe(failure);
    expect(span("chat.processMessage").status.code).toBe(SpanStatusCode.ERROR);
  });

  it("routes processMessage through handleIncomingMessage with one span per delivery", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const handler = vi.fn();
    chat.onNewMention(handler);
    const incoming = vi.spyOn(chat, "handleIncomingMessage");
    const message = createTestMessage("first", "@slack-bot hello");

    await chat.processMessage(adapter, message.threadId, async () => message);
    expect(incoming).toHaveBeenCalledExactlyOnceWith(
      adapter,
      message.threadId,
      message
    );
    expect(handler).toHaveBeenCalledOnce();
    expect(spans("chat.processMessage")).toHaveLength(1);
    expect(spans("chat.deduplicate")).toHaveLength(1);

    const direct = createTestMessage("second", "@slack-bot hello");
    await chat.handleIncomingMessage(adapter, direct.threadId, direct);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(spans("chat.processMessage")).toHaveLength(2);
  });

  it("traces a delivery that skips deduplication once, without the public entry point", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const handler = vi.fn();
    chat.onNewMention(handler);
    const incoming = vi.spyOn(chat, "handleIncomingMessage");
    const message = createTestMessage("id", "@slack-bot hello");
    for (const _ of [1, 2]) {
      await chat.processMessage(adapter, message.threadId, message, {
        deduplicate: false,
      });
    }
    expect(incoming).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(spans("chat.processMessage")).toHaveLength(2);
    expect(spans("chat.deduplicate")).toHaveLength(0);
  });

  it("traces a later direct delivery of a message an override filtered out", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const handler = vi.fn();
    chat.onNewMention(handler);
    const message = createTestMessage("id", "@slack-bot hello");
    const incoming = vi
      .spyOn(chat, "handleIncomingMessage")
      .mockResolvedValueOnce(undefined);
    await chat.processMessage(adapter, message.threadId, message);
    expect(handler).not.toHaveBeenCalled();
    expect(spans("chat.processMessage")).toHaveLength(1);

    await chat.handleIncomingMessage(adapter, message.threadId, message);
    expect(incoming).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledOnce();
    expect(spans("chat.processMessage")).toHaveLength(2);
  });

  it("keeps one span when an override defers and forwards a copy of the message", async () => {
    const forwarded: string[] = [];
    class Wrapping extends Chat {
      override async handleIncomingMessage(
        ...[adapter, threadId, message]: Parameters<
          Chat["handleIncomingMessage"]
        >
      ) {
        await Promise.resolve();
        forwarded.push(message.id);
        const copy = createTestMessage(message.id, message.text, { threadId });
        await super.handleIncomingMessage(adapter, threadId, copy);
      }
    }
    const adapter = createMockAdapter();
    const chat = new Wrapping({
      adapters: { slack: adapter },
      logger: mockLogger,
      state: createMockState(),
      telemetry: new OpenTelemetry(),
      userName: "bot",
    });
    const handled: string[] = [];
    chat.onNewMention(async (_, message) => {
      handled.push(message.id);
      if (message.id === "outer") {
        const nested = createTestMessage("nested", "@slack-bot hello", {
          threadId: "slack:C123:nested",
        });
        await chat.handleIncomingMessage(adapter, nested.threadId, nested);
      }
    });
    const outer = createTestMessage("outer", "@slack-bot hello", {
      threadId: "slack:C123:outer",
    });
    const other = createTestMessage("other", "@slack-bot hello", {
      threadId: "slack:C123:other",
    });
    await Promise.all([
      chat.processMessage(adapter, outer.threadId, outer),
      chat.processMessage(adapter, other.threadId, other),
    ]);
    expect([...forwarded].sort()).toEqual(["nested", "other", "outer"]);
    expect([...handled].sort()).toEqual(["nested", "other", "outer"]);
    const processing = spans("chat.processMessage");
    expect(processing).toHaveLength(3);
    const handlers = spans("chat.onNewMention");
    expect(handlers).toHaveLength(3);
    const nestedParents = processing.filter((s) =>
      handlers.some(
        (h) => h.spanContext().spanId === s.parentSpanContext?.spanId
      )
    );
    expect(nestedParents).toHaveLength(1);
    expect(
      processing.filter((s) => s.parentSpanContext === undefined)
    ).toHaveLength(2);
  });

  it("marks the processMessage span as an error when the message factory rejects", async () => {
    const { adapter, chat } = setup(new OpenTelemetry());
    const incoming = vi.spyOn(chat, "handleIncomingMessage");
    const failure = new Error("fetch failed");
    await expect(
      chat.processMessage(adapter, "slack:C123:thread", () =>
        Promise.reject(failure)
      )
    ).rejects.toBe(failure);
    expect(incoming).not.toHaveBeenCalled();
    expect(spans("chat.processMessage")).toHaveLength(1);
    expect(span("chat.processMessage").status.code).toBe(SpanStatusCode.ERROR);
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

  it("ends a span without the error flag only when describeError returns attributes", async () => {
    const end = vi.fn();
    const telemetry: ChatTelemetry = { startSpan: () => ({ end }) };
    const failure = new Error("expected");
    const run = (
      describeError: (error: unknown) => ChatSpanAttributes | undefined
    ) =>
      traceOperation(
        telemetry,
        "chat.processMessage",
        { "chat.platform": "slack" },
        () => Promise.reject(failure),
        undefined,
        describeError
      );

    await expect(
      run((error) =>
        error === failure ? { "chat.outcome": "dropped" } : undefined
      )
    ).rejects.toBe(failure);
    expect(end).toHaveBeenLastCalledWith({
      error: false,
      attributes: { "chat.outcome": "dropped" },
    });

    await expect(run(() => undefined)).rejects.toBe(failure);
    expect(end).toHaveBeenLastCalledWith({ error: true });

    await expect(
      run(() => {
        throw new Error("describeError failed");
      })
    ).rejects.toBe(failure);
    expect(end).toHaveBeenLastCalledWith({ error: true });
    expect(end).toHaveBeenCalledTimes(3);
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
    chat.onModalSubmit("feedback", async () => ({ action: "clear" }));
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
        threadTs: "t1",
        channelId: "slack:C123",
        userId: "U1",
        context: {},
      },
      { waitUntil }
    );
    chat.processInstalled(
      {
        adapter,
        action: "add",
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
