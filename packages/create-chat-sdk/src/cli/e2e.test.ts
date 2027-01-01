import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { runInNewContext } from "node:vm";
import {
  ADAPTER_NAMES,
  type CatalogAdapter,
  getAdapter,
  listEnvVars,
  listPlatformAdapters,
} from "@chat-adapter/catalog";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isCliCompatibleAdapter } from "../catalog/compatibility.js";
import { createProgram } from "./program.js";

let cwdSpy: ReturnType<typeof vi.spyOn>;
let tmpDir: string;

const projectName = (slug: string): string => `bot-${slug}`;

const readProjectFile = (name: string, filePath: string): string =>
  fs.readFileSync(path.join(tmpDir, name, filePath), "utf-8");

const runCli = async (
  name: string,
  adapters: readonly string[],
  options: readonly string[] = []
) => {
  process.exitCode = undefined;
  const program = createProgram();
  await program.parseAsync([
    "node",
    "create-chat-sdk",
    name,
    "--adapter",
    ...adapters,
    ...options,
    "-yq",
    "--skip-install",
    "--no-git",
  ]);
};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-chat-sdk-e2e-"));
  cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
});

afterEach(() => {
  vi.useRealTimers();
  cwdSpy.mockRestore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Execute the generated module to check what reaches Chat, not whether a
// factory name happens to appear in an import or comment.
function loadBot(
  source: string,
  platform: CatalogAdapter,
  state: CatalogAdapter,
  overrides: Record<string, unknown> = {},
  env: Record<string, string> = {}
) {
  const shutdown = vi.fn().mockResolvedValue(undefined);
  const hooks = new Map<string, () => Promise<void>>();
  class Chat {
    readonly config: { adapters: Record<string, unknown> };
    getAdapter(name: string) {
      return this.config.adapters[name];
    }
    readonly history = { thread: { list: vi.fn() } };
    shutdown = shutdown;
    onNewMention = vi.fn();
    onSubscribedMessage = vi.fn();
    onDirectMessage = vi.fn();

    constructor(config: Chat["config"]) {
      this.config = config;
    }
  }
  const modules = new Map<string, unknown>([
    ["nitro/app", { useNitroHooks: () => ({ hook: hooks.set.bind(hooks) }) }],
    [
      "chat",
      { Chat, fromFullStream: (stream: AsyncIterable<string>) => stream },
    ],
    ["./auth-stub", { getUser: vi.fn() }],
    ["./auth-stub.ts", { getUser: vi.fn() }],
  ]);
  for (const adapter of [platform, state]) {
    modules.set(adapter.importPath ?? adapter.packageName, {
      [adapter.factoryExport]: () => adapter.slug,
    });
  }
  for (const [name, value] of Object.entries(overrides)) {
    modules.set(name, value);
  }
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {} as { bot: Chat };
  runInNewContext(outputText, {
    AbortController,
    Date,
    exports,
    process: { env },
    require: (id: string) => modules.get(id),
  });
  return { bot: exports.bot, config: exports.bot.config, hooks, shutdown };
}

describe.each([
  ["nextjs", "src/lib/bot.ts", "next"],
  ["nuxt", "server/lib/bot.ts", "nuxt"],
  ["tanstack-start", "src/lib/bot.ts", "@tanstack/react-start"],
  ["astro", "src/lib/bot.ts", "astro"],
  ["express", "src/lib/bot.ts", "express"],
  ["hono", "src/lib/bot.ts", "hono"],
])("%s CLI adapter matrix", (framework, botPath, dependency) => {
  for (const slug of ADAPTER_NAMES) {
    const adapter = getAdapter(slug);
    if (!adapter) {
      throw new Error(`Missing catalog adapter: ${slug}`);
    }

    if (!isCliCompatibleAdapter(slug)) {
      continue;
    }

    it(`scaffolds ${slug}`, async () => {
      const name = projectName(slug);
      const platform = adapter.type === "state" ? getAdapter("slack") : adapter;
      const state = adapter.type === "state" ? adapter : getAdapter("memory");

      await runCli(
        name,
        [platform.slug, state.slug],
        ["--framework", framework]
      );
      expect(process.exitCode).toBeUndefined();

      const botTs = readProjectFile(name, botPath);
      const envExample = readProjectFile(name, ".env.example");
      const packageJson = JSON.parse(readProjectFile(name, "package.json")) as {
        dependencies?: Record<string, string>;
      };

      expect(
        [
          "next",
          "nuxt",
          "@tanstack/react-start",
          "astro",
          "express",
          "hono",
        ].filter((pkg) => packageJson.dependencies?.[pkg])
      ).toEqual([dependency]);
      const { config, hooks, shutdown } = loadBot(botTs, platform, state);
      expect(config).toMatchObject({
        adapters: { [platform.slug]: platform.slug },
        state: state.slug,
      });
      if (framework === "tanstack-start") {
        expect(shutdown).not.toHaveBeenCalled();
        await hooks.get("close")?.();
        expect(shutdown).toHaveBeenCalledOnce();
      }
      expect(packageJson.dependencies?.[adapter.packageName]).toBe("latest");

      for (const envVar of listEnvVars(slug)) {
        expect(envExample).toContain(`${envVar.key}=`);
      }
    });
  }
});

it("scaffolds concurrent Samva deliveries before the webhook secret exists", async () => {
  await runCli("mailbox", ["samva", "memory"]);
  const { config } = loadBot(
    readProjectFile("mailbox", "src/lib/bot.ts"),
    getAdapter("samva"),
    getAdapter("memory"),
    {
      "@samva/chat-adapter": {
        createSamvaAdapter: (options: unknown) => options,
      },
    }
  );
  expect(config).toMatchObject({
    adapters: { samva: { webhookSecret: expect.any(Function) } },
    concurrency: "concurrent",
  });
});

describe("CLI Vercel Connect mode", () => {
  it.each([
    ["nuxt", "server/lib/bot.ts", ".env"],
    ["tanstack-start", "src/lib/bot.ts", ".env.local"],
    ["astro", "src/lib/bot.ts", ".env.local"],
    ["express", "src/lib/bot.ts", ".env"],
    ["hono", "src/lib/bot.ts", ".env"],
  ])("configures Connect and the correct env file for %s", async (framework, botPath, envFile) => {
    await runCli(
      "connected",
      ["slack", "memory"],
      ["--framework", framework, "--connect"]
    );
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readProjectFile("connected", "package.json"));
    expect(manifest.dependencies["@vercel/connect"]).toBe("latest");
    const bot = readProjectFile("connected", botPath);
    expect(bot).toContain(
      '...connectSlackAdapter(requireEnv("SLACK_CONNECTOR"))'
    );
    const env = readProjectFile("connected", ".env.example");
    expect(env).toContain("SLACK_CONNECTOR=");
    expect(env).not.toContain("SLACK_BOT_TOKEN=");
    const instructions = readProjectFile("connected", "README.md");
    expect(instructions).toContain(`vercel env pull ${envFile}\n`);
    expect(instructions).not.toContain("cp .env.example");
  });

  for (const adapter of listPlatformAdapters()) {
    const connect = adapter.vercelConnect;
    if (!(connect && isCliCompatibleAdapter(adapter.slug))) {
      continue;
    }

    it(`scaffolds ${adapter.slug} with its catalog Connect helper`, async () => {
      const name = projectName(adapter.slug);
      await runCli(name, [adapter.slug, "memory"], ["--connect"]);
      expect(process.exitCode).toBeUndefined();

      const bot = readProjectFile(name, "src/lib/bot.ts");
      expect(bot).toContain(
        `import { ${connect.helper} } from "@vercel/connect/chat";`
      );
      expect(bot).toContain(
        `${adapter.factoryExport}({\n      ...${connect.helper}(requireEnv("${connect.connectorEnvVar}")),`
      );
      const { dependencies } = JSON.parse(
        readProjectFile(name, "package.json")
      );
      expect(dependencies["@vercel/connect"]).toBe("latest");
      expect(dependencies[adapter.packageName]).toBe("latest");

      const env = readProjectFile(name, ".env.example");
      expect(env).toContain(`${connect.connectorEnvVar}=`);
      expect(env).toContain(
        `${connect.connectorService ?? adapter.slug}/your-connector`
      );
      for (const variable of connect.extraEnv ?? []) {
        expect(env).toContain(`${variable.key}=`);
      }
      for (const variable of listEnvVars(adapter.slug)) {
        if (!connect.extraEnv?.some((extra) => extra.key === variable.key)) {
          expect(env).not.toContain(`\n${variable.key}=`);
        }
      }

      const readme = readProjectFile(name, "README.md");
      expect(readme).toContain(`/api/webhooks/${adapter.slug}`);
      if (connect.inbound === "native") {
        expect(readme).toContain(
          `Configure native webhook subscriptions for ${adapter.name}`
        );
        expect(readme).not.toContain("Enable Connect trigger forwarding");
      } else {
        expect(readme).toContain(
          `Enable Connect trigger forwarding for ${adapter.name}`
        );
      }
    });
  }

  it("keeps the sender and native Google Chat setup alongside Resend Connect", async () => {
    await runCli("mixed-bot", ["resend", "gchat", "memory"], ["--connect"]);
    const bot = readProjectFile("mixed-bot", "src/lib/bot.ts");
    expect(bot).toContain(
      '...connectResendAdapter(requireEnv("RESEND_CONNECTOR")),'
    );
    expect(bot).toContain('fromAddress: "bot@example.com",');
    expect(bot).toContain("Replace with a verified sender address.");
    expect(bot).toContain("gchat: createGoogleChatAdapter(),");
    const env = readProjectFile("mixed-bot", ".env.example");
    expect(env).toContain("RESEND_CONNECTOR=");
    expect(env).not.toContain("RESEND_API_KEY=");
    expect(env).not.toContain("RESEND_WEBHOOK_SECRET=");
    expect(env).toContain("GOOGLE_CHAT_CREDENTIALS=");
    const readme = readProjectFile("mixed-bot", "README.md");
    expect(readme).toContain("Enable Connect trigger forwarding for Resend");
    expect(readme).toContain("For Google Chat, configure native webhook URLs");
  });
});

describe("CLI agent mode", () => {
  it("runs non-interactively when an agent environment is detected", async () => {
    vi.stubEnv("AI_AGENT", "cursor");
    process.exitCode = undefined;
    try {
      const program = createProgram();
      await program.parseAsync([
        "node",
        "create-chat-sdk",
        "--adapter",
        "slack",
        "memory",
        "--skip-install",
        "--no-git",
        "--quiet",
      ]);
    } finally {
      vi.unstubAllEnvs();
    }

    expect(process.exitCode).toBeUndefined();
    expect(fs.existsSync(path.join(tmpDir, "my-bot/package.json"))).toBe(true);
    expect(readProjectFile("my-bot", "src/lib/bot.ts")).toContain(
      "createSlackAdapter"
    );
  });
});

// Pass messages through the generated handlers and consume their output. Only
// the platform and model boundaries are simulated, not the generated logic.
function loadAgent(
  source: string,
  overrides: Record<string, unknown> = {},
  env: Record<string, string> = {}
) {
  const exposedTools = vi.fn();
  interface Clock {
    execute: () => Promise<string> | string;
  }
  const generate = vi.fn(async function* (
    _protocol: string,
    _messages: string[],
    _signal: AbortSignal,
    clock: Clock
  ): AsyncGenerator<string | { type: string; message: string }> {
    yield await clock.execute();
  });
  const createWebAdapter = vi.fn((config: { protocol?: string }) => config);
  const convert = (messages: { text: string }[]) =>
    messages.map(({ text }) => text).filter(Boolean);
  const modules = {
    "@chat-adapter/web": { createWebAdapter },
    "@chat-adapter/twilio": { createTwilioAdapter: vi.fn() },
    "chat/ai": { toAiMessages: convert },
    "chat/ai/tanstack": { toTanStackMessages: convert },
    zod: { z: { object: vi.fn() } },
    ai: {
      stepCountIs: vi.fn(),
      tool: (definition: Clock) => definition,
      ToolLoopAgent: class {
        readonly clock: Clock;
        constructor({ tools }: { tools: { getCurrentTime: Clock } }) {
          exposedTools(Object.keys(tools));
          this.clock = tools.getCurrentTime;
        }
        stream({
          prompt,
          abortSignal,
        }: {
          prompt: string[];
          abortSignal: AbortSignal;
        }) {
          return {
            fullStream: generate("ai-sdk", prompt, abortSignal, this.clock),
          };
        }
      },
    },
    "@tanstack/ai-vercel-gateway": { vercelGatewayText: vi.fn() },
    "@tanstack/ai": {
      maxIterations: vi.fn(),
      toolDefinition: ({ name }: { name: string }) => ({
        server: (execute: Clock["execute"]) => ({ name, execute }),
      }),
      chat: ({
        messages,
        abortController,
        tools,
      }: {
        messages: string[];
        abortController: AbortController;
        tools: (Clock & { name: string })[];
      }) => {
        exposedTools(tools.map((item) => item.name));
        const clock = tools.find((item) => item.name === "getCurrentTime");
        if (!clock) {
          throw new Error("Missing getCurrentTime tool");
        }
        return generate("ag-ui", messages, abortController.signal, clock);
      },
    },
    ...overrides,
  };
  const { bot } = loadBot(
    source,
    getAdapter("web"),
    getAdapter("memory"),
    modules,
    env
  );
  return {
    bot,
    list: bot.history.thread.list,
    generate,
    createWebAdapter,
    exposedTools,
  };
}

describe("GitHub Tools", () => {
  it.each([
    "ai-sdk",
    "tanstack",
  ])("limits %s tools to the current GitHub repository", async (ai) => {
    const adapters = ["github", "web", "memory"];
    await runCli("bot", adapters, ["--ai", ai, "--github-tools"]);
    const manifest = () =>
      JSON.parse(readProjectFile("bot", "package.json")).dependencies;
    expect(manifest()).toMatchObject({
      "@github-tools/sdk": "~1.25.0",
      ai: "^7.0.0",
    });
    if (ai === "tanstack") {
      expect(manifest()).toMatchObject({
        "@tanstack/ai": "~0.64.0",
        "@tanstack/ai-vercel-gateway": "0.3.2",
      });
    }
    expect(readProjectFile("bot", "README.md")).toContain(
      "Which files changed?"
    );
    const auth = vi.fn().mockResolvedValue({ token: "test" });
    const defaults = { baseUrl: "https://api.github.com/" };
    const github = {
      name: "github",
      octokit: { auth, request: { endpoint: { DEFAULTS: defaults } } },
      decodeThreadId: vi.fn().mockReturnValue({
        owner: "org",
        repo: "demo",
        type: "pr",
        prNumber: 23,
      }),
    };
    const names = [
      "getIssue",
      "getPullRequest",
      "listPullRequestFiles",
      "listPullRequests",
    ];
    const tools = [...names, "searchCode", "listGists", "createIssue"].map(
      (name) => ({ name })
    );
    const createGithubTools = vi
      .fn()
      .mockReturnValue(
        ai === "tanstack"
          ? tools
          : Object.fromEntries(tools.map((tool) => [tool.name, tool]))
      );
    const { bot, exposedTools } = loadAgent(
      readProjectFile("bot", "src/lib/bot.ts"),
      {
        "@chat-adapter/github": { createGitHubAdapter: () => github },
        [ai === "tanstack"
          ? "@github-tools/sdk/tanstack"
          : "@github-tools/sdk"]: { createGithubTools },
      }
    );
    const send = (adapter: { name: string }) =>
      bot.onSubscribedMessage.mock.calls[0][0](
        {
          adapter,
          id: "github:org/demo:23:rc:99",
          signal: new AbortController().signal,
          post: vi.fn(),
        },
        { id: "1", text: "Summarize this PR" }
      );
    await send(github);
    expect(exposedTools.mock.calls[0][0].sort()).toEqual(
      [...names, "getCurrentTime"].sort()
    );
    expect(github.decodeThreadId).toHaveBeenCalledWith(
      "github:org/demo:23:rc:99"
    );
    const { context, token } = createGithubTools.mock.calls[0][0];
    expect(context).toEqual({ owner: "org", repo: "demo", pullNumber: 23 });
    await expect(token({ owner: "org", repo: "other" })).rejects.toThrow(
      "current GitHub repository"
    );
    await expect(token(undefined)).rejects.toThrow("current GitHub repository");
    expect(auth).not.toHaveBeenCalled();
    await expect(token(context)).resolves.toBe("test");
    expect(auth).toHaveBeenCalledWith({ type: "installation" });
    await expect(token({ owner: "ORG", repo: "Demo" })).resolves.toBe("test");
    auth.mockResolvedValueOnce({ token: "" });
    await expect(token(context)).rejects.toThrow("Missing GitHub credentials");
    await send({ name: "web" });
    defaults.baseUrl = "https://github.example.com/api/v3";
    await send(github);
    expect(exposedTools.mock.calls.slice(1)).toEqual([
      [["getCurrentTime"]],
      [["getCurrentTime"]],
    ]);
    expect(createGithubTools).toHaveBeenCalledOnce();
    await runCli("bot", adapters, ["--ai", ai, "--force"]);
    expect(manifest()["@github-tools/sdk"]).toBeUndefined();
    expect(manifest().ai).toBe(ai === "tanstack" ? undefined : "latest");
    expect(readProjectFile("bot", "src/lib/bot.ts")).not.toContain(
      "@github-tools/sdk"
    );
  });

  it.each([
    "ai-sdk",
    "tanstack",
  ])("reuses the Connect token resolver on each %s issue read", async (ai) => {
    await runCli(
      "bot",
      ["github"],
      ["--ai", ai, "--github-tools", "--connect"]
    );
    const installationToken = vi
      .fn()
      .mockResolvedValueOnce("first")
      .mockResolvedValueOnce("second");
    const createGithubTools = vi
      .fn()
      .mockReturnValue(ai === "tanstack" ? [] : {});
    const createGitHubAdapter = vi.fn().mockReturnValue({
      octokit: {
        request: {
          endpoint: { DEFAULTS: { baseUrl: "https://api.github.com" } },
        },
      },
      decodeThreadId: () => ({
        owner: "org",
        repo: "demo",
        type: "issue",
        prNumber: 1,
      }),
    });
    const { bot } = loadAgent(
      readProjectFile("bot", "src/lib/bot.ts"),
      {
        "@vercel/connect/chat": {
          connectGitHubAdapter: () => ({ installationToken }),
        },
        "@chat-adapter/github": { createGitHubAdapter },
        [ai === "tanstack"
          ? "@github-tools/sdk/tanstack"
          : "@github-tools/sdk"]: { createGithubTools },
      },
      { GITHUB_CONNECTOR: "github/demo" }
    );
    await bot.onSubscribedMessage.mock.calls[0][0](
      {
        adapter: { name: "github" },
        id: "github:org/demo:issue:1",
        signal: new AbortController().signal,
        post: vi.fn(),
      },
      { id: "1", text: "Issue status?" }
    );
    expect(createGitHubAdapter).toHaveBeenCalledWith({ installationToken });
    const { context, token } = createGithubTools.mock.calls[0][0];
    expect(context).toEqual({ owner: "org", repo: "demo", issueNumber: 1 });
    await expect(token(context)).resolves.toBe("first");
    await expect(token(context)).resolves.toBe("second");
  });
});

describe("AI starters", () => {
  it.each([
    ["nextjs", "src/lib/bot.ts", ["--ai"], "ai-sdk"],
    ["nuxt", "server/lib/bot.ts", ["--ai", "aisdk"], "ai-sdk"],
    ["tanstack-start", "src/lib/bot.ts", ["--ai=ai-sdk"], "ai-sdk"],
    ["astro", "src/lib/bot.ts", ["--ai=ai-sdk"], "ai-sdk"],
    ["express", "src/lib/bot.ts", ["--ai"], "ai-sdk"],
    ["hono", "src/lib/bot.ts", ["--ai"], "ai-sdk"],
    ["nextjs", "src/lib/bot.ts", ["--ai", "tanstack-ai"], "ag-ui"],
    ["nuxt", "server/lib/bot.ts", ["--ai=tanstack"], "ag-ui"],
    ["tanstack-start", "src/lib/bot.ts", ["--ai", "tanstack"], "ag-ui"],
    ["astro", "src/lib/bot.ts", ["--ai", "tanstack"], "ag-ui"],
    ["express", "src/lib/bot.ts", ["--ai", "tanstack"], "ag-ui"],
    ["hono", "src/lib/bot.ts", ["--ai", "tanstack"], "ag-ui"],
  ] as const)("runs the %s handlers in %s with %j", async (framework, file, flags, protocol) => {
    await runCli(
      "agent",
      ["web", "memory"],
      ["--framework", framework, ...flags]
    );
    const { dependencies } = JSON.parse(
      readProjectFile("agent", "package.json")
    );
    const env = parseEnv(readProjectFile("agent", ".env.example"));
    expect(env.AI_GATEWAY_API_KEY).toBe("");
    const packages = Object.keys(dependencies).filter((key) =>
      ["ai", "@tanstack/ai", "@tanstack/ai-vercel-gateway", "zod"].includes(key)
    );
    expect(packages).toEqual(
      protocol === "ai-sdk"
        ? ["ai", "zod"]
        : ["@tanstack/ai", "@tanstack/ai-vercel-gateway", "zod"]
    );

    const now = "2026-05-01T12:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    const { bot, list, generate, createWebAdapter } = loadAgent(
      readProjectFile("agent", file)
    );
    expect(createWebAdapter.mock.calls[0][0].protocol ?? "ai-sdk").toBe(
      protocol
    );
    const message = { id: "2", text: "question" };
    const controller = new AbortController();
    const thread = {
      adapter: { name: "web", hasMixedThreadHistory: false },
      id: "web:user:demo",
      signal: controller.signal,
      subscribe: vi.fn(),
      post: vi.fn(async (stream: AsyncIterable<string>) => {
        let text = "";
        for await (const chunk of stream) {
          text += chunk;
        }
        return text;
      }),
    };
    const previous = { id: "1", text: "earlier" };
    list.mockResolvedValueOnce({
      messages: [
        previous,
        { id: "2", text: "stale" },
        { id: "3", text: "later" },
      ],
    });
    await bot.onNewMention.mock.calls[0][0](thread, message);
    expect(thread.subscribe).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledWith(thread.id, { limit: 20 });
    expect(generate).toHaveBeenCalledWith(
      protocol,
      ["earlier", "question"],
      expect.any(AbortSignal),
      expect.any(Object)
    );
    expect(await thread.post.mock.results[0].value).toBe(now);

    list.mockRejectedValueOnce(new Error("no history permission"));
    await bot.onSubscribedMessage.mock.calls[0][0](thread, message);
    expect(generate).toHaveBeenLastCalledWith(
      protocol,
      ["question"],
      expect.any(AbortSignal),
      expect.any(Object)
    );
    await bot.onDirectMessage.mock.calls[0][0](thread, { id: "3", text: "" });
    expect(generate).toHaveBeenCalledTimes(2);
    thread.adapter.hasMixedThreadHistory = true;
    thread.post.mockImplementationOnce(async () => {
      expect(generate.mock.calls[2][2].aborted).toBe(false);
      controller.abort();
      return "";
    });
    await bot.onDirectMessage.mock.calls[0][0](thread, message);
    expect(list).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledTimes(3);
    expect(generate.mock.calls[2][1]).toEqual(["question"]);
    expect(generate.mock.calls[2][2].aborted).toBe(true);
    expect(thread.post).toHaveBeenCalledTimes(3);
    await bot.onDirectMessage.mock.calls[0][0](thread, message);
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it.each([
    "ai-sdk",
    "tanstack",
  ])("buffers one complete %s reply for Twilio", async (ai) => {
    await runCli("agent", ["twilio", "memory"], ["--ai", ai]);
    const { bot, list, generate } = loadAgent(
      readProjectFile("agent", "src/lib/bot.ts")
    );
    list.mockResolvedValue({ messages: [] });
    generate.mockImplementationOnce(async function* () {
      yield "Hello";
      yield " world";
    });
    const thread = {
      id: "twilio:demo",
      adapter: { name: "twilio" },
      signal: new AbortController().signal,
      post: vi.fn(),
    };
    await bot.onDirectMessage.mock.calls[0][0](thread, {
      id: "1",
      text: "hello",
    });
    expect(thread.post).toHaveBeenCalledExactlyOnceWith({
      markdown: "Hello world",
    });
  });

  it.each([
    ["ai-sdk", "error"],
    ["tanstack", "RUN_ERROR"],
  ])("surfaces %s stream failures without exposing provider details", async (ai, type) => {
    await runCli("agent", ["web", "memory"], ["--ai", ai]);
    const { bot, list, generate } = loadAgent(
      readProjectFile("agent", "src/lib/bot.ts")
    );
    list.mockResolvedValue({ messages: [] });
    generate
      .mockImplementationOnce(async function* () {
        yield { type, message: "private provider details" };
      })
      .mockImplementationOnce(async function* () {
        yield "partial";
        throw new Error("private provider details");
      });
    const output: unknown[] = [];
    const thread = {
      id: "web:demo",
      adapter: { name: "web" },
      signal: new AbortController().signal,
      async post(stream: AsyncIterable<unknown>) {
        for await (const event of stream) {
          output.push(event);
        }
      },
    };
    const send = bot.onDirectMessage.mock.calls[0][0];
    for (const id of ["1", "2"]) {
      await expect(send(thread, { id, text: "ask" })).rejects.toMatchObject({
        message: "The model could not generate a reply.",
      });
    }
    expect(output).toEqual(["partial"]);
  });

  it("removes AI dependencies and env placeholders on a non-AI rerun", async () => {
    await runCli(
      "agent",
      ["slack", "memory"],
      ["--ai", "tanstack", "--connect"]
    );
    const manifest = () =>
      JSON.parse(readProjectFile("agent", "package.json")).dependencies;
    const env = () => parseEnv(readProjectFile("agent", ".env.example"));
    expect(manifest()).toMatchObject({
      "@tanstack/ai": "latest",
      "@vercel/connect": "latest",
    });
    expect(env()).toMatchObject({
      AI_GATEWAY_API_KEY: "",
      SLACK_CONNECTOR: "",
    });
    await runCli("agent", ["slack", "memory"], ["--force"]);
    expect(manifest()["@chat-adapter/slack"]).toBe("latest");
    expect(manifest()["@tanstack/ai"]).toBeUndefined();
    expect(manifest().ai).toBeUndefined();
    expect(env().AI_GATEWAY_API_KEY).toBeUndefined();
  });
});
