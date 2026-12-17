import { waitUntil } from "@vercel/functions";
import { defineEventHandler, getRouterParam, toWebRequest } from "h3";
import { bot } from "../../lib/bot";

type Platform = keyof typeof bot.webhooks;

export default defineEventHandler((event) => {
  const platform = getRouterParam(event, "platform") as Platform;
  if (!Object.hasOwn(bot.webhooks, platform)) {
    return new Response(`Unknown platform: ${platform}`, { status: 404 });
  }

  // WhatsApp and Messenger verify subscriptions with GET before sending events.
  if (event.method !== "GET" && event.method !== "POST") {
    return new Response("Method not allowed", {
      headers: { Allow: "GET, POST" },
      status: 405,
    });
  }

  return bot.webhooks[platform](toWebRequest(event), { waitUntil });
});
