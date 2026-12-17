import { waitUntil } from "@vercel/functions";
import { defineHandler, getRouterParam } from "nuxt/server";
import { bot } from "../../lib/bot";

type Platform = keyof typeof bot.webhooks;

export default defineHandler((event) => {
  const platform = getRouterParam(event, "platform") as Platform;
  if (!Object.hasOwn(bot.webhooks, platform)) {
    return new Response(`Unknown platform: ${platform}`, { status: 404 });
  }

  // WhatsApp and Messenger verify subscriptions with GET before sending events.
  if (event.req.method !== "GET" && event.req.method !== "POST") {
    return new Response("Method not allowed", {
      headers: { Allow: "GET, POST" },
      status: 405,
    });
  }

  return bot.webhooks[platform](event.req, { waitUntil });
});
