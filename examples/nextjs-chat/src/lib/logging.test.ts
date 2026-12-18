import { createLogger, initLogger, type WideEvent } from "evlog";
import { beforeEach, expect, it } from "vitest";
import { chatEvent, logger, observeStream, runChat } from "./logging";

const events: WideEvent[] = [];
beforeEach(() => {
  events.length = 0;
  initLogger({
    silent: true,
    drain: ({ event }) => {
      events.push(event);
    },
  });
});

it("correlates deferred work after the response and isolates concurrent deliveries", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tasks: Promise<unknown>[] = [];
  const deliver = async (platform: string) => {
    const request = createLogger();
    const response = await runChat(
      request,
      platform,
      ({ waitUntil }) => {
        waitUntil?.(Promise.resolve());
        waitUntil?.(
          gate.then(() => {
            chatEvent("mention");
            logger
              .child(platform)
              .info("Processing", { text: "private message" });
            if (platform === "slack") {
              logger.error(
                "Message processing error",
                new Error("private message")
              );
            }
          })
        );
        return Promise.resolve(new Response("OK"));
      },
      (task) => tasks.push(task)
    );
    expect(await response.text()).toBe("OK");
    return request.emit();
  };
  const requests = await Promise.all([deliver("slack"), deliver("web")]);
  expect(events).toHaveLength(2);
  expect(requests[0]?.deliveryId).not.toEqual(requests[1]?.deliveryId);
  release?.();
  await Promise.all(tasks);
  expect(events).toHaveLength(4);
  for (const request of requests) {
    expect(events).toContainEqual(
      expect.objectContaining({
        operation: "chat.background",
        platform: request?.platform,
        deliveryId: request?.deliveryId,
        eventType: "mention",
        level: request?.platform === "slack" ? "error" : "info",
      })
    );
  }
  expect(JSON.stringify(events)).not.toContain("private message");
});

it("forwards AI stream errors unchanged without logging their contents", async () => {
  const request = createLogger();
  const part = { type: "error", error: "private provider response" };
  async function* source() {
    yield part;
  }
  await runChat(
    request,
    "web",
    async () => {
      const chunks: (typeof part)[] = [];
      for await (const chunk of observeStream(source())) {
        chunks.push(chunk);
      }
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toBe(part);
      return new Response();
    },
    () => {
      throw new Error("Unexpected background work");
    }
  );
  expect(request.emit()).toMatchObject({
    level: "error",
    failedOperation: "AI stream failed",
  });
  expect(JSON.stringify(events)).not.toContain(part.error);
});

it("preserves deferred rejections and keeps raw errors out of the event", async () => {
  const failure = new Error("sensitive details");
  const tasks: Promise<unknown>[] = [];
  await runChat(
    createLogger(),
    "slack",
    ({ waitUntil }) => {
      waitUntil?.(Promise.reject(failure));
      return Promise.resolve(new Response());
    },
    (task) => tasks.push(task)
  );
  await expect(Promise.all(tasks)).rejects.toBe(failure);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    operation: "chat.background",
    level: "error",
  });
  expect(JSON.stringify(events)).not.toContain(failure.message);
});
