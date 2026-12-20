import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createSlackAdapter } from "@chat-adapter/slack";
import express from "express";
import { expect, it, onTestFinished } from "vitest";
import { createApp } from "./src/app.js";
import { webhook } from "./src/webhook.js";

async function listen(app = createApp()) {
  const server = app.listen(0, "127.0.0.1");
  onTestFinished(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP listener");
  }
  return {
    post: (path: string, body: string, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body,
      }),
  };
}

it("streams the Web adapter's reply with its protocol headers", async () => {
  const { post } = await listen();
  const response = await post(
    "/api/chat",
    JSON.stringify({
      messages: [{ role: "user", parts: [{ type: "text", text: "Hello 👋" }] }],
    })
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
  const stream = await response.text();
  expect(stream).toContain('"delta":"You said: Hello 👋"');
  expect(stream).toContain("data: [DONE]");
});

it("forwards the adapter's JSON error and status", async () => {
  const { post } = await listen();
  const response = await post("/api/chat", "{");
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Invalid JSON body" });
});

it("only registers the Slack route when configured", async () => {
  const { post } = await listen();
  expect((await post("/api/webhooks/slack", "{}")).status).toBe(404);
});

it("preserves signed Slack payloads byte for byte", async () => {
  const signingSecret = "test-secret";
  const slack = createSlackAdapter({
    botToken: "xoxb-test",
    botUserId: "U_TEST",
    signingSecret,
  });
  const { post } = await listen(createApp(slack));
  const body = '{ "type": "url_verification", "challenge": "hello" }\n';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  const headers = {
    "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${signature}`,
  };
  const valid = await post("/api/webhooks/slack", body, headers);
  expect(valid.status).toBe(200);
  expect(await valid.json()).toEqual({ challenge: "hello" });
  const changed = await post("/api/webhooks/slack", body.trim(), headers);
  expect(changed.status).toBe(401);
  expect(await changed.text()).toBe("Invalid signature");
});

it("aborts the request without rejecting the route when a client stops reading", async () => {
  const app = express();
  let signal: AbortSignal | undefined;
  const stream = webhook(async (request) => {
    signal = request.signal;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from("first"));
          request.signal.addEventListener("abort", () => controller.close());
        },
      })
    );
  });
  const done = new Promise((resolve) => {
    app.post("/stream", (req, res, next) => {
      resolve(stream(req, res, next));
    });
  });
  const { post } = await listen(app);
  const response = await post("/stream", "");
  const reader = response.body?.getReader();
  expect((await reader?.read())?.done).toBe(false);
  await reader?.cancel();
  await expect(done).resolves.toBeUndefined();
  expect(signal?.aborted).toBe(true);
});
