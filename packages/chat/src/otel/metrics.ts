import { type Meter, type MeterProvider, metrics } from "@opentelemetry/api";
import type { ChatSpanAttributes, ChatTelemetryEvent } from "../telemetry";

function createInstruments(meter: Meter) {
  const duration = (name: string, description: string) =>
    meter.createHistogram(name, {
      description,
      unit: "s",
      advice: {
        explicitBucketBoundaries: [
          0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
          60, 120,
        ],
      },
    });
  return {
    webhooks: meter.createCounter("chat.webhook.count", {
      unit: "{request}",
      description: "Completed webhook calls, including failures.",
    }),
    webhookDuration: duration(
      "chat.webhook.duration",
      "Time until the adapter returns a response or throws."
    ),
    messages: meter.createCounter("chat.message.processed", {
      unit: "{message}",
      description: "Message dispatches, including failed dispatches.",
    }),
    duplicates: meter.createCounter("chat.message.duplicate", {
      unit: "{message}",
      description: "Deliveries skipped by deduplication.",
    }),
    dropped: meter.createCounter("chat.message.dropped", {
      unit: "{message}",
      description:
        "Messages rejected on lock conflict or by the drop-newest policy.",
    }),
    handlerDuration: duration(
      "chat.handler.duration",
      "Time spent executing a single registered handler."
    ),
    handlerErrors: meter.createCounter("chat.handler.errors", {
      unit: "{error}",
      description: "Handler invocations that threw or rejected.",
    }),
    threadPost: duration(
      "chat.thread.post.duration",
      "Time to complete a thread post, including streaming."
    ),
    channelPost: duration(
      "chat.channel.post.duration",
      "Time to complete a channel post, including streaming."
    ),
    contention: meter.createCounter("chat.lock.contention", {
      unit: "{attempt}",
      description: "Lock attempts that found the lock busy.",
    }),
    queueDepth:
      typeof meter.createGauge === "function"
        ? meter.createGauge("chat.queue.depth", {
            unit: "{message}",
            description:
              "Last observed depth of one queue, not the sum across queues.",
          })
        : undefined,
  };
}

// The host may install a provider after importing chat/otel or creating the bot.
const instruments = new WeakMap<
  MeterProvider,
  ReturnType<typeof createInstruments>
>();
function getInstruments() {
  const provider = metrics.getMeterProvider();
  let current = instruments.get(provider);
  if (!current) {
    current = createInstruments(provider.getMeter("chat"));
    instruments.set(provider, current);
  }
  return current;
}

export function recordEvent(event: ChatTelemetryEvent) {
  const meter = getInstruments();
  const labels = {
    "chat.platform": event.platform,
    "chat.concurrency": event.strategy,
  };
  switch (event.type) {
    case "message.processed":
      meter.messages.add(1, { ...labels, "chat.outcome": event.outcome });
      break;
    case "message.dropped":
      meter.dropped.add(1, { ...labels, "chat.reason": event.reason });
      break;
    case "queue.depth":
      meter.queueDepth?.record(event.depth, labels);
      break;
    default:
      break;
  }
}

export function recordOperation(
  name: string,
  platform: string,
  result: ChatSpanAttributes | undefined,
  outcome: string,
  duration: number
) {
  const meter = getInstruments();
  const labels = { "chat.platform": platform, "chat.outcome": outcome };
  if (name === "chat.webhook") {
    const status = result?.["http.response.status_code"];
    const attributes =
      typeof status === "number"
        ? { ...labels, "http.response.status_code": status }
        : labels;
    meter.webhooks.add(1, attributes);
    meter.webhookDuration.record(duration, attributes);
  } else if (name.startsWith("chat.on")) {
    const handlerName = name.slice(5);
    meter.handlerDuration.record(duration, {
      ...labels,
      "chat.handler": handlerName,
    });
    if (outcome === "error") {
      meter.handlerErrors.add(1, {
        "chat.platform": platform,
        "chat.handler": handlerName,
      });
    }
  } else if (name === "chat.thread.post") {
    meter.threadPost.record(duration, labels);
  } else if (name === "chat.channel.post") {
    meter.channelPost.record(duration, labels);
  } else if (
    name === "chat.deduplicate" &&
    result?.["chat.duplicate"] === true
  ) {
    meter.duplicates.add(1, { "chat.platform": platform });
  } else if (
    name === "chat.acquireLock" &&
    result?.["chat.lock.acquired"] === false
  ) {
    meter.contention.add(1, { "chat.platform": platform });
  }
}
