import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { getAdapter } from "@chat-adapter/catalog";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectConfig } from "../types.js";

const CANCEL = Symbol("cancel");
const spinnerInstance = { start: vi.fn(), stop: vi.fn() };

vi.mock("@clack/prompts", () => ({
  isCancel: vi.fn((value: unknown) => value === CANCEL),
  log: { warning: vi.fn() },
  spinner: vi.fn(() => spinnerInstance),
}));

vi.mock("execa", () => ({
  execa: vi.fn().mockResolvedValue(undefined),
}));

import { log, spinner } from "@clack/prompts";
import { execa } from "execa";
import { scaffold } from "./run.js";

const makeConfig = (overrides: Partial<ProjectConfig> = {}): ProjectConfig => ({
  description: "",
  framework: "nextjs",
  name: "test-project",
  packageManager: "npm",
  platformAdapters: [],
  shouldInstall: false,
  shouldInitializeGit: true,
  stateAdapter: getAdapter("memory"),
  ...overrides,
});

let cwdSpy: ReturnType<typeof vi.spyOn>;
let tmpDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-chat-sdk-test-"));
  cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
});

afterEach(() => {
  cwdSpy.mockRestore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("scaffold", () => {
  it.each([
    "npm",
    "bun",
    "yarn",
    "pnpm",
  ] as const)("keeps the TanStack gateway compatible with GitHub Tools on %s", async (packageManager) => {
    const config = makeConfig({
      ai: "tanstack",
      githubTools: true,
      packageManager,
      platformAdapters: [getAdapter("github")],
    });
    const options = { force: true, quiet: true, yes: true };
    const dir = path.join(tmpDir, config.name);
    const manifest = () =>
      JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const workspace = path.join(dir, "pnpm-workspace.yaml");
    await scaffold(config, options);
    if (packageManager === "pnpm") {
      expect(fs.readFileSync(workspace, "utf8")).toContain(
        '"@tanstack/openai-base": "0.12.2"'
      );
    } else {
      expect(
        manifest()[packageManager === "yarn" ? "resolutions" : "overrides"]
      ).toEqual({ "@tanstack/openai-base": "0.12.2" });
    }
    await scaffold({ ...config, githubTools: false }, options);
    expect(fs.existsSync(workspace)).toBe(false);
    expect(manifest().overrides).toBeUndefined();
    expect(manifest().resolutions).toBeUndefined();
    expect(manifest().dependencies["@tanstack/ai"]).toBe("latest");
  });

  it("leaves linked workspace settings untouched when adding GitHub Tools", async () => {
    const config = makeConfig({
      ai: "tanstack",
      githubTools: true,
      packageManager: "pnpm",
      platformAdapters: [getAdapter("github")],
    });
    const dir = path.join(tmpDir, config.name);
    fs.mkdirSync(dir);
    const settings = path.join(tmpDir, "settings.yaml");
    fs.writeFileSync(settings, "allowBuilds:\n  esbuild: false\n");
    fs.symlinkSync(settings, path.join(dir, "pnpm-workspace.yaml"));
    await expect(
      scaffold(config, { force: true, quiet: true, yes: true })
    ).rejects.toThrow("regular pnpm-workspace.yaml");
    expect(fs.readFileSync(settings, "utf8")).toBe(
      "allowBuilds:\n  esbuild: false\n"
    );
  });

  it.each([
    "packages: []\n",
    "overrides: { '@tanstack/openai-base': '0.12.6' }\n",
    "invalid: [",
  ])("checks custom pnpm settings before copying files: %s", async (yaml) => {
    const config = makeConfig({
      ai: "tanstack",
      githubTools: true,
      packageManager: "pnpm",
      platformAdapters: [getAdapter("github")],
    });
    const dir = path.join(tmpDir, config.name);
    fs.mkdirSync(dir);
    const workspace = path.join(dir, "pnpm-workspace.yaml");
    fs.writeFileSync(workspace, yaml);
    await expect(
      scaffold(config, { force: true, quiet: true, yes: true })
    ).rejects.toThrow('"@tanstack/openai-base": "0.12.2"');
    expect(fs.readdirSync(dir)).toEqual(["pnpm-workspace.yaml"]);
    expect(fs.readFileSync(workspace, "utf8")).toBe(yaml);
  });

  it("keeps compatible custom pnpm settings and never adopts a matching unowned file", async () => {
    const config = makeConfig({
      ai: "tanstack",
      githubTools: true,
      packageManager: "pnpm",
      platformAdapters: [getAdapter("github")],
    });
    const options = { force: true, quiet: true, yes: true };
    const dir = path.join(tmpDir, config.name);
    const workspace = path.join(dir, "pnpm-workspace.yaml");
    const state = path.join(dir, ".chat-sdk.json");
    await scaffold(config, options);
    const original = fs.readFileSync(workspace, "utf8");
    expect(JSON.parse(fs.readFileSync(state, "utf8")).files).toContain(
      "pnpm-workspace.yaml"
    );
    fs.writeFileSync(workspace, `packages: []\n${original}`);
    await scaffold(config, options);
    expect(fs.readFileSync(workspace, "utf8")).toBe(
      `packages: []\n${original}`
    );
    expect(JSON.parse(fs.readFileSync(state, "utf8")).files).not.toContain(
      "pnpm-workspace.yaml"
    );
    fs.rmSync(state);
    fs.writeFileSync(workspace, original);
    await scaffold(
      { ...config, githubTools: false, packageManager: "npm" },
      options
    );
    expect(fs.readFileSync(workspace, "utf8")).toBe(original);
  });

  it("writes generated project files", async () => {
    await expect(
      scaffold(makeConfig(), { force: false, quiet: true, yes: true })
    ).resolves.toBe(true);
    const projectDir = path.join(tmpDir, "test-project");
    expect(fs.existsSync(path.join(projectDir, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "src/lib/bot.ts"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "next-env.d.ts"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, ".chat-sdk.json"))).toBe(true);
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(projectDir, "package.json"), "utf-8")
    );
    expect(packageJson.scripts.typecheck).toBe("tsc --noEmit");
    const tsconfig = JSON.parse(
      fs.readFileSync(path.join(projectDir, "tsconfig.json"), "utf-8")
    );
    expect(tsconfig.include).toContain(".next/dev/types/**/*.ts");
  });

  it("routes Next.js webhook requests and schedules the adapter's background work", async () => {
    const config = makeConfig({ platformAdapters: [getAdapter("slack")] });
    await scaffold(config, { force: false, quiet: true, yes: true });
    const filename = path.join(
      tmpDir,
      config.name,
      "src/app/api/webhooks/[platform]/route.ts"
    );
    const { outputText } = ts.transpileModule(
      fs.readFileSync(filename, "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }
    );
    const after = vi.fn();
    const task = Promise.resolve("processed");
    const response = new Response("challenge");
    const slack = vi.fn(
      (
        _request: Request,
        options: { waitUntil(task: Promise<unknown>): void }
      ) => {
        options.waitUntil(task);
        return Promise.resolve(response);
      }
    );
    const bot = {
      webhooks: { slack },
      getWebhook: (key: string) => (key === "slack" ? slack : undefined),
    };
    const modules = new Map<string, unknown>([
      ["next/server", { after }],
      ["@/lib/bot", { bot }],
    ]);
    type Route = (
      request: Request,
      context: { params: Promise<{ platform: string }> }
    ) => Promise<Response>;
    const routes = {} as { GET: Route; POST: Route };
    runInNewContext(
      outputText,
      { exports: routes, Response, require: (id: string) => modules.get(id) },
      { filename }
    );

    const request = new Request("https://example.com/api/webhooks/slack", {
      method: "POST",
    });
    expect(
      await routes.POST(request, {
        params: Promise.resolve({ platform: "slack" }),
      })
    ).toBe(response);
    expect(slack.mock.calls[0][0]).toBe(request);
    expect(after).toHaveBeenCalledOnce();
    expect(after.mock.calls[0][0]()).toBe(task);

    const unknown = await routes.GET(
      new Request("https://example.com/api/webhooks/constructor"),
      { params: Promise.resolve({ platform: "constructor" }) }
    );
    expect(unknown.status).toBe(404);
    expect(slack).toHaveBeenCalledOnce();
  });

  it("removes only owned Nuxt routes and resets Discord configuration on reruns", async () => {
    const options = { force: true, quiet: true, yes: true };
    const config = makeConfig({
      framework: "nuxt",
      packageManager: "pnpm",
      platformAdapters: [getAdapter("web"), getAdapter("discord")],
    });
    const dir = path.join(tmpDir, config.name);
    const read = (file: string) =>
      fs.readFileSync(path.join(dir, file), "utf8");
    const nuxtConfig = () => {
      const { outputText } = ts.transpileModule(read("nuxt.config.ts"), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      });
      const exports = {} as {
        default: {
          hooks: { "nitro:config": (config: { renderer?: string }) => void };
          nitro?: { vercel: { functions: { maxDuration: number } } };
        };
      };
      runInNewContext(outputText, {
        exports,
        defineNuxtConfig: (config: unknown) => config,
      });
      return exports.default;
    };
    const routes = [
      "server/api/chat.post.ts",
      "server/lib/auth-stub.ts",
      "server/api/discord/gateway.get.ts",
      "vercel.json",
    ];
    await scaffold(config, options);
    for (const route of routes) {
      expect(fs.existsSync(path.join(dir, route))).toBe(true);
    }
    expect(JSON.parse(read("vercel.json")).crons).toEqual([
      { path: "/api/discord/gateway", schedule: "*/9 * * * *" },
    ]);
    const generated = nuxtConfig();
    expect(generated.nitro?.vercel.functions.maxDuration).toBe(800);
    const nitro = { renderer: "nuxt-renderer" };
    generated.hooks["nitro:config"](nitro);
    expect(nitro.renderer).toBeUndefined();
    expect(read("pnpm-workspace.yaml")).toContain("esbuild: false");
    fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    fs.writeFileSync(path.join(dir, "server/api/custom.ts"), "custom");
    await scaffold(
      { ...config, platformAdapters: [getAdapter("web")] },
      options
    );
    expect(read("server/api/chat.post.ts")).toContain("bot.webhooks.web");
    expect(read("server/lib/auth-stub.ts")).toContain("getUser");
    expect(
      fs.existsSync(path.join(dir, "server/api/discord/gateway.get.ts"))
    ).toBe(false);
    expect(fs.existsSync(path.join(dir, "vercel.json"))).toBe(false);
    await scaffold(
      { ...config, platformAdapters: [getAdapter("slack")] },
      options
    );
    for (const route of routes) {
      expect(fs.existsSync(path.join(dir, route))).toBe(false);
    }
    expect(nuxtConfig().nitro?.vercel.functions.maxDuration).toBeUndefined();
    expect(read("server/api/custom.ts")).toBe("custom");
    expect(read("pnpm-workspace.yaml")).toBe("packages: []\n");
    expect(JSON.parse(read(".chat-sdk.json")).files).toEqual([]);
  });

  it("builds Astro for Node or Vercel and removes optional routes on reruns", async () => {
    const config = makeConfig({
      framework: "astro",
      platformAdapters: [getAdapter("web"), getAdapter("discord")],
    });
    const options = { force: true, quiet: true, yes: true };
    const dir = path.join(tmpDir, config.name);
    const read = (file: string) =>
      fs.readFileSync(path.join(dir, file), "utf8");
    const loadEnvFile = vi.fn();
    const astroConfig = (env: NodeJS.ProcessEnv, hasEnvFile = false) => {
      const { outputText } = ts.transpileModule(read("astro.config.ts"), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      });
      const modules = new Map<string, unknown>([
        ["node:fs", { existsSync: () => hasEnvFile }],
        ["astro/config", { defineConfig: (value: unknown) => value }],
        ["@astrojs/node", (options: unknown) => ({ node: options })],
        ["@astrojs/vercel", (options: unknown) => ({ vercel: options })],
      ]);
      const exports = {} as { default: { adapter: unknown } };
      // The CommonJS test context has no import.meta.
      runInNewContext(outputText.replace("import.meta.url", "configUrl"), {
        URL,
        configUrl: "file:///project/astro.config.ts",
        exports,
        process: { env, loadEnvFile },
        require: (id: string) => modules.get(id),
      });
      return exports.default;
    };
    await scaffold(config, options);
    expect(astroConfig({})).toMatchObject({
      output: "server",
      server: { port: 3000 },
      adapter: { node: { mode: "standalone" } },
    });
    expect(astroConfig({ VERCEL: "1" }, true).adapter).toEqual({
      vercel: { maxDuration: 800 },
    });
    expect(JSON.parse(read("vercel.json")).crons).toEqual([
      { path: "/api/discord/gateway", schedule: "*/9 * * * *" },
    ]);
    const custom = "src/pages/api/custom.ts";
    fs.writeFileSync(path.join(dir, custom), "custom");
    await scaffold(
      { ...config, platformAdapters: [getAdapter("slack")] },
      options
    );
    for (const file of [
      "src/pages/api/chat.ts",
      "src/lib/auth-stub.ts",
      "src/pages/api/discord/gateway.ts",
      "vercel.json",
    ]) {
      expect(fs.existsSync(path.join(dir, file))).toBe(false);
    }
    expect(read(custom)).toBe("custom");
    expect(astroConfig({ VERCEL: "1" }).adapter).toEqual({ vercel: undefined });
    expect(loadEnvFile).not.toHaveBeenCalled();
    astroConfig({}, true);
    expect(loadEnvFile).toHaveBeenCalledExactlyOnceWith(
      new URL("file:///project/.env.local")
    );
  });

  it("removes the TanStack Start gateway, cron, and duration together on rerun", async () => {
    const options = { force: true, quiet: true, yes: true };
    const config = makeConfig({
      framework: "tanstack-start",
      platformAdapters: [getAdapter("discord"), getAdapter("web")],
    });
    const dir = path.join(tmpDir, config.name);
    const vitePlugins = () => {
      const { outputText } = ts.transpileModule(
        fs.readFileSync(path.join(dir, "vite.config.ts"), "utf8"),
        {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
          },
        }
      );
      const modules = new Map<string, unknown>([
        ["vite", { defineConfig: (value: unknown) => value }],
        ["@tanstack/react-start/plugin/vite", { tanstackStart: () => "start" }],
        ["nitro/vite", { nitro: (options: unknown) => ({ options }) }],
        ["@vitejs/plugin-react", () => "react"],
      ]);
      const exports = {} as { default: { plugins: unknown[] } };
      runInNewContext(outputText, {
        exports,
        require: (id: string) => modules.get(id),
      });
      return exports.default.plugins;
    };
    await scaffold(config, options);
    expect(vitePlugins()).toEqual([
      "start",
      {
        options: {
          vercel: {
            functionRules: { "/api/discord/gateway": { maxDuration: 800 } },
          },
        },
      },
      "react",
    ]);
    const gateway = path.join(dir, "src/routes/api/discord/gateway.ts");
    const cron = path.join(dir, "vercel.json");
    expect(fs.existsSync(gateway)).toBe(true);
    expect(JSON.parse(fs.readFileSync(cron, "utf8")).crons).toEqual([
      { path: "/api/discord/gateway", schedule: "*/9 * * * *" },
    ]);
    await scaffold(
      { ...config, platformAdapters: [getAdapter("web")] },
      options
    );
    expect(fs.existsSync(gateway)).toBe(false);
    expect(fs.existsSync(cron)).toBe(false);
    expect(fs.existsSync(path.join(dir, "src/routes/api/chat.ts"))).toBe(true);
    expect(vitePlugins()).toEqual(["start", { options: undefined }, "react"]);
  });

  it.each([
    "express",
    "hono",
  ] as const)("removes optional %s routes and Discord configuration on reruns", async (framework) => {
    const config = makeConfig({
      framework,
      packageManager: "pnpm",
      platformAdapters: [getAdapter("web"), getAdapter("discord")],
    });
    const options = { force: true, quiet: true, yes: true };
    const dir = path.join(tmpDir, config.name);
    const read = (file: string) =>
      fs.readFileSync(path.join(dir, file), "utf8");
    await scaffold(config, options);
    expect(JSON.parse(read("package.json")).scripts).toMatchObject({
      dev: expect.stringContaining("src/server.ts"),
      build: expect.stringContaining("tsc"),
      start: expect.stringContaining("dist/server.js"),
    });
    expect(read(".gitignore")).toContain(".env");
    expect(read(".env.example")).toContain("PUBLIC_URL=");
    if (framework === "hono") {
      expect(
        JSON.parse(read("package.json")).dependencies["@hono/node-server"]
      ).toBeDefined();
    }
    expect(read("src/lib/bot.ts")).toContain('from "./auth-stub.ts"');
    const vercel = JSON.parse(read("vercel.json"));
    expect(vercel.crons).toEqual([
      { path: "/api/discord/gateway", schedule: "*/9 * * * *" },
    ]);
    if (framework === "express") {
      expect(vercel.functions).toMatchObject({
        "index.js": { maxDuration: 800 },
        "src/index.ts": { maxDuration: 800 },
      });
    }
    const custom = "src/routes/custom.ts";
    fs.writeFileSync(path.join(dir, custom), "custom");
    await scaffold(
      { ...config, platformAdapters: [getAdapter("slack")] },
      options
    );
    for (const file of [
      "src/routes/chat.ts",
      "src/lib/auth-stub.ts",
      "src/routes/discord.ts",
      "vercel.json",
    ]) {
      expect(fs.existsSync(path.join(dir, file))).toBe(false);
    }
    expect(read(custom)).toBe("custom");
    expect(read("src/index.ts")).not.toContain("maxDuration");
    expect(read("src/index.ts")).not.toContain("/api/chat");
    expect(read("src/index.ts")).not.toContain("/api/discord/gateway");
  });

  it("preserves a custom webhooks route in a legacy TanStack Start project", async () => {
    const config = makeConfig({ framework: "tanstack-start" });
    const options = { force: true, quiet: true, yes: true };
    await scaffold(config, options);
    const dir = path.join(tmpDir, config.name);
    fs.writeFileSync(
      path.join(dir, ".chat-sdk.json"),
      '{"version":1,"files":[]}'
    );
    const route = path.join(dir, "src/routes/webhooks.ts");
    fs.writeFileSync(route, "export const custom = true;");
    await scaffold(config, options);
    expect(fs.readFileSync(route, "utf8")).toBe("export const custom = true;");
  });

  it("rejects a switch from a legacy project without a recorded framework", async () => {
    const dir = path.join(tmpDir, "test-project");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "vite.config.ts"), "custom config");
    await expect(
      scaffold(makeConfig({ framework: "express" }), {
        force: true,
        quiet: true,
        yes: true,
      })
    ).rejects.toThrow("Found vite.config.ts");
    expect(fs.existsSync(path.join(dir, "src"))).toBe(false);
  });

  it("keeps a custom src/index.ts when regenerating an Astro project", async () => {
    const config = makeConfig({ framework: "astro" });
    const options = { force: true, quiet: true, yes: true };
    await scaffold(config, options);
    const file = path.join(tmpDir, config.name, "src/index.ts");
    fs.writeFileSync(file, "export const custom = true;");
    await scaffold(config, options);
    expect(fs.readFileSync(file, "utf8")).toBe("export const custom = true;");
  });

  it.each([
    "nextjs",
    "nuxt",
    "tanstack-start",
    "astro",
    "express",
    "hono",
  ] as const)("refuses to overwrite a %s project with a different framework", async (framework) => {
    const options = { force: true, quiet: true, yes: true };
    const config = makeConfig({ framework });
    await scaffold(config, options);
    const manifest = path.join(tmpDir, config.name, "package.json");
    const original = fs.readFileSync(manifest, "utf8");
    await expect(
      scaffold(
        {
          ...config,
          framework: framework === "hono" ? "express" : "hono",
        },
        options
      )
    ).rejects.toThrow("Choose a new directory");
    expect(fs.readFileSync(manifest, "utf8")).toBe(original);
  });

  it("renames the template gitignore to .gitignore", async () => {
    await scaffold(makeConfig(), { force: false, quiet: true, yes: true });
    const projectDir = path.join(tmpDir, "test-project");
    expect(fs.existsSync(path.join(projectDir, ".gitignore"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "gitignore"))).toBe(false);
    expect(
      fs.readFileSync(path.join(projectDir, ".gitignore"), "utf-8")
    ).toContain("node_modules");
  });

  it("initializes git by default", async () => {
    await scaffold(makeConfig(), { force: false, quiet: false, yes: true });

    expect(execa).toHaveBeenCalledWith(
      "git",
      ["init"],
      expect.objectContaining({ stdio: "pipe" })
    );
    expect(spinnerInstance.stop).toHaveBeenCalledWith(
      "Git repository initialized."
    );
  });

  it("skips git initialization when disabled", async () => {
    await scaffold(makeConfig({ shouldInitializeGit: false }), {
      force: false,
      quiet: true,
      yes: true,
    });

    expect(execa).not.toHaveBeenCalled();
  });

  it("warns when git initialization fails", async () => {
    vi.mocked(execa).mockRejectedValueOnce(new Error("git failed"));

    await expect(
      scaffold(makeConfig(), { force: false, quiet: false, yes: true })
    ).resolves.toBe(true);
    expect(spinnerInstance.stop).toHaveBeenCalledWith(
      "Failed to initialize git repository."
    );
    expect(log.warning).toHaveBeenCalledWith(
      'Run "git init" manually in the project directory.'
    );
  });

  it("rejects non-empty directories unless forced", async () => {
    const projectDir = path.join(tmpDir, "test-project");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "existing.txt"), "old");

    await expect(
      scaffold(makeConfig(), { force: false, quiet: true, yes: true })
    ).rejects.toThrow("Re-run with --force");
  });

  it("overwrites generated files when forced", async () => {
    const projectDir = path.join(tmpDir, "test-project");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "README.md"), "old readme");
    fs.writeFileSync(path.join(projectDir, "existing.txt"), "old");

    await expect(
      scaffold(makeConfig(), { force: true, quiet: true, yes: true })
    ).resolves.toBe(true);

    expect(
      fs.readFileSync(path.join(projectDir, "README.md"), "utf-8")
    ).not.toBe("old readme");
    expect(
      fs.readFileSync(path.join(projectDir, "existing.txt"), "utf-8")
    ).toBe("old");
  });

  it("preserves unowned conditional files when forced", async () => {
    const projectDir = path.join(tmpDir, "test-project");
    const route = path.join(projectDir, "src/app/api/chat/route.ts");
    const gateway = path.join(
      projectDir,
      "src/app/api/discord/gateway/route.ts"
    );
    fs.mkdirSync(path.dirname(route), { recursive: true });
    fs.mkdirSync(path.dirname(gateway), { recursive: true });
    fs.writeFileSync(route, "custom route");
    fs.writeFileSync(gateway, "custom gateway");
    fs.writeFileSync(path.join(projectDir, "vercel.json"), '{"custom":true}\n');

    await scaffold(makeConfig(), {
      force: true,
      quiet: true,
      yes: true,
    });

    expect(fs.readFileSync(route, "utf-8")).toBe("custom route");
    expect(fs.readFileSync(gateway, "utf-8")).toBe("custom gateway");
    expect(fs.readFileSync(path.join(projectDir, "vercel.json"), "utf-8")).toBe(
      '{"custom":true}\n'
    );
  });

  it("ignores missing files recorded by generated state", async () => {
    const projectDir = path.join(tmpDir, "test-project");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, ".chat-sdk.json"),
      '{"files":["vercel.json"],"version":1}\n'
    );

    await expect(
      scaffold(makeConfig(), { force: true, quiet: true, yes: true })
    ).resolves.toBe(true);
  });

  it("writes conditional web route files", async () => {
    await scaffold(
      makeConfig({
        platformAdapters: [getAdapter("web")],
      }),
      { force: false, quiet: true, yes: true }
    );
    const projectDir = path.join(tmpDir, "test-project");
    expect(
      fs.existsSync(path.join(projectDir, "src/app/api/chat/route.ts"))
    ).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "src/lib/auth-stub.ts"))).toBe(
      true
    );
  });

  it("writes the Discord Gateway route and vercel.json crons", async () => {
    await scaffold(
      makeConfig({
        platformAdapters: [getAdapter("discord")],
      }),
      { force: false, quiet: true, yes: true }
    );
    const projectDir = path.join(tmpDir, "test-project");
    expect(
      fs.existsSync(
        path.join(projectDir, "src/app/api/discord/gateway/route.ts")
      )
    ).toBe(true);
    const vercelJson = JSON.parse(
      fs.readFileSync(path.join(projectDir, "vercel.json"), "utf-8")
    );
    expect(vercelJson.crons).toEqual([
      { path: "/api/discord/gateway", schedule: "*/9 * * * *" },
    ]);
  });

  it("removes stale conditional files on a --force re-run", async () => {
    const webConfig = makeConfig({
      platformAdapters: [getAdapter("web")],
    });
    await scaffold(webConfig, { force: false, quiet: true, yes: true });
    const projectDir = path.join(tmpDir, "test-project");
    expect(
      fs.existsSync(path.join(projectDir, "src/app/api/chat/route.ts"))
    ).toBe(true);

    await scaffold(makeConfig({ platformAdapters: [] }), {
      force: true,
      quiet: true,
      yes: true,
    });
    expect(
      fs.existsSync(path.join(projectDir, "src/app/api/chat/route.ts"))
    ).toBe(false);
    expect(fs.existsSync(path.join(projectDir, "src/lib/auth-stub.ts"))).toBe(
      false
    );
    expect(fs.existsSync(path.join(projectDir, "src/app/api/chat"))).toBe(
      false
    );
    expect(
      JSON.parse(
        fs.readFileSync(path.join(projectDir, ".chat-sdk.json"), "utf-8")
      ).files
    ).toEqual([]);
  });

  it("removes a stale vercel.json and Discord gateway on a --force re-run", async () => {
    const discordConfig = makeConfig({
      platformAdapters: [getAdapter("discord")],
    });
    await scaffold(discordConfig, { force: false, quiet: true, yes: true });
    const projectDir = path.join(tmpDir, "test-project");
    expect(fs.existsSync(path.join(projectDir, "vercel.json"))).toBe(true);
    expect(
      fs.existsSync(
        path.join(projectDir, "src/app/api/discord/gateway/route.ts")
      )
    ).toBe(true);

    await scaffold(makeConfig({ platformAdapters: [] }), {
      force: true,
      quiet: true,
      yes: true,
    });
    expect(fs.existsSync(path.join(projectDir, "vercel.json"))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, "src/app/api/discord"))).toBe(
      false
    );
  });

  it("installs dependencies and handles install failures", async () => {
    await scaffold(makeConfig({ shouldInstall: true }), {
      force: false,
      quiet: false,
      yes: true,
    });
    expect(execa).toHaveBeenCalledWith(
      "npm",
      ["install"],
      expect.objectContaining({ stdio: "pipe" })
    );

    vi.mocked(execa)
      .mockResolvedValueOnce(undefined as never)
      .mockRejectedValueOnce(new Error("install failed"));
    await scaffold(makeConfig({ name: "install-fails", shouldInstall: true }), {
      force: false,
      quiet: false,
      yes: true,
    });
    expect(log.warning).toHaveBeenCalledWith(
      'Run "npm install" manually in the project directory.'
    );
  });

  it("exits non-zero when install fails in non-interactive mode", async () => {
    vi.mocked(execa).mockRejectedValueOnce(new Error("install failed"));
    await scaffold(
      makeConfig({
        name: "ni-install-fails",
        shouldInstall: true,
        shouldInitializeGit: false,
      }),
      { force: false, quiet: true, yes: true }
    );
    expect(process.exitCode).toBe(1);
  });

  it("stays successful when install fails in interactive mode", async () => {
    vi.mocked(execa).mockRejectedValueOnce(new Error("install failed"));
    await scaffold(
      makeConfig({
        name: "i-install-fails",
        shouldInstall: true,
        shouldInitializeGit: false,
      }),
      { force: false, quiet: false, yes: false }
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("installs dependencies in quiet mode", async () => {
    await scaffold(makeConfig({ shouldInstall: true }), {
      force: false,
      quiet: true,
      yes: true,
    });
    expect(execa).toHaveBeenCalledWith(
      "npm",
      ["install"],
      expect.objectContaining({ stdio: "pipe" })
    );
  });

  it("stops the creation spinner when file generation fails", async () => {
    cwdSpy.mockReturnValue("/dev/null");
    await expect(
      scaffold(makeConfig(), { force: false, quiet: false, yes: true })
    ).rejects.toThrow();
    expect(spinner).toHaveBeenCalled();
    expect(spinnerInstance.stop).toHaveBeenCalledWith(
      "Failed to create project files."
    );
  });
});
