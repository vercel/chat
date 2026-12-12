import { after } from "next/server";
import { bot } from "@/lib/bot";
import { createError, useLogger, withEvlog } from "@/lib/evlog";
import { runChat } from "@/lib/logging";

/**
 * Web chat endpoint — receives `useChat` requests and streams responses
 * using the AI SDK UI message stream protocol. The same `bot` instance
 * handles Slack, Teams, etc., so any handler registered there fires here too.
 */
export const POST = withEvlog(async (request: Request): Promise<Response> => {
  const requestLog = useLogger();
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
  return await runChat(
    requestLog,
    "web",
    (options) => handler(request, options),
    (task) => after(task)
  );
});
