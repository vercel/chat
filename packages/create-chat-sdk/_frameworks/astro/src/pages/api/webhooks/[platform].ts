import { waitUntil } from "@vercel/functions";
import type { APIRoute } from "astro";
import { bot } from "../../../lib/bot";

const webhooks = new Map(Object.entries(bot.webhooks));

export const ALL: APIRoute = ({ params, request }) => {
  // WhatsApp and Messenger verify subscriptions with GET before sending events.
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", {
      headers: { Allow: "GET, POST" },
      status: 405,
    });
  }

  const handler = params.platform ? webhooks.get(params.platform) : undefined;
  if (!handler) {
    return new Response(`Unknown platform: ${params.platform}`, {
      status: 404,
    });
  }
  return handler(request, { waitUntil });
};
