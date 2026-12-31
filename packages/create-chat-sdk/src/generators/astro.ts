import type { ProjectConfig } from "../types.js";
import { discordGatewayHandler, needsDiscordGateway } from "./routes.js";

export function generateAstroConfig(config: ProjectConfig): string {
  const options = needsDiscordGateway(config) ? "{ maxDuration: 800 }" : "";
  return `import { existsSync } from "node:fs";
import node from "@astrojs/node";
import vercel from "@astrojs/vercel";
import { defineConfig } from "astro/config";

const onVercel = process.env.VERCEL === "1";

// Chat SDK adapters read process.env, not Vite's import.meta.env.
const envFile = new URL(".env.local", import.meta.url);
if (!onVercel && existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

export default defineConfig({
  output: "server",
  adapter: onVercel
    ? vercel(${options})
    : node({ mode: "standalone" }),
  server: { port: 3000 },
});
`;
}

export const generateAstroWebRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import type { APIRoute } from "astro";
import { bot } from "../../lib/bot";

export const POST: APIRoute = ({ request }) =>
  bot.webhooks.web(request, { waitUntil });

export const ALL: APIRoute = () => new Response("Method not allowed", {
  headers: { Allow: "POST" },
  status: 405,
});
`;

export const generateAstroDiscordGatewayRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import type { APIRoute } from "astro";
import { bot } from "../../../lib/bot";

${discordGatewayHandler}

// Astro also dispatches HEAD to GET handlers. Only GET should start a listener.
export const ALL: APIRoute = ({ request }) => {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      headers: { Allow: "GET" },
      status: 405,
    });
  }
  return handleGateway(request);
};
`;
