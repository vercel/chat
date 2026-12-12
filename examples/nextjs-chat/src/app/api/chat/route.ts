import { after } from "next/server";
import { bot } from "@/lib/bot";
import { useLogger, withEvlog } from "@/lib/evlog";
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
    return new Response("Web adapter not configured", { status: 500 });
  }
  return await runChat(
    requestLog,
    "web",
    (options) => handler(request, options),
    (task) => after(task)
  );
});
