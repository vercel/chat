import { createError, useLogger } from "evlog";
import { bot } from "../lib/bot";
import { runChat } from "../lib/logging";
import { toChatRequest } from "../lib/web-request";

export default defineEventHandler((event) => {
  const requestLog = useLogger(event);
  requestLog.set({ route: "chat" });
  const handler = bot.webhooks.web;
  if (!handler) {
    const code = "WEB_ADAPTER_NOT_CONFIGURED";
    requestLog.set({ errorCode: code });
    throw createError({
      status: 500,
      code,
      message: "Web adapter not configured",
      why: "The chat endpoint requires the web adapter.",
      fix: "Register the web adapter in buildAdapters() and restart the app.",
    });
  }
  return runChat(
    requestLog,
    "web",
    (options) => handler(toChatRequest(event), options),
    (task) => event.waitUntil(task)
  );
});
