import { waitUntil } from "@vercel/functions";
import { defineHandler, getRouterParam } from "nuxt/server";
import { bot } from "../../lib/bot";

export default defineHandler((event) => {
  const platform = getRouterParam(event, "platform");
  const handler = platform ? bot.getWebhook(platform) : undefined;
  if (!handler) {
    return new Response(`Unknown platform: ${platform}`, { status: 404 });
  }

  // WhatsApp and Messenger verify subscriptions with GET before sending events.
  if (event.req.method !== "GET" && event.req.method !== "POST") {
    return new Response("Method not allowed", {
      headers: { Allow: "GET, POST" },
      status: 405,
    });
  }

  return handler(event.req, { waitUntil });
});
