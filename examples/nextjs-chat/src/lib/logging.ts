import { AsyncLocalStorage } from "node:async_hooks";
import { trace } from "@opentelemetry/api";
import type { LanguageModelUsage } from "ai";
import type { Logger, WebhookOptions } from "chat";
import { createLogger, log, type RequestLogger } from "evlog";

// The bot and adapters are singletons. Resolve the logger at call time so
// concurrent deliveries never share context.
const delivery = new AsyncLocalStorage<{ logger: RequestLogger }>();

export function chatEvent(eventType: string) {
  const span =
    process.env.CHAT_OTEL_ENABLED === "1" ? trace.getActiveSpan() : undefined;
  delivery.getStore()?.logger.set({
    eventType,
    ...(span?.isRecording() && { traceId: span.spanContext().traceId }),
  });
}

// A provider can send an error part without rejecting the stream.
export async function* observeStream<T extends { type: string }>(
  stream: AsyncIterable<T>
) {
  for await (const part of stream) {
    if (part.type === "error") {
      logger.error("AI stream failed");
    }
    yield part;
  }
}

export function logGeneration() {
  const start = performance.now();
  return ({
    model,
    usage,
    finishReason,
  }: {
    model: { modelId: string };
    usage: LanguageModelUsage;
    finishReason: string;
  }) => {
    delivery.getStore()?.logger.set({
      ai: {
        model: model.modelId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        finishReason,
        durationMs: Math.round(performance.now() - start),
      },
    });
  };
}

// SDK arguments can contain entire messages, credentials, and provider errors.
// Keep operation labels, not payloads or raw exceptions.
function sdkLogger(scope: string): Logger {
  function write(level: "debug" | "info" | "warn" | "error", message: string) {
    // The Notion adapter can put a verification token directly in the label.
    if (message.includes("verification_token=")) {
      return;
    }
    const logger = delivery.getStore()?.logger;
    if (logger) {
      if (level === "error") {
        logger.error(message, { failedOperation: message, scope });
      } else {
        logger[level](message, { scope });
      }
    } else if (level !== "debug") {
      log[level]({ scope, message });
    }
  }
  return {
    child: (name) => sdkLogger(`${scope}:${name}`),
    debug: (message) => write("debug", message),
    info: (message) => write("info", message),
    warn: (message) => write("warn", message),
    error: (message) => write("error", message),
  };
}
export const logger = sdkLogger("chat");

export async function runChat(
  requestLog: RequestLogger,
  platform: string,
  handle: (options: WebhookOptions) => Promise<Response>,
  waitUntil: NonNullable<WebhookOptions["waitUntil"]>
) {
  const deliveryId = crypto.randomUUID();
  requestLog.set({ platform, deliveryId });
  const context = { logger: requestLog };
  // The framework seals its event at response time. Switch to a separate
  // event when the adapter schedules work, without delaying the response.
  let pending = 1;
  function finish() {
    pending--;
    if (!pending && context.logger !== requestLog) {
      context.logger.emit();
    }
  }
  return await delivery.run(context, async () => {
    try {
      return await handle({
        waitUntil(task) {
          if (context.logger === requestLog) {
            context.logger = createLogger({
              operation: "chat.background",
              deliveryId,
              platform,
            });
          }
          pending++;
          waitUntil(
            task
              .catch((error: unknown) => {
                context.logger.error("Background task failed", {
                  failedOperation: "background",
                });
                throw error;
              })
              .finally(finish)
          );
        },
      });
    } finally {
      finish();
    }
  });
}
