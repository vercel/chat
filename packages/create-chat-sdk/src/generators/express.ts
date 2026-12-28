import type { ProjectConfig } from "../types.js";
import {
  discordGatewayHandler,
  needsDiscordGateway,
  needsWebRoute,
} from "./routes.js";

export function generateExpressApp(config: ProjectConfig): string {
  const imports = ['import express from "express";'];
  const routes = ['app.all("/api/webhooks/:platform", raw, webhooks);'];
  if (needsWebRoute(config)) {
    imports.push('import { chat } from "./routes/chat.ts";');
    routes.push('app.all("/api/chat", raw, chat);');
  }
  if (needsDiscordGateway(config)) {
    imports.push('import { gateway } from "./routes/discord.ts";');
    routes.push('app.all("/api/discord/gateway", gateway);');
  }
  imports.push('import { webhooks } from "./routes/webhooks.ts";');
  return `${imports.join("\n")}

const app = express();
// Register these routes before JSON or form parsers. Platforms sign the exact bytes.
const raw = express.raw({ type: () => true, inflate: false, limit: "1mb" });
${routes.join("\n")}

export default app;
`;
}

export const generateExpressWebRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import { bot } from "../lib/bot.ts";
import { webhook } from "../webhook.ts";

export const chat = webhook(["POST"], (request) =>
  bot.webhooks.web(request, { waitUntil })
);
`;

export const generateExpressDiscordGatewayRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import { bot } from "../lib/bot.ts";
import { webhook } from "../webhook.ts";

${discordGatewayHandler}

export const gateway = webhook(["GET"], (request) => handleGateway(request));
`;
