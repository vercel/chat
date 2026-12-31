import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import express, { type Express } from "express";
import { Hono } from "hono";
import ts from "typescript";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createProgram } from "./program.js";

const frameworks = ["nuxt", "tanstack-start", "astro", "hono"] as const;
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

function mockBot() {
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
  const bot = {
    getAdapter: vi.fn(() => ({ startGatewayListener })),
    initialize: vi.fn().mockResolvedValue(undefined),
    webhooks,
  };
  return { bot, response, startGatewayListener, waitUntil };
}

function loadRoutes(
  tmpDir: string,
  framework: Framework,
  env: NodeJS.ProcessEnv = {}
) {
  const nuxt = framework === "nuxt";
  const root = path.join(tmpDir, "bot", nuxt ? "server" : "src");
  const { bot: base, response, startGatewayListener, waitUntil } = mockBot();
  const webhookHandlers = new Map(Object.entries(base.webhooks));
  const bot = {
    ...base,
    getWebhook: vi.fn((platform: string) => webhookHandlers.get(platform)),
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
  function evaluate<T>(filename: string): T {
    const { outputText } = ts.transpileModule(
      fs.readFileSync(filename, "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }
    );
    const exports = {} as T;
    runInNewContext(
      outputText,
      {
        AbortController,
        exports,
        process: { env },
        Request,
        Response,
        URL,
        require: (id: string) =>
          modules.get(
            id.startsWith(".") ? path.resolve(path.dirname(filename), id) : id
          ),
      },
      { filename }
    );
    return exports;
  }
  if (framework === "hono") {
    modules.set("hono", { Hono });
    modules.set(path.join(root, "lib/bot.ts"), { bot });
    for (const file of ["chat.ts", "discord.ts", "webhooks.ts"]) {
      const filename = path.join(root, "routes", file);
      modules.set(filename, evaluate(filename));
    }
    const { default: app, config } = evaluate<{
      config: { maxDuration: number };
      default: Hono;
    }>(path.join(root, "index.ts"));
    const dispatch = (request: Request) => app.fetch(request);
    return {
      bot,
      hooks,
      chat: dispatch,
      config,
      gateway: dispatch,
      webhook: dispatch,
      response,
      startGatewayListener,
      waitUntil,
    };
  }
  const apiDir = path.join(root, api[framework]);
  function load(file: string) {
    const exports = evaluate<
      RouteHandlers & {
        default: Handler<NuxtEvent>;
        Route: StartRoute;
      }
    >(path.join(apiDir, file));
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

async function scaffoldRoutes(
  tmpDir: string,
  framework: Framework | "express"
) {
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
}

describe.each(frameworks)("generated %s routes", (framework) => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `create-chat-sdk-${framework}-`)
    );
    await scaffoldRoutes(tmpDir, framework);
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const routes = (env?: NodeJS.ProcessEnv) =>
    loadRoutes(tmpDir, framework, env);

  if (framework === "hono") {
    it.each([
      "GET",
      "POST",
    ])("uses PUBLIC_URL for proxied %s webhooks without consuming the body", async (method) => {
      const { bot, webhook, waitUntil } = routes({
        PUBLIC_URL: "https://bot.example.com:8443/",
      });
      const path = "/api/webhooks/discord?challenge=hello%20world&v=%2B&v=2";
      const request = new Request(`http://localhost:3000${path}`, {
        method,
        headers: {
          "x-forwarded-host": "other.example.com",
          "x-signature": "test",
        },
        body: method === "POST" ? payload : undefined,
      });
      await webhook(request);
      expect(bot.webhooks.discord).toHaveBeenCalledExactlyOnceWith(
        expect.any(Request),
        { waitUntil }
      );
      const forwarded: Request = bot.webhooks.discord.mock.calls[0][0];
      expect(forwarded.url).toBe(`https://bot.example.com:8443${path}`);
      expect(forwarded.method).toBe(method);
      expect(forwarded.headers.get("x-signature")).toBe("test");
      expect(await forwarded.text()).toBe(method === "POST" ? payload : "");
    });

    it("allows the shared Hono function to outlive the Discord listener", () => {
      expect(routes()).toMatchObject({ config: { maxDuration: 800 } });
    });
  }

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

// Express bridges Node and Fetch requests, so exercise the generated app over HTTP.
describe("generated Express routes", () => {
  const { bot, startGatewayListener, waitUntil } = mockBot();
  let tmpDir: string;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-chat-sdk-express-"));
    await scaffoldRoutes(tmpDir, "express");
    const src = path.join(tmpDir, "bot/src");
    // The temporary project has no node_modules. Supply the real Express package.
    vi.doMock("express", () => ({ default: express }));
    vi.doMock("@vercel/functions", () => ({ waitUntil }));
    vi.doMock(path.join(src, "lib/bot.ts"), () => ({ bot }));
    const { default: app }: { default: Express } = await import(
      path.join(src, "index.ts")
    );
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected a TCP listener");
    }
    origin = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PUBLIC_URL", "https://public.example.com");
    vi.stubEnv("VERCEL_URL", "preview.example.com");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "prod.example.com");
    vi.stubEnv("CRON_SECRET", "test");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await server?.[Symbol.asyncDispose]();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    ["production", "prod.example.com"],
    ["preview", "preview.example.com"],
  ])("uses the %s webhook origin when PUBLIC_URL is unset", async (env, host) => {
    vi.stubEnv("PUBLIC_URL", "");
    vi.stubEnv("VERCEL_ENV", env);
    bot.webhooks.discord.mockResolvedValueOnce(
      new Response(null, { status: 204 })
    );
    const route = "/api/webhooks/discord";
    const response = await fetch(origin + route);
    expect(response.status).toBe(204);
    expect(bot.webhooks.discord.mock.calls[0][0].url).toBe(
      `https://${host}${route}`
    );
  });

  it.each([
    "GET",
    "POST",
  ])("preserves the signed %s webhook request", async (method) => {
    const route = "/api/webhooks/discord?challenge=hello%20world";
    bot.webhooks.discord.mockResolvedValueOnce(
      new Response("accepted", {
        status: 202,
        headers: { "x-adapter": "discord" },
      })
    );
    const result = await fetch(origin + route, {
      method,
      headers: {
        "content-type": "application/json",
        "x-forwarded-host": "other.example.com",
        "x-signature-ed25519": "test",
      },
      body: method === "POST" ? payload : undefined,
    });
    expect(result.status).toBe(202);
    expect(result.headers.get("x-adapter")).toBe("discord");
    expect(await result.text()).toBe("accepted");
    expect(bot.webhooks.discord).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      { waitUntil }
    );
    const request: Request = bot.webhooks.discord.mock.calls[0][0];
    expect(request.method).toBe(method);
    expect(request.url).toBe(`https://public.example.com${route}`);
    expect(request.headers.get("x-signature-ed25519")).toBe("test");
    expect(Buffer.from(await request.arrayBuffer())).toEqual(
      Buffer.from(method === "POST" ? payload : "")
    );
  });

  it.each([
    "unknown",
    "constructor",
  ])("rejects unknown platform %s", async (platform) => {
    const result = await fetch(`${origin}/api/webhooks/${platform}`);
    expect(result.status).toBe(404);
    expect(await result.text()).toBe(`Unknown platform: ${platform}`);
  });

  it.each([
    ["PUT", "/api/webhooks/discord", "GET, POST"],
    ["HEAD", "/api/webhooks/discord", "GET, POST"],
    ["GET", "/api/chat", "POST"],
    ["HEAD", "/api/discord/gateway", "GET"],
  ])("rejects %s on %s", async (method, route, allow) => {
    const result = await fetch(origin + route, { method });
    expect(result.status).toBe(405);
    expect(result.headers.get("allow")).toBe(allow);
    expect(bot.webhooks.discord).not.toHaveBeenCalled();
    expect(bot.webhooks.web).not.toHaveBeenCalled();
    expect(bot.initialize).not.toHaveBeenCalled();
  });

  it("streams chat events before the Web adapter finishes", async () => {
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const chunk = new TextEncoder().encode("data: hello\n\n");
    const written = writer.write(chunk);
    bot.webhooks.web.mockResolvedValueOnce(
      new Response(stream.readable, {
        headers: { "content-type": "text/event-stream" },
      })
    );
    const result = await fetch(`${origin}/api/chat`, {
      method: "POST",
      body: payload,
      signal: AbortSignal.timeout(3000),
    });
    expect(result.headers.get("content-type")).toBe("text/event-stream");
    expect(bot.webhooks.web).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      { waitUntil }
    );
    expect(await bot.webhooks.web.mock.calls[0][0].text()).toBe(payload);
    const reader = result.body?.getReader();
    expect((await reader?.read())?.value).toEqual(chunk);
    await written;
    await writer.close();
    expect((await reader?.read())?.done).toBe(true);
  });

  it("starts the Discord gateway only for an authenticated cron request", async () => {
    const url = `${origin}/api/discord/gateway`;
    expect((await fetch(url)).status).toBe(401);
    expect(bot.initialize).not.toHaveBeenCalled();
    const result = await fetch(url, {
      headers: { authorization: "Bearer test" },
    });
    expect(result.status).toBe(202);
    expect(await result.text()).toBe("accepted");
    expect(bot.initialize).toHaveBeenCalledBefore(bot.getAdapter);
    expect(bot.getAdapter).toHaveBeenCalledExactlyOnceWith("discord");
    expect(startGatewayListener).toHaveBeenCalledExactlyOnceWith(
      { waitUntil },
      600000,
      undefined,
      "https://prod.example.com/api/webhooks/discord"
    );
  });
});
