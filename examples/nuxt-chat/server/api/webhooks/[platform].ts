import { createError, useLogger } from "evlog";
import { bot } from "../../lib/bot";
import { runChat } from "../../lib/logging";
import { toChatRequest } from "../../lib/web-request";

export default defineEventHandler(async (event) => {
  const requestLog = useLogger(event);
  requestLog.set({ route: "webhook" });
  const platform = getRouterParam(event, "platform") ?? "";
  const handler = bot.getWebhook(platform);
  if (!handler) {
    const code = "UNKNOWN_PLATFORM";
    requestLog.set({ errorCode: code });
    throw createError({
      status: 404,
      code,
      message: "Unknown platform",
      why: "No webhook adapter is configured for this platform.",
      fix: "Check the platform in the webhook URL and the adapter configuration.",
    });
  }

  if (event.method === "GET") {
    requestLog.set({ platform });
    return `${platform} webhook endpoint is active`;
  }

  return runChat(
    requestLog,
    platform,
    (options) => handler(toChatRequest(event), options),
    (task) => event.waitUntil(task)
  );
});
