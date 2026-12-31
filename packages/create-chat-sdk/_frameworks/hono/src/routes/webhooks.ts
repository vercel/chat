import { waitUntil } from "@vercel/functions";
import { bot } from "../lib/bot.ts";

const handlers = new Map(Object.entries(bot.webhooks));

// A TLS proxy can change the origin that adapters such as Twilio verify.
function publicRequest(request: Request): Request {
  const publicUrl = process.env.PUBLIC_URL;
  if (!publicUrl) {
    return request;
  }
  const { origin } = new URL(publicUrl);
  const url = new URL(request.url);
  if (url.origin === origin) {
    return request;
  }
  return new Request(origin + url.pathname + url.search, request);
}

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
  return handler(publicRequest(request), { waitUntil });
}
