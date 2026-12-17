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
  const platform = params.platform as keyof typeof bot.webhooks;
  if (!Object.hasOwn(bot.webhooks, platform)) {
    return new Response(`Unknown platform: ${platform}`, { status: 404 });
  }
  return bot.webhooks[platform](request, { waitUntil });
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
