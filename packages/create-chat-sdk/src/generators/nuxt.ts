import type { ProjectConfig } from "../types.js";
import { discordGatewayHandler, needsDiscordGateway } from "./routes.js";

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
import { defineHandler } from "nuxt/server";
import { bot } from "../../lib/bot";

${discordGatewayHandler}

export default defineHandler((event) => handleGateway(event.req));
`;
