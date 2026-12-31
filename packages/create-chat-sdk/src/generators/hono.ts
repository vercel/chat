import type { ProjectConfig } from "../types.js";
import {
  discordGatewayHandler,
  needsDiscordGateway,
  needsWebRoute,
} from "./routes.js";

export function generateHonoApp(config: ProjectConfig): string {
  const imports = ['import { Hono } from "hono";'];
  const routes = [
    'app.all("/api/webhooks/:platform", (c) => webhooks(c.req.raw, c.req.param("platform")));',
  ];
  if (needsWebRoute(config)) {
    imports.push('import { chat } from "./routes/chat.ts";');
    routes.push('app.all("/api/chat", (c) => chat(c.req.raw));');
  }
  const discord = needsDiscordGateway(config);
  if (discord) {
    imports.push('import { gateway } from "./routes/discord.ts";');
    routes.push('app.all("/api/discord/gateway", (c) => gateway(c.req.raw));');
  }
  imports.push('import { webhooks } from "./routes/webhooks.ts";');
  return `${imports.join("\n")}

const app = new Hono();
${routes.join("\n")}

${discord ? "export const config = { maxDuration: 800 };\n" : ""}export default app;
`;
}

export const generateHonoWebRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import { bot } from "../lib/bot.ts";

export function chat(request: Request) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }
  return bot.webhooks.web(request, { waitUntil });
}
`;

export const generateHonoDiscordGatewayRoute = (): string =>
  `import { waitUntil } from "@vercel/functions";
import { bot } from "../lib/bot.ts";

${discordGatewayHandler}

export function gateway(request: Request) {
  // Hono also routes HEAD to GET handlers. Only GET should start a listener.
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET" },
    });
  }
  return handleGateway(request);
}
`;
