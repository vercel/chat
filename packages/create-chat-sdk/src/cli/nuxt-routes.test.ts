import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import {
  createApp,
  createRouter,
  defineEventHandler,
  type EventHandler,
  getHeader,
  getRouterParam,
  toWebHandler,
  toWebRequest,
} from "h3";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProgram } from "./program.js";

let tmpDir: string;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-chat-sdk-nuxt-"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
  try {
    await createProgram().parseAsync([
      "node",
      "create-chat-sdk",
      "bot",
      "--framework",
      "nuxt",
      "--adapter",
      "web",
      "discord",
      "memory",
      "-yq",
      "--skip-install",
      "--no-git",
    ]);
  } finally {
    cwd.mockRestore();
  }
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Execute the emitted TypeScript against H3. Only the bot and Vercel's
// invocation context are stand-ins, so H3 handles routing and conversion.
function loadRoutes(env: NodeJS.ProcessEnv = {}) {
  const waitUntil = vi.fn();
  const response = new Response("accepted", {
    status: 202,
    headers: { "x-adapter": "test" },
  });
  const startGatewayListener = vi.fn().mockResolvedValue(response);
  const bot = {
    getAdapter: vi.fn(() => ({ startGatewayListener })),
    initialize: vi.fn().mockResolvedValue(undefined),
    webhooks: {
      discord: vi.fn().mockResolvedValue(response),
      web: vi.fn().mockResolvedValue(response),
    },
  };
  const modules = new Map<string, unknown>([
    ["h3", { defineEventHandler, getHeader, getRouterParam, toWebRequest }],
    ["@vercel/functions", { waitUntil }],
    [path.join(tmpDir, "bot/server/lib/bot"), { bot }],
  ]);
  function load(file: string) {
    const filename = path.join(tmpDir, "bot/server", file);
    const { outputText } = ts.transpileModule(
      fs.readFileSync(filename, "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }
    );
    const exports = {} as { default: EventHandler };
    runInNewContext(
      outputText,
      {
        exports,
        process: { env },
        Response,
        require: (id: string) =>
          modules.get(
            id.startsWith(".") ? path.resolve(path.dirname(filename), id) : id
          ),
      },
      { filename }
    );
    return exports.default;
  }
  const app = createApp();
  const router = createRouter();
  router.use("/api/webhooks/:platform", load("api/webhooks/[platform].ts"));
  router.post("/api/chat", load("api/chat.post.ts"));
  router.get("/api/discord/gateway", load("api/discord/gateway.get.ts"));
  app.use(router);
  return { bot, handle: toWebHandler(app), startGatewayListener, waitUntil };
}

const payload = ' { "text": "Hello, 世界" }\n';

function webhookRequest(method: string, platform: string) {
  return new Request(
    `https://example.com/api/webhooks/${platform}?challenge=hello%20world`,
    {
      method,
      headers: { "x-signature": "test" },
      body: method === "POST" ? payload : undefined,
    }
  );
}

function gatewayRequest() {
  return new Request("https://example.com/api/discord/gateway", {
    headers: { authorization: "Bearer test" },
  });
}

describe("generated Nuxt routes", () => {
  it.each([
    ["GET", "web"],
    ["GET", "discord"],
    ["POST", "web"],
    ["POST", "discord"],
  ] as const)("forwards the raw %s request to %s", async (method, platform) => {
    const { bot, handle, waitUntil } = loadRoutes();
    const request = webhookRequest(method, platform);
    const adapter = bot.webhooks[platform];
    const result = await handle(request);
    expect(result.status).toBe(202);
    expect(result.headers.get("x-adapter")).toBe("test");
    expect(await result.text()).toBe("accepted");
    expect(adapter).toHaveBeenCalledExactlyOnceWith(request, {
      waitUntil,
    });
    expect(adapter.mock.calls[0][0]).toBe(request);
    expect(await request.text()).toBe(method === "POST" ? payload : "");
  });

  it.each([
    ["POST", "unknown", 404],
    ["GET", "constructor", 404],
    ["PUT", "discord", 405],
  ] as const)("rejects %s for %s with %i", async (method, platform, status) => {
    const { bot, handle } = loadRoutes();
    const result = await handle(webhookRequest(method, platform));
    expect(result.status).toBe(status);
    expect(bot.webhooks.discord).not.toHaveBeenCalled();
    expect(bot.webhooks.web).not.toHaveBeenCalled();
  });

  it("forwards chat messages to the web adapter", async () => {
    const { bot, handle, waitUntil } = loadRoutes();
    const request = new Request("https://example.com/api/chat", {
      method: "POST",
    });
    expect(await (await handle(request)).text()).toBe("accepted");
    expect(bot.webhooks.web).toHaveBeenCalledExactlyOnceWith(request, {
      waitUntil,
    });
    expect(bot.webhooks.web.mock.calls[0][0]).toBe(request);
  });

  it.each([
    ["missing secret", { VERCEL_URL: "preview.example.com" }, 500],
    [
      "wrong token",
      { CRON_SECRET: "different", VERCEL_URL: "preview.example.com" },
      401,
    ],
    ["missing host", { CRON_SECRET: "test" }, 500],
  ] as const)("rejects gateway requests: %s", async (_, env, status) => {
    const { bot, handle, startGatewayListener } = loadRoutes(env);
    expect((await handle(gatewayRequest())).status).toBe(status);
    expect(bot.initialize).not.toHaveBeenCalled();
    expect(startGatewayListener).not.toHaveBeenCalled();
  });

  it.each([
    ["prod.example.com", "prod.example.com"],
    [undefined, "preview.example.com"],
  ])("starts the gateway with production URL %s and host %s", async (production, host) => {
    const { bot, handle, startGatewayListener, waitUntil } = loadRoutes({
      CRON_SECRET: "test",
      VERCEL_PROJECT_PRODUCTION_URL: production,
      VERCEL_URL: "preview.example.com",
    });
    expect(await (await handle(gatewayRequest())).text()).toBe("accepted");
    expect(bot.initialize).toHaveBeenCalledBefore(bot.getAdapter);
    expect(bot.getAdapter).toHaveBeenCalledExactlyOnceWith("discord");
    expect(startGatewayListener).toHaveBeenCalledExactlyOnceWith(
      { waitUntil },
      600000,
      undefined,
      `https://${host}/api/webhooks/discord`
    );
  });
});
