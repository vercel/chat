import { randomUUID } from "node:crypto";
import type { SlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createWebAdapter } from "@chat-adapter/web";
import { Chat } from "chat";
import express from "express";
import { webhook } from "./webhook.js";

export function createApp(slack?: SlackAdapter) {
  const userName = "Express Bot";
  const web = createWebAdapter({
    userName,
    // Give each local request a fresh identity. Use your session in a real app.
    getUser: () => ({ id: randomUUID() }),
    persistMessageHistory: false,
  });
  const bot = new Chat({
    userName,
    adapters: { web, ...(slack && { slack }) },
    state: createMemoryState(),
  });

  bot.onDirectMessage(async (thread, message) => {
    await thread.post(`You said: ${message.text}`);
  });
  bot.onNewMention(async (thread) => {
    await thread.post("Hello from Express!");
  });

  const app = express();
  // Register these routes before express.json(). Slack signs the exact bytes.
  const raw = express.raw({ type: "*/*", inflate: false, limit: "1mb" });
  app.post("/api/chat", raw, webhook(bot.webhooks.web));
  if (bot.webhooks.slack) {
    app.post("/api/webhooks/slack", raw, webhook(bot.webhooks.slack));
  }
  return app;
}
