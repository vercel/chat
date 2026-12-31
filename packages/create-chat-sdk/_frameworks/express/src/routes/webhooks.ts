import { waitUntil } from "@vercel/functions";
import { bot } from "../lib/bot.ts";
import { webhook } from "../webhook.ts";

const handlers = new Map(Object.entries(bot.webhooks));

// WhatsApp and Messenger verify subscriptions with GET before sending events.
export const webhooks = webhook(["GET", "POST"], async (request, platform) => {
  const handler = handlers.get(platform);
  if (!handler) {
    return new Response(`Unknown platform: ${platform}`, { status: 404 });
  }
  return handler(request, { waitUntil });
});
