import { useLogger } from "evlog";
import { toWebRequest } from "h3";
import { bot } from "../../lib/bot";
import { runChat } from "../../lib/logging";

type Platform = keyof typeof bot.webhooks;

export default defineEventHandler(async (event) => {
  const requestLog = useLogger(event);
  requestLog.set({ route: "webhook" });
  const platform = getRouterParam(event, "platform") as Platform;
  const handler = bot.webhooks[platform];

  if (!handler) {
    throw createError({
      statusCode: 404,
      message: `Unknown platform: ${platform}`,
    });
  }

  if (event.method === "GET") {
    requestLog.set({ platform });
    return `${platform} webhook endpoint is active`;
  }

  return runChat(
    requestLog,
    platform,
    (options) => handler(toWebRequest(event), options),
    (task) => event.waitUntil(task)
  );
});
