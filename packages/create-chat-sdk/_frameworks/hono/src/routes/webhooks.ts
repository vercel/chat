import { waitUntil } from "@vercel/functions";
import { bot } from "../lib/bot.ts";

const handlers = new Map(Object.entries(bot.webhooks));

export function webhooks(request: Request, platform: string) {
  // WhatsApp and Messenger verify subscriptions with GET before sending events.
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET, POST" },
    });
  }
  const handler = handlers.get(platform);
  if (!handler) {
    return new Response(`Unknown platform: ${platform}`, { status: 404 });
  }
  return handler(request, { waitUntil });
}
