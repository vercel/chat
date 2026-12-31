import {
  generateAstroConfig,
  generateAstroDiscordGatewayRoute,
  generateAstroWebRoute,
} from "./generators/astro.js";
import {
  generateExpressApp,
  generateExpressDiscordGatewayRoute,
  generateExpressWebRoute,
} from "./generators/express.js";
import {
  generateHonoApp,
  generateHonoDiscordGatewayRoute,
  generateHonoWebRoute,
} from "./generators/hono.js";
import { generateNextConfig } from "./generators/next-config.js";
import {
  generateNuxtConfig,
  generateNuxtDiscordGatewayRoute,
  generateNuxtWebRoute,
} from "./generators/nuxt.js";
import {
  generateDiscordGatewayRoute,
  generateWebRoute,
} from "./generators/routes.js";
import {
  generateTanStackStartConfig,
  generateTanStackStartDiscordGatewayRoute,
  generateTanStackStartWebRoute,
} from "./generators/tanstack-start.js";
import type { Framework, ProjectConfig } from "./types.js";

interface FrameworkSpec {
  auth: string;
  bot: string;
  config: string;
  discord: string;
  env: string;
  generateConfig: (config: ProjectConfig) => string;
  generateDiscord: () => string;
  generateWeb: () => string;
  web: string;
  webhook: string;
}

const nodePaths = {
  auth: "src/lib/auth-stub.ts",
  bot: "src/lib/bot.ts",
  config: "src/index.ts",
  discord: "src/routes/discord.ts",
  env: ".env",
  web: "src/routes/chat.ts",
  webhook: "src/routes/webhooks.ts",
} as const;

export const frameworks = {
  astro: {
    auth: "src/lib/auth-stub.ts",
    bot: "src/lib/bot.ts",
    config: "astro.config.ts",
    discord: "src/pages/api/discord/gateway.ts",
    env: ".env.local",
    generateConfig: generateAstroConfig,
    generateDiscord: generateAstroDiscordGatewayRoute,
    generateWeb: generateAstroWebRoute,
    web: "src/pages/api/chat.ts",
    webhook: "src/pages/api/webhooks/[platform].ts",
  },
  express: {
    ...nodePaths,
    generateConfig: generateExpressApp,
    generateDiscord: generateExpressDiscordGatewayRoute,
    generateWeb: generateExpressWebRoute,
  },
  hono: {
    ...nodePaths,
    generateConfig: generateHonoApp,
    generateDiscord: generateHonoDiscordGatewayRoute,
    generateWeb: generateHonoWebRoute,
  },
  nextjs: {
    auth: "src/lib/auth-stub.ts",
    bot: "src/lib/bot.ts",
    config: "next.config.ts",
    discord: "src/app/api/discord/gateway/route.ts",
    env: ".env.local",
    generateConfig: generateNextConfig,
    generateDiscord: generateDiscordGatewayRoute,
    generateWeb: generateWebRoute,
    web: "src/app/api/chat/route.ts",
    webhook: "src/app/api/webhooks/[platform]/route.ts",
  },
  nuxt: {
    auth: "server/lib/auth-stub.ts",
    bot: "server/lib/bot.ts",
    config: "nuxt.config.ts",
    discord: "server/api/discord/gateway.get.ts",
    env: ".env",
    generateConfig: generateNuxtConfig,
    generateDiscord: generateNuxtDiscordGatewayRoute,
    generateWeb: generateNuxtWebRoute,
    web: "server/api/chat.post.ts",
    webhook: "server/api/webhooks/[platform].ts",
  },
  "tanstack-start": {
    auth: "src/lib/auth-stub.ts",
    bot: "src/lib/bot.ts",
    config: "vite.config.ts",
    discord: "src/routes/api/discord/gateway.ts",
    env: ".env.local",
    generateConfig: generateTanStackStartConfig,
    generateDiscord: generateTanStackStartDiscordGatewayRoute,
    generateWeb: generateTanStackStartWebRoute,
    web: "src/routes/api/chat.ts",
    webhook: "src/routes/api/webhooks/$platform.ts",
  },
} as const satisfies Record<Framework, FrameworkSpec>;
