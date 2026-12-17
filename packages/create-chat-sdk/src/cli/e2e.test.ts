import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  cwdSpy.mockRestore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Execute the generated module to check what reaches Chat, not whether a
// factory name happens to appear in an import or comment.
function loadBot(
  source: string,
  platform: CatalogAdapter,
  state: CatalogAdapter
) {
  const shutdown = vi.fn().mockResolvedValue(undefined);
  const hooks = new Map<string, () => Promise<void>>();
  const modules = new Map<string, unknown>([
    ["nitro/app", { useNitroHooks: () => ({ hook: hooks.set.bind(hooks) }) }],
    [
      "chat",
      {
        Chat: class {
          readonly config: unknown;
          constructor(config: unknown) {
            this.config = config;
          }
          shutdown = shutdown;
          onNewMention = vi.fn();
          onSubscribedMessage = vi.fn();
          onDirectMessage = vi.fn();
        },
      },
    ],
    ["./auth-stub", { getUser: vi.fn() }],
  ]);
  for (const adapter of [platform, state]) {
    modules.set(adapter.importPath ?? adapter.packageName, {
      [adapter.factoryExport]: () => adapter.slug,
    });
  }
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {} as { bot: { config: unknown } };
  runInNewContext(outputText, {
    exports,
    process: { env: {} },
    require: (id: string) => modules.get(id),
  });
  return { config: exports.bot.config, hooks, shutdown };
}

describe.each([
  ["nextjs", "src/lib/bot.ts", "next"],
  ["nuxt", "server/lib/bot.ts", "nuxt"],
  ["tanstack-start", "src/lib/bot.ts", "@tanstack/react-start"],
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
        ["next", "nuxt", "@tanstack/react-start"].filter(
          (pkg) => packageJson.dependencies?.[pkg]
        )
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

describe("CLI Vercel Connect mode", () => {
  it.each([
    ["nuxt", "server/lib/bot.ts", ".env"],
    ["tanstack-start", "src/lib/bot.ts", ".env.local"],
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
