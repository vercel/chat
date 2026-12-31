import { metrics } from "@opentelemetry/api";
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat, type ChatConfig, LockError } from "../index";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
  mockLogger,
} from "../mock-adapter";
import { OpenTelemetry } from "./index";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(concurrency: ChatConfig["concurrency"] = "drop") {
  const adapter = createMockAdapter();
  const state = createMockState();
  const chat = new Chat({
    adapters: { slack: adapter },
    concurrency,
    state,
    telemetry: new OpenTelemetry(),
    logger: mockLogger,
    userName: "bot",
  });
  const threadId = "slack:C123:private-thread";
  const deliver = (id: string) => {
    const message = createTestMessage(id, "@slack-bot private-content", {
      threadId,
    });
    return chat.processMessage(adapter, message.threadId, message);
  };
  return { adapter, chat, deliver, state, threadId };
}

describe("Chat SDK metrics without a tracer provider", () => {
  let reader: PeriodicExportingMetricReader;
  let provider: MeterProvider;
  beforeEach(() => {
    reader = new PeriodicExportingMetricReader({
      exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    });
    provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
  });
  afterEach(async () => {
    vi.useRealTimers();
    metrics.disable();
    await provider.shutdown();
  });

  async function collect() {
    const { errors, resourceMetrics } = await reader.collect();
    if (errors.length) {
      throw new AggregateError(errors, "Metric collection failed");
    }
    const data = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
    return Object.fromEntries(
      data.map((metric) => [metric.descriptor.name, metric])
    );
  }

  it("measures the acknowledgment separately from a later handler failure", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { adapter, chat } = setup();
    const message = createTestMessage("private-id", "@slack-bot private-text");
    const gate = deferred();
    const started = deferred();
    chat.onNewMention(async () => {
      started.resolve();
      await gate.promise;
      throw new Error("private-exception");
    });
    let processing: Promise<void> | undefined;
    vi.mocked(adapter.handleWebhook).mockImplementation(async (_, options) => {
      processing = chat.processMessage(
        adapter,
        message.threadId,
        message,
        options
      );
      await started.promise;
      vi.advanceTimersByTime(25);
      return new Response("ack");
    });
    const tasks: Promise<unknown>[] = [];
    const response = await chat.webhooks.slack(
      new Request("https://example.com/secret"),
      { waitUntil: (task) => tasks.push(task) }
    );
    expect(await response.text()).toBe("ack");
    const early = await collect();
    expect(early["chat.webhook.count"].dataPoints).toMatchObject([
      {
        value: 1,
        attributes: {
          "chat.platform": "slack",
          "chat.outcome": "success",
          "http.response.status_code": 200,
        },
      },
    ]);
    expect(early["chat.webhook.duration"].dataPointType).toBe(
      DataPointType.HISTOGRAM
    );
    expect(early["chat.webhook.duration"].descriptor.unit).toBe("s");
    expect(early["chat.webhook.duration"].dataPoints[0].value).toMatchObject({
      count: 1,
      sum: 0.025,
    });
    expect(early["chat.handler.duration"]).toBeUndefined();
    vi.advanceTimersByTime(475);
    gate.resolve();
    await expect(processing).rejects.toThrow("private-exception");
    await expect(Promise.all(tasks)).resolves.toEqual([undefined]);
    const data = await collect();
    expect(data["chat.handler.errors"].dataPoints).toHaveLength(1);
    expect(data["chat.handler.errors"].dataPoints[0].value).toBe(1);
    expect(data["chat.handler.errors"].dataPoints[0].attributes).toEqual({
      "chat.platform": "slack",
      "chat.handler": "onNewMention",
    });
    expect(data["chat.handler.duration"].dataPoints[0].value).toMatchObject({
      count: 1,
      sum: 0.5,
    });
    expect(data["chat.message.processed"].dataPoints).toMatchObject([
      { value: 1, attributes: { "chat.outcome": "error" } },
    ]);
    for (const token of [
      "private-",
      message.threadId,
      message.author.userId,
      "secret",
    ]) {
      expect(JSON.stringify(data)).not.toContain(token);
    }
  });

  it("counts dispatches once even with two handlers, two kinds of post, and a duplicate delivery", async () => {
    const { chat, deliver, adapter } = setup();
    chat.onNewMention(async (thread) => {
      await thread.post("one");
    });
    chat.onNewMention(async (thread) => {
      await thread.channel.post("two");
    });
    await deliver("id");
    await deliver("id");
    expect(adapter.postMessage).toHaveBeenCalledOnce();
    expect(adapter.postChannelMessage).toHaveBeenCalledOnce();
    const data = await collect();
    expect(data["chat.message.processed"].dataPoints[0].value).toBe(1);
    expect(data["chat.message.duplicate"].dataPoints[0].value).toBe(1);
    expect(data["chat.handler.duration"].dataPoints[0].value).toMatchObject({
      count: 2,
    });
    expect(data["chat.handler.errors"]).toBeUndefined();
    for (const name of [
      "chat.thread.post.duration",
      "chat.channel.post.duration",
    ]) {
      expect(data[name].dataPoints[0].value).toMatchObject({ count: 1 });
    }
  });

  it("distinguishes contention from drops and records queue depth once per enqueue", async () => {
    const { chat, deliver, state, threadId } = setup({
      strategy: "queue",
      maxQueueSize: 2,
      onQueueFull: "drop-newest",
    });
    const handled: string[] = [];
    const gate = deferred();
    const started = deferred();
    chat.onNewMention(async (_, message) => {
      handled.push(message.id);
      started.resolve();
      await gate.promise;
    });
    const first = deliver("first");
    await started.promise;
    await deliver("queued-1");
    await deliver("queued-2");
    await deliver("dropped");
    expect(await state.queueDepth(threadId)).toBe(2);
    const busy = await collect();
    expect(busy["chat.queue.depth"]).toBeDefined();
    expect(busy["chat.queue.depth"].dataPointType).toBe(
      DataPointType.HISTOGRAM
    );
    expect(busy["chat.queue.depth"].descriptor.unit).toBe("{message}");
    expect(busy["chat.queue.depth"].dataPoints).toHaveLength(1);
    expect(busy["chat.queue.depth"].dataPoints[0].attributes).toEqual({
      "chat.platform": "slack",
      "chat.concurrency": "queue",
    });
    expect(busy["chat.queue.depth"].dataPoints[0].value).toMatchObject({
      count: 2,
      sum: 3,
      min: 1,
      max: 2,
    });
    // Three busy arrivals, plus one retry for each of the two accepted entries.
    expect(busy["chat.lock.contention"].dataPoints[0].value).toBe(5);
    expect(busy["chat.message.dropped"].dataPoints).toMatchObject([
      { value: 1, attributes: { "chat.reason": "queue_full" } },
    ]);
    expect(busy["chat.message.processed"]).toBeUndefined();
    gate.resolve();
    await first;
    expect(handled).toEqual(["first", "queued-2"]);
    expect(await state.queueDepth(threadId)).toBe(0);
    const drained = await collect();
    expect(drained["chat.queue.depth"].dataPoints[0].value).toMatchObject({
      count: 2,
      sum: 3,
    });
    expect(drained["chat.message.processed"].dataPoints[0].value).toBe(2);
  });

  it("records no queue depth for a message that never waits", async () => {
    const { chat, deliver } = setup({ strategy: "queue" });
    const handler = vi.fn();
    chat.onNewMention(handler);
    await deliver("alone");
    expect(handler).toHaveBeenCalledOnce();
    const data = await collect();
    expect(data["chat.message.processed"].dataPoints[0].value).toBe(1);
    expect(data["chat.queue.depth"]).toBeUndefined();
  });

  it("leaves initialization out of the webhook duration", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { adapter, chat, state } = setup();
    vi.mocked(state.connect).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(1000);
    });
    vi.mocked(adapter.initialize).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(2000);
    });
    vi.mocked(adapter.handleWebhook).mockImplementation(async () => {
      vi.advanceTimersByTime(25);
      return new Response("ack");
    });
    for (const _ of [1, 2]) {
      const response = await chat.webhooks.slack(
        new Request("https://example.com")
      );
      expect(response.status).toBe(200);
    }
    expect(state.connect).toHaveBeenCalledOnce();
    expect(adapter.initialize).toHaveBeenCalledOnce();
    const data = await collect();
    expect(data["chat.webhook.duration"].dataPoints[0].value).toMatchObject({
      count: 2,
      sum: 0.05,
      max: 0.025,
    });
  });

  it("counts a webhook that fails during initialization and retries on the next call", async () => {
    const { adapter, chat, state } = setup();
    const failure = new Error("state unavailable");
    vi.mocked(state.connect).mockRejectedValueOnce(failure);
    const request = new Request("https://example.com");
    await expect(chat.webhooks.slack(request)).rejects.toBe(failure);
    expect(state.connect).toHaveBeenCalledOnce();
    expect(adapter.handleWebhook).not.toHaveBeenCalled();
    const failed = await collect();
    expect(failed["chat.webhook.count"]).toBeDefined();
    expect(failed["chat.webhook.count"].dataPoints).toHaveLength(1);
    expect(failed["chat.webhook.count"].dataPoints[0].value).toBe(1);
    expect(failed["chat.webhook.count"].dataPoints[0].attributes).toEqual({
      "chat.platform": "slack",
      "chat.outcome": "error",
    });

    expect((await chat.webhooks.slack(request)).status).toBe(200);
    expect(state.connect).toHaveBeenCalledTimes(2);
    const recovered = await collect();
    const totals = recovered["chat.webhook.count"].dataPoints.map(
      ({ attributes, value }) => [attributes["chat.outcome"], value]
    );
    expect(totals).toHaveLength(2);
    expect(totals).toEqual(
      expect.arrayContaining([
        ["error", 1],
        ["success", 1],
      ])
    );
  });

  it("keeps the drop strategy's lock error and doesn't count a rejected attempt as processed", async () => {
    const { state, deliver } = setup();
    vi.mocked(state.acquireLock).mockResolvedValueOnce(null);
    await expect(deliver("locked")).rejects.toBeInstanceOf(LockError);
    const data = await collect();
    expect(data["chat.lock.contention"].dataPoints[0].value).toBe(1);
    expect(data["chat.message.dropped"].dataPoints).toMatchObject([
      { value: 1, attributes: { "chat.reason": "lock_conflict" } },
    ]);
    expect(data["chat.message.processed"]).toBeUndefined();
  });

  it("keeps separate webhook totals for accepted, rejected and failed calls", async () => {
    const { adapter, chat } = setup();
    const request = new Request("https://example.com");
    for (const status of [200, 400, 200, 503]) {
      vi.mocked(adapter.handleWebhook).mockResolvedValueOnce(
        new Response(null, { status })
      );
      expect((await chat.webhooks.slack(request)).status).toBe(status);
    }
    const data = await collect();
    const counts = data["chat.webhook.count"];
    expect(counts.dataPointType).toBe(DataPointType.SUM);
    const totals = counts.dataPoints.map(({ attributes, value }) => [
      attributes["http.response.status_code"],
      attributes["chat.outcome"],
      value,
    ]);
    expect(totals).toHaveLength(3);
    expect(totals).toEqual(
      expect.arrayContaining([
        [200, "success", 2],
        [400, "rejected", 1],
        [503, "error", 1],
      ])
    );
  });

  it("leaves an uninstrumented bot out of the application's metrics", async () => {
    const adapter = createMockAdapter();
    const chat = new Chat({
      adapters: { slack: adapter },
      state: createMockState(),
      userName: "bot",
      logger: mockLogger,
    });
    const response = await chat.webhooks.slack(
      new Request("https://example.com")
    );
    expect(await response.text()).toBe("ok");
    expect(await collect()).toEqual({});
  });

  it("does not count unmatched ambient messages as processed", async () => {
    const { adapter, chat, threadId } = setup();
    chat.onNewMention(vi.fn());
    const ambient = createTestMessage("ambient-1", "just chatting", {
      threadId,
    });
    await chat.processMessage(adapter, threadId, ambient);
    const data = await collect();
    expect(data["chat.message.processed"]).toBeUndefined();
    expect(data["chat.handler.duration"]).toBeUndefined();
  });

  it("records webhook error metrics without an HTTP status when handleWebhook throws", async () => {
    const { adapter, chat } = setup();
    const failure = new Error("boom");
    vi.mocked(adapter.handleWebhook).mockRejectedValueOnce(failure);
    await expect(
      chat.webhooks.slack(new Request("https://example.com"))
    ).rejects.toBe(failure);
    const data = await collect();
    expect(data["chat.webhook.count"].dataPoints).toHaveLength(1);
    expect(data["chat.webhook.count"].dataPoints[0].value).toBe(1);
    expect(data["chat.webhook.count"].dataPoints[0].attributes).toEqual({
      "chat.platform": "slack",
      "chat.outcome": "error",
    });
    expect(data["chat.webhook.duration"].dataPoints[0].value).toMatchObject({
      count: 1,
    });
  });

  it("coalesces debounced messages into one processed dispatch and records each enqueue", async () => {
    const { chat, deliver } = setup({
      strategy: "debounce",
      debounceMs: 20,
    });
    const handled: string[] = [];
    chat.onNewMention((_, message) => {
      handled.push(message.id);
    });
    const first = deliver("m1");
    await deliver("m2");
    await deliver("m3");
    await first;
    expect(handled).toEqual(["m3"]);
    const data = await collect();
    expect(data["chat.message.processed"].dataPoints).toMatchObject([
      {
        value: 1,
        attributes: {
          "chat.platform": "slack",
          "chat.concurrency": "debounce",
          "chat.outcome": "success",
        },
      },
    ]);
    expect(data["chat.queue.depth"].dataPoints).toHaveLength(1);
    expect(data["chat.queue.depth"].dataPoints[0].attributes).toEqual({
      "chat.platform": "slack",
      "chat.concurrency": "debounce",
    });
    expect(data["chat.queue.depth"].dataPoints[0].value).toMatchObject({
      count: 3,
      sum: 6,
      max: 3,
    });
  });
});
