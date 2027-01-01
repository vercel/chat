import { beforeEach, describe, expect, it, vi } from "vitest";

const CANCEL = Symbol("cancel");

vi.mock("@clack/prompts", () => ({
  confirm: vi.fn(),
  isCancel: vi.fn((value: unknown) => value === CANCEL),
  log: { info: vi.fn(), warning: vi.fn() },
  multiselect: vi.fn(),
  select: vi.fn(),
  text: vi.fn(),
}));

import { confirm, log, multiselect, select, text } from "@clack/prompts";
import { runPrompts } from "./flow.js";

beforeEach(() => {
  vi.clearAllMocks();
  process.env.npm_config_user_agent = "";
});

describe("runPrompts", () => {
  it("returns config from interactive prompts with a flat official list", async () => {
    vi.mocked(text)
      .mockResolvedValueOnce("my-bot")
      .mockResolvedValueOnce("desc");
    vi.mocked(multiselect).mockResolvedValueOnce(["slack"]);
    vi.mocked(select)
      .mockResolvedValueOnce("nuxt")
      .mockResolvedValueOnce("redis")
      .mockResolvedValueOnce("secrets");
    vi.mocked(confirm).mockResolvedValueOnce(true);

    const result = await runPrompts({ quiet: false, yes: false });

    expect(select).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        initialValue: "nextjs",
        options: [
          { label: "Next.js", value: "nextjs" },
          { label: "Nuxt", value: "nuxt" },
          { label: "TanStack Start", value: "tanstack-start" },
          { label: "Astro", value: "astro" },
          { label: "Express", value: "express" },
          { label: "Hono", value: "hono" },
        ],
      })
    );
    expect(result?.framework).toBe("nuxt");
    expect(multiselect).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.arrayContaining([
          expect.objectContaining({ value: "slack" }),
        ]),
      })
    );
    const options = vi.mocked(multiselect).mock.calls[0]?.[0].options ?? [];
    expect(options).toContainEqual({ label: "Discord", value: "discord" });
    expect(options.every((option) => !("hint" in option))).toBe(true);
    expect(result).not.toHaveProperty("ai");
    expect(result?.name).toBe("my-bot");
    expect(result?.description).toBe("desc");
    expect(result?.platformAdapters.map((adapter) => adapter.slug)).toEqual([
      "slack",
    ]);
    expect(result?.shouldInitializeGit).toBe(true);
    expect(result?.stateAdapter.slug).toBe("redis");
    expect(result?.shouldInstall).toBe(true);
  });

  it("shows only vendor-official adapters when --vendor is passed", async () => {
    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(multiselect).mockResolvedValueOnce(["agentphone"]);
    vi.mocked(select).mockResolvedValueOnce("memory");
    vi.mocked(confirm).mockResolvedValueOnce(true);

    const result = await runPrompts({
      quiet: false,
      framework: "nuxt",
      vendor: true,
      yes: false,
    });

    expect(multiselect).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.arrayContaining([
          expect.objectContaining({ value: "agentphone" }),
        ]),
      })
    );
    const options = vi.mocked(multiselect).mock.calls[0]?.[0].options ?? [];
    expect(result?.framework).toBe("nuxt");
    expect(select).toHaveBeenCalledTimes(1);
    expect(options).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "slack" })])
    );
    expect(result?.platformAdapters.map((adapter) => adapter.slug)).toEqual([
      "agentphone",
    ]);
  });

  it("defaults to Next.js with --adapter even without --yes", async () => {
    const result = await runPrompts({
      description: "",
      install: false,
      name: "my-bot",
      quiet: false,
      selectedAdapters: ["slack"],
      yes: false,
    });

    expect(result?.framework).toBe("nextjs");
    expect(select).not.toHaveBeenCalled();
    expect(multiselect).not.toHaveBeenCalled();
  });

  it("keeps the AI provider without adding an interactive question", async () => {
    vi.mocked(multiselect).mockResolvedValueOnce(["gchat"]);
    vi.mocked(select).mockResolvedValueOnce("memory");

    const result = await runPrompts({
      ai: "tanstack",
      description: "",
      framework: "nextjs",
      install: false,
      name: "my-bot",
      quiet: false,
      yes: false,
    });

    expect(result?.ai).toBe("tanstack");
    expect(result?.stateAdapter.slug).toBe("memory");
    expect(select).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false,
    CANCEL,
  ])("handles the GitHub Tools choice %s before install", async (choice) => {
    vi.mocked(multiselect).mockResolvedValueOnce(["github", "slack"]);
    vi.mocked(select)
      .mockResolvedValueOnce("memory")
      .mockResolvedValueOnce("secrets");
    vi.mocked(confirm).mockResolvedValueOnce(choice);
    const config = await runPrompts({
      ai: "ai-sdk",
      name: "bot",
      description: "",
      framework: "hono",
      quiet: false,
      yes: false,
      install: false,
    });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        initialValue: false,
        message: expect.stringContaining("GitHub Tools"),
      })
    );
    if (choice === CANCEL) {
      expect(config).toBeNull();
    } else {
      expect(Boolean(config?.githubTools)).toBe(choice);
      expect(config?.shouldInstall).toBe(false);
    }
  });

  it.each([
    true,
    false,
  ])("keeps --adapter github opt-in with yes=%s", async (yes) => {
    const config = await runPrompts({
      ai: "tanstack",
      name: "bot",
      description: "",
      selectedAdapters: ["github"],
      quiet: true,
      yes,
      install: false,
    });
    expect(config?.githubTools).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    { selectedAdapters: ["github"] },
    { ai: "ai-sdk", selectedAdapters: ["slack"] },
  ] as const)("rejects incompatible --github-tools options %j", async (options) => {
    await expect(
      runPrompts({ ...options, githubTools: true, quiet: true, yes: true })
    ).rejects.toThrow("--github-tools requires --ai and the GitHub adapter");
  });

  it.each([
    {},
    { ai: "ai-sdk", vendor: true },
  ] as const)("rejects --github-tools before prompting for %j", async (options) => {
    await expect(
      runPrompts({ ...options, githubTools: true, quiet: false, yes: false })
    ).rejects.toThrow("--github-tools requires");
    expect(text).not.toHaveBeenCalled();
  });

  it("checks the interactive adapter selection for an explicit --github-tools", async () => {
    const inputs = {
      ai: "ai-sdk",
      githubTools: true,
      description: "",
      framework: "hono",
      name: "demo",
      install: false,
      quiet: false,
      yes: false,
    } as const;
    vi.mocked(multiselect)
      .mockResolvedValueOnce(["slack"])
      .mockResolvedValueOnce(["github"]);
    await expect(runPrompts(inputs)).rejects.toThrow("Select GitHub");
    vi.mocked(select)
      .mockResolvedValueOnce("memory")
      .mockResolvedValueOnce("secrets");
    expect((await runPrompts(inputs))?.githubTools).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("honors --ai and --framework nuxt in yes mode", async () => {
    const result = await runPrompts({
      ai: "ai-sdk",
      framework: "nuxt",
      quiet: true,
      selectedAdapters: ["slack"],
      yes: true,
    });

    expect(result?.ai).toBe("ai-sdk");
    expect(result?.framework).toBe("nuxt");
    expect(select).not.toHaveBeenCalled();
  });

  it("uses flagged adapters and logs the resolved selection", async () => {
    const result = await runPrompts({
      name: "my-bot",
      quiet: false,
      selectedAdapters: ["slack", "postgres"],
      yes: true,
    });

    expect(result?.stateAdapter.slug).toBe("postgres");
    expect(result?.shouldInitializeGit).toBe(true);
    expect(log.info).toHaveBeenCalledWith("Platform adapters: Slack");
    expect(log.info).toHaveBeenCalledWith("State adapter: PostgreSQL");
  });

  it("warns when Discord requires a paid Vercel plan", async () => {
    const result = await runPrompts({
      name: "my-bot",
      quiet: false,
      selectedAdapters: ["discord"],
      yes: true,
    });

    expect(result?.platformAdapters[0]?.slug).toBe("discord");
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining("Vercel Pro or Enterprise")
    );
  });

  it("disables git initialization when requested", async () => {
    const result = await runPrompts({
      initializeGit: false,
      name: "my-bot",
      quiet: true,
      selectedAdapters: ["slack"],
      yes: true,
    });

    expect(result?.shouldInitializeGit).toBe(false);
  });

  it("requires a platform adapter in non-interactive mode", async () => {
    await expect(
      runPrompts({ name: "my-bot", quiet: true, yes: true })
    ).rejects.toThrow("at least one platform adapter");
    expect(select).not.toHaveBeenCalled();
    expect(multiselect).not.toHaveBeenCalled();
  });

  it("rejects a state-only selection in non-interactive mode", async () => {
    await expect(
      runPrompts({
        name: "my-bot",
        quiet: true,
        selectedAdapters: ["redis"],
        yes: true,
      })
    ).rejects.toThrow("at least one platform adapter");
  });

  it("uses defaults in yes mode", async () => {
    const result = await runPrompts({
      name: "my-bot",
      packageManager: "bun",
      quiet: true,
      selectedAdapters: ["slack"],
      yes: true,
    });

    expect(result).not.toHaveProperty("ai");
    expect(result?.description).toBe("");
    expect(result?.framework).toBe("nextjs");
    expect(select).not.toHaveBeenCalled();
    expect(result?.platformAdapters.map((adapter) => adapter.slug)).toEqual([
      "slack",
    ]);
    expect(result?.stateAdapter.slug).toBe("memory");
    expect(result?.packageManager).toBe("bun");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("does not prompt for a project name in yes mode", async () => {
    const result = await runPrompts({
      quiet: true,
      selectedAdapters: ["slack"],
      yes: true,
    });

    expect(result?.name).toBe("my-bot");
    expect(text).not.toHaveBeenCalled();
  });

  it("returns null when prompts are cancelled", async () => {
    vi.mocked(text).mockResolvedValueOnce(CANCEL as never);
    expect(await runPrompts({ quiet: false, yes: false })).toBeNull();

    vi.mocked(text)
      .mockResolvedValueOnce("my-bot")
      .mockResolvedValueOnce(CANCEL as never);
    expect(await runPrompts({ quiet: false, yes: false })).toBeNull();

    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(select).mockResolvedValueOnce(CANCEL);
    expect(await runPrompts({ quiet: false, yes: false })).toBeNull();
    expect(multiselect).not.toHaveBeenCalled();

    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(select).mockResolvedValueOnce("nextjs");
    vi.mocked(multiselect).mockResolvedValueOnce(CANCEL as never);
    expect(await runPrompts({ quiet: false, yes: false })).toBeNull();

    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(multiselect).mockResolvedValueOnce(["slack"]);
    vi.mocked(select)
      .mockResolvedValueOnce("nextjs")
      .mockResolvedValueOnce(CANCEL as never);
    expect(await runPrompts({ quiet: false, yes: false })).toBeNull();

    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(multiselect).mockResolvedValueOnce(["slack"]);
    vi.mocked(select)
      .mockResolvedValueOnce("nextjs")
      .mockResolvedValueOnce("memory")
      .mockResolvedValueOnce("secrets");
    vi.mocked(confirm).mockResolvedValueOnce(CANCEL as never);
    expect(await runPrompts({ quiet: false, yes: false })).toBeNull();

    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(multiselect).mockResolvedValueOnce(["slack"]);
    vi.mocked(select)
      .mockResolvedValueOnce("nextjs")
      .mockResolvedValueOnce("memory")
      .mockResolvedValueOnce(CANCEL as never);
    expect(await runPrompts({ quiet: false, yes: false })).toBeNull();
  });

  it("validates initial names", async () => {
    await expect(
      runPrompts({ name: "bad name!", quiet: true, yes: true })
    ).rejects.toThrow("Use a valid npm package name");
  });

  it.each([
    "discord",
    "resend",
    "teams",
  ])("offers Vercel Connect for %s in interactive mode", async (slug) => {
    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(multiselect).mockResolvedValueOnce([slug]);
    vi.mocked(select)
      .mockResolvedValueOnce("nextjs")
      .mockResolvedValueOnce("memory")
      .mockResolvedValueOnce("connect");
    vi.mocked(confirm).mockResolvedValueOnce(true);

    const result = await runPrompts({
      quiet: false,
      yes: false,
      vendor: slug === "resend",
    });

    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "How should adapters authenticate?",
        options: expect.arrayContaining([
          expect.objectContaining({ value: "connect" }),
        ]),
      })
    );
    expect(result?.useConnect).toBe(true);
  });

  it("keeps provider secrets when the auth-mode prompt selects secrets", async () => {
    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(multiselect).mockResolvedValueOnce(["slack"]);
    vi.mocked(select)
      .mockResolvedValueOnce("nextjs")
      .mockResolvedValueOnce("memory")
      .mockResolvedValueOnce("secrets");
    vi.mocked(confirm).mockResolvedValueOnce(true);

    const result = await runPrompts({ quiet: false, yes: false });

    expect(result?.useConnect).toBe(false);
  });

  it("does not prompt for auth mode without a Connect-capable adapter", async () => {
    vi.mocked(text).mockResolvedValueOnce("my-bot").mockResolvedValueOnce("");
    vi.mocked(multiselect).mockResolvedValueOnce(["gchat"]);
    vi.mocked(select).mockResolvedValueOnce("memory");
    vi.mocked(confirm).mockResolvedValueOnce(true);

    const result = await runPrompts({
      framework: "nextjs",
      quiet: false,
      yes: false,
    });

    expect(result?.framework).toBe("nextjs");
    expect(select).toHaveBeenCalledTimes(1);
    expect(result?.useConnect).toBe(false);
  });

  it.each([
    "notion",
    "resend",
    "teams",
  ])("enables Vercel Connect for flagged %s selection", async (slug) => {
    const result = await runPrompts({
      connect: true,
      name: "my-bot",
      quiet: true,
      selectedAdapters: [slug, "memory"],
      yes: true,
    });

    expect(result?.useConnect).toBe(true);
  });

  it("ignores --connect when no Connect-capable adapter is selected", async () => {
    const result = await runPrompts({
      connect: true,
      name: "my-bot",
      quiet: false,
      selectedAdapters: ["gchat", "memory"],
      yes: true,
    });

    expect(result?.useConnect).toBe(false);
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring --connect")
    );
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining("Resend"));
  });
});
