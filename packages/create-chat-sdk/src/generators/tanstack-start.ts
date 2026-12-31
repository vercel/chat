import type { ProjectConfig } from "../types.js";
import { discordGatewayHandler, needsDiscordGateway } from "./routes.js";

export function generateTanStackStartConfig(config: ProjectConfig): string {
  const options = needsDiscordGateway(config)
    ? `{
      vercel: {
        functionRules: { "/api/discord/gateway": { maxDuration: 800 } },
      },
    }`
    : "";
  return `import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";

export default defineConfig({
  server: { port: 3000 },
  plugins: [
    tanstackStart(),
    nitro(${options}),
    viteReact(),
  ],
});
`;
}

export const generateTanStackStartWebRoute = (): string =>
  `import { createFileRoute } from "@tanstack/react-router";
import { waitUntil } from "@vercel/functions";
import { bot } from "../../lib/bot";

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: ({ request }) => bot.webhooks.web(request, { waitUntil }),
      ANY: () => new Response("Method not allowed", {
        headers: { Allow: "POST" },
        status: 405,
      }),
    },
  },
});
`;

export const generateTanStackStartDiscordGatewayRoute = (): string =>
  `import { createFileRoute } from "@tanstack/react-router";
import { waitUntil } from "@vercel/functions";
import { useNitroHooks } from "nitro/app";
import { bot } from "../../../lib/bot";

// The listener outlives the cron request, but not the server.
const shutdown = new AbortController();
useNitroHooks().hook("shutdown", () => shutdown.abort());

${discordGatewayHandler}

export const Route = createFileRoute("/api/discord/gateway")({
  server: {
    handlers: {
      GET: ({ request }) => handleGateway(request, shutdown.signal),
      ANY: () => new Response("Method not allowed", {
        headers: { Allow: "GET" },
        status: 405,
      }),
    },
  },
});
`;
