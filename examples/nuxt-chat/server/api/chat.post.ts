import { useLogger } from "evlog";
import { toWebRequest } from "h3";
import { bot } from "../lib/bot";
import { runChat } from "../lib/logging";

export default defineEventHandler((event) => {
  const requestLog = useLogger(event);
  requestLog.set({ route: "chat" });
  const handler = bot.webhooks.web;
  if (!handler) {
    throw createError({
      statusCode: 500,
      message: "Web adapter not configured",
    });
  }
  return runChat(
    requestLog,
    "web",
    (options) => handler(toWebRequest(event), options),
    (task) => event.waitUntil(task)
  );
});
