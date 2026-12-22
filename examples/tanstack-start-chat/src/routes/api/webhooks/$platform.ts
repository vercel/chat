import { createFileRoute } from "@tanstack/react-router";
import { waitUntil } from "@vercel/functions";
import { bot } from "../../../lib/bot";

export const Route = createFileRoute("/api/webhooks/$platform")({
  server: {
    handlers: {
      GET: ({ params }) => {
        if (!bot.getWebhook(params.platform)) {
          return new Response(`Unknown platform: ${params.platform}`, {
            status: 404,
          });
        }
        return new Response(`${params.platform} webhook endpoint is active`);
      },
      POST: ({ request, params }) => {
        const handler = bot.getWebhook(params.platform);
        if (!handler) {
          return new Response(`Unknown platform: ${params.platform}`, {
            status: 404,
          });
        }
        // waitUntil keeps the function alive after the platform gets its
        // fast acknowledgement, so the handler can finish streaming a reply
        return handler(request, { waitUntil });
      },
    },
  },
});
