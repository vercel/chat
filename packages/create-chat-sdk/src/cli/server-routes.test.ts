import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProgram } from "./program.js";

const frameworks = ["nuxt", "tanstack-start", "astro"] as const;
type Framework = (typeof frameworks)[number];

// Expose only the portable Nuxt event fields, not legacy fields like event.method.
interface NuxtEvent {
  context: { params: Record<string, string> };
  req: Request;
}

type Handler<Event> = (event: Event) => Response | Promise<Response>;

type RouteHandlers = Record<
  string,
  Handler<{ request: Request; params: Record<string, string> }>
>;

interface StartRoute {
  server: {
    handlers: RouteHandlers;
  };
}

function loadRoutes(
  tmpDir: string,
  framework: Framework,
  env: NodeJS.ProcessEnv = {}
) {
  const nuxt = framework === "nuxt";
  const root = path.join(tmpDir, "bot", nuxt ? "server" : "src");
  const waitUntil = vi.fn();
  const response = new Response("accepted", {
    status: 202,
    headers: { "x-adapter": "test" },
  });
  const startGatewayListener = vi.fn().mockResolvedValue(response);
  const webhooks = {
    discord: vi.fn().mockResolvedValue(response),
    web: vi.fn().mockResolvedValue(response),
  };
  const webhookHandlers = new Map(Object.entries(webhooks));
  const bot = {
    getAdapter: vi.fn(() => ({ startGatewayListener })),
    getWebhook: vi.fn((platform: string) => webhookHandlers.get(platform)),
    initialize: vi.fn().mockResolvedValue(undefined),
    webhooks,
  };
  const hooks = new Map<string, () => void>();
  const modules = new Map<string, unknown>([
    ["nitro/app", { useNitroHooks: () => ({ hook: hooks.set.bind(hooks) }) }],
    [
      "nuxt/server",
      {
        defineHandler: (handler: Handler<NuxtEvent>) => handler,
        getRouterParam: (event: NuxtEvent, name: string) =>
          event.context.params[name],
      },
    ],
    [
      "@tanstack/react-router",
      { createFileRoute: () => (options: StartRoute) => options },
    ],
    ["@vercel/functions", { waitUntil }],
    [path.join(root, "lib/bot"), { bot }],
  ]);
  const api = {
    astro: "pages/api",
    nuxt: "api",
    "tanstack-start": "routes/api",
  };
  function load(file: string) {
    const filename = path.join(root, api[framework], file);
    const { outputText } = ts.transpileModule(
      fs.readFileSync(filename, "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }
    );
    const exports = {} as RouteHandlers & {
      default: Handler<NuxtEvent>;
      Route: StartRoute;
    };
    runInNewContext(
      outputText,
      {
        AbortController,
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
    return (request: Request, params: Record<string, string> = {}) => {
      if (nuxt) {
        return exports.default({ req: request, context: { params } });
      }
      if (framework === "astro") {
        const handle =
          exports[request.method] ??
          exports.ALL ??
          (request.method === "HEAD" ? exports.GET : undefined);
        return handle
          ? handle({ request, params })
          : new Response(null, { status: 404 });
      }
      const { handlers } = exports.Route.server;
      const handle = handlers[request.method] ?? handlers.ANY;
      return handle({ request, params });
    };
  }
  return {
    bot,
    hooks,
    chat: load(nuxt ? "chat.post.ts" : "chat.ts"),
    gateway: load(nuxt ? "discord/gateway.get.ts" : "discord/gateway.ts"),
    webhook: load(
      framework === "tanstack-start"
        ? "webhooks/$platform.ts"
        : "webhooks/[platform].ts"
    ),
    response,
    startGatewayListener,
    waitUntil,
  };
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

describe.each(frameworks)("generated %s routes", (framework) => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `create-chat-sdk-${framework}-`)
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    try {
      await createProgram().parseAsync([
        "node",
        "create-chat-sdk",
        "bot",
        "--framework",
        framework,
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

  const routes = (env?: NodeJS.ProcessEnv) =>
    loadRoutes(tmpDir, framework, env);

  it.each([
    ["GET", "web"],
    ["GET", "discord"],
    ["POST", "web"],
    ["POST", "discord"],
  ] as const)("forwards the raw %s request to %s", async (method, platform) => {
    const { bot, webhook, response, waitUntil } = routes();
    const request = webhookRequest(method, platform);
    const adapter = bot.webhooks[platform];
    const result = await webhook(request, { platform });
    expect(result).toBe(response);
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
    ["POST", "unknown"],
    ["GET", "constructor"],
  ])("rejects %s for unknown platform %s", async (method, platform) => {
    const { bot, webhook } = routes();
    const result = await webhook(webhookRequest(method, platform), {
      platform,
    });
    expect(result.status).toBe(404);
    expect(bot.webhooks.discord).not.toHaveBeenCalled();
    expect(bot.webhooks.web).not.toHaveBeenCalled();
  });

  if (framework !== "tanstack-start") {
    it("rejects a missing platform without dispatching a webhook", async () => {
      const { bot, webhook } = routes();
      const result = await webhook(webhookRequest("POST", ""));
      expect(result.status).toBe(404);
      if (framework === "nuxt") {
        expect(bot.getWebhook).not.toHaveBeenCalled();
      }
      expect(bot.webhooks.discord).not.toHaveBeenCalled();
      expect(bot.webhooks.web).not.toHaveBeenCalled();
    });
  }

  it.each([
    "PUT",
    "HEAD",
  ])("rejects %s on the webhook route", async (method) => {
    const { bot, webhook } = routes();
    const result = await webhook(webhookRequest(method, "discord"), {
      platform: "discord",
    });
    expect(result.status).toBe(405);
    expect(result.headers.get("allow")).toBe("GET, POST");
    expect(bot.webhooks.discord).not.toHaveBeenCalled();
    expect(bot.webhooks.web).not.toHaveBeenCalled();
  });

  if (framework !== "nuxt") {
    it.each([
      ["chat", "/api/chat", "GET", "POST"],
      ["chat", "/api/chat", "HEAD", "POST"],
      ["gateway", "/api/discord/gateway", "POST", "GET"],
      ["gateway", "/api/discord/gateway", "HEAD", "GET"],
    ] as const)("rejects unsupported %s methods", async (route, url, method, allow) => {
      const handlers = routes();
      const result = await handlers[route](
        new Request(`https://example.com${url}`, { method })
      );
      expect(result.status).toBe(405);
      expect(result.headers.get("allow")).toBe(allow);
      expect(handlers.bot.webhooks.web).not.toHaveBeenCalled();
      expect(handlers.bot.initialize).not.toHaveBeenCalled();
      expect(handlers.startGatewayListener).not.toHaveBeenCalled();
    });
  }

  it("forwards chat messages to the web adapter", async () => {
    const { bot, chat, response, waitUntil } = routes();
    const request = new Request("https://example.com/api/chat", {
      method: "POST",
      body: payload,
    });
    expect(await chat(request)).toBe(response);
    expect(await request.text()).toBe(payload);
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
    const { bot, gateway, startGatewayListener } = routes(env);
    expect((await gateway(gatewayRequest())).status).toBe(status);
    expect(bot.initialize).not.toHaveBeenCalled();
    expect(bot.getAdapter).not.toHaveBeenCalled();
    expect(startGatewayListener).not.toHaveBeenCalled();
  });

  it.each([
    ["prod.example.com", "prod.example.com"],
    [undefined, "preview.example.com"],
  ])("starts the gateway with production URL %s and host %s", async (production, host) => {
    const { bot, gateway, hooks, response, startGatewayListener, waitUntil } =
      routes({
        CRON_SECRET: "test",
        VERCEL_PROJECT_PRODUCTION_URL: production,
        VERCEL_URL: "preview.example.com",
      });
    expect(await gateway(gatewayRequest())).toBe(response);
    expect(bot.initialize).toHaveBeenCalledBefore(bot.getAdapter);
    expect(bot.getAdapter).toHaveBeenCalledExactlyOnceWith("discord");
    expect(startGatewayListener).toHaveBeenCalledExactlyOnceWith(
      { waitUntil },
      600000,
      framework === "tanstack-start" ? expect.any(AbortSignal) : undefined,
      `https://${host}/api/webhooks/discord`
    );
    if (framework === "tanstack-start") {
      const signal = startGatewayListener.mock.calls[0][2] as AbortSignal;
      expect(signal.aborted).toBe(false);
      hooks.get("shutdown")?.();
      expect(signal.aborted).toBe(true);
    }
  });
});
