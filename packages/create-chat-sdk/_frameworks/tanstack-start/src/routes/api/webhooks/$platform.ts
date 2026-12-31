import { createFileRoute } from "@tanstack/react-router";
import { waitUntil } from "@vercel/functions";
import { bot } from "../../../lib/bot";

function handleRequest({
  request,
  params,
}: {
  request: Request;
  params: { platform: string };
}) {
  const { platform } = params;
  const handler = bot.getWebhook(platform);
  if (!handler) {
    return new Response(`Unknown platform: ${platform}`, { status: 404 });
  }
  return handler(request, { waitUntil });
}

export const Route = createFileRoute("/api/webhooks/$platform")({
  server: {
    // WhatsApp and Messenger verify subscriptions with GET before sending events.
    handlers: {
      GET: handleRequest,
      POST: handleRequest,
      ANY: () =>
        new Response("Method not allowed", {
          headers: { Allow: "GET, POST" },
          status: 405,
        }),
    },
  },
});
