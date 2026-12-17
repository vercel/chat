import type { ProjectConfig } from "../types.js";
import { needsDiscordGateway } from "./routes.js";

export function generateNuxtConfig(config: ProjectConfig): string {
  // Nitro targets a shared Vercel function. A route-level maxDuration export
  // would not configure the function that keeps the Gateway listener alive.
  const nitro = needsDiscordGateway(config)
    ? "  nitro: { vercel: { functions: { maxDuration: 800 } } },\n"
    : "";
  return `export default defineNuxtConfig({
  compatibilityDate: "2025-07-15",
  devtools: { enabled: false },
  hooks: {
    "nitro:config"(config) {
      // Don't acknowledge unknown webhooks with Nuxt's welcome page.
      config.renderer = undefined;
    },
  },
${nitro}});
`;
}

export const generateNuxtWebRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import { defineEventHandler, toWebRequest } from "h3";
import { bot } from "../lib/bot";

export default defineEventHandler((event) =>
  bot.webhooks.web(toWebRequest(event), { waitUntil })
);
`;

export const generateNuxtDiscordGatewayRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import { defineEventHandler, getHeader } from "h3";
import { bot } from "../../lib/bot";

export default defineEventHandler(async (event) => {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return new Response("CRON_SECRET not configured", { status: 500 });
  }
  if (getHeader(event, "authorization") !== \`Bearer \${cronSecret}\`) {
    return new Response("Unauthorized", { status: 401 });
  }

  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (!host) {
    return new Response("Webhook host not configured", { status: 500 });
  }

  await bot.initialize();
  return bot.getAdapter("discord").startGatewayListener(
    { waitUntil },
    600_000,
    undefined,
    \`https://\${host}/api/webhooks/discord\`
  );
});
`;
