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
      // Return 404 for unknown webhooks instead of Nuxt's welcome page.
      // Remove this hook if you add app/app.vue or app/pages/ to render pages.
      config.renderer = undefined;
    },
  },
${nitro}});
`;
}

export const generateNuxtWebRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import { defineHandler } from "nuxt/server";
import { bot } from "../lib/bot";

export default defineHandler((event) =>
  bot.webhooks.web(event.req, { waitUntil })
);
`;

export const generateNuxtDiscordGatewayRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import { defineHandler, getRequestHeader } from "nuxt/server";
import { bot } from "../../lib/bot";

export default defineHandler(async (event) => {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return new Response("CRON_SECRET not configured", { status: 500 });
  }
  if (getRequestHeader(event, "authorization") !== \`Bearer \${cronSecret}\`) {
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
