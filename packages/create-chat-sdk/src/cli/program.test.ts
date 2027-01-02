import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./agent.js", () => ({
  determineAgent: vi.fn().mockResolvedValue({
    agent: undefined,
    isAgent: false,
  }),
}));

vi.mock("./run.js", () => ({
  runCli: vi.fn().mockResolvedValue(undefined),
}));

import { determineAgent } from "./agent.js";
import { buildAdapterList, createProgram } from "./program.js";
import { runCli } from "./run.js";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(determineAgent).mockResolvedValue({
    agent: undefined,
    isAgent: false,
  });
});

describe("buildAdapterList", () => {
  it("lists platform groups and state adapters", () => {
    const result = buildAdapterList();
    expect(result).toContain("Official:");
    expect(result).toContain("Vendor:");
    expect(result).toContain("State:");
    expect(result).toContain("slack");
    expect(result).toContain("memory");
  });

  it("omits CLI-incompatible state adapters", () => {
    expect(buildAdapterList()).not.toContain("cloudflare-agents");
  });
});

describe("createProgram", () => {
  it("creates the CLI program", () => {
    expect(createProgram().name()).toBe("create-chat-sdk");
  });

  it("prints adapter help", () => {
    const program = createProgram();
    let output = "";
    program.configureOutput({ writeOut: (value) => (output += value) });
    program.outputHelp();
    expect(output).toContain("Available adapters:");
    expect(output).toContain("list vendor adapters");
    expect(output).toContain("Examples:");
    expect(output).toContain("--ai [provider]");
    expect(output).toContain("--github-tools");
    expect(output).toContain("--framework <name>");
    expect(output).toContain("default: nextjs");
    const connect = program.options.find(
      (option) => option.long === "--connect"
    );
    expect(connect?.description).toContain("Resend");
    expect(connect?.description).not.toContain("Google Chat");
  });

  it("passes parsed options to runCli", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "create-chat-sdk",
      "my-bot",
      "-d",
      "desc",
      "--adapter",
      "slack",
      "redis",
      "--pm",
      "pnpm",
      "-yq",
      "--skip-install",
    ]);

    expect(runCli).toHaveBeenCalledWith({
      connect: false,
      description: "desc",
      detectedAgent: undefined,
      force: false,
      framework: undefined,
      initializeGit: true,
      install: false,
      name: "my-bot",
      packageManager: "pnpm",
      quiet: true,
      selectedAdapters: ["slack", "redis"],
      vendor: false,
      yes: true,
    });
  });

  it.each([
    "nextjs",
    "nuxt",
    "tanstack-start",
    "astro",
    "express",
    "hono",
  ])("accepts --framework %s after adapters", async (framework) => {
    await createProgram().parseAsync([
      "node",
      "create-chat-sdk",
      "my-bot",
      "--adapter",
      "slack",
      "redis",
      "--framework",
      framework,
      "--yes",
    ]);

    expect(runCli).toHaveBeenCalledWith(
      expect.objectContaining({
        framework,
        selectedAdapters: ["slack", "redis"],
        yes: true,
      })
    );
  });

  it("rejects unsupported frameworks before prompting or scaffolding", async () => {
    const program = createProgram().exitOverride();
    program.configureOutput({ writeErr: () => {} });

    await expect(
      program.parseAsync(["node", "create-chat-sdk", "--framework", "vue"])
    ).rejects.toThrow(
      "Allowed choices are nextjs, nuxt, tanstack-start, astro, express, hono"
    );
    expect(runCli).not.toHaveBeenCalled();
  });

  it.each([
    [["my-bot", "--ai"], "ai-sdk"],
    [["my-bot", "--ai", "ai-sdk"], "ai-sdk"],
    [["my-bot", "--ai=aisdk"], "ai-sdk"],
    [["my-bot", "--ai", "tanstack"], "tanstack"],
    [["--ai=tanstack-ai", "my-bot"], "tanstack"],
  ] as const)("resolves %j without consuming adapter flags", async (args, ai) => {
    await createProgram().parseAsync([
      "node",
      "create-chat-sdk",
      ...args,
      "--adapter",
      "slack",
      "redis",
      "-y",
    ]);

    expect(runCli).toHaveBeenCalledWith(
      expect.objectContaining({
        ai,
        name: "my-bot",
        selectedAdapters: ["slack", "redis"],
        yes: true,
      })
    );
  });

  it("accepts a bare --ai before a separated project name", async () => {
    await createProgram().parseAsync([
      "node",
      "create-chat-sdk",
      "--ai",
      "--",
      "my-bot",
    ]);
    expect(runCli).toHaveBeenCalledWith(
      expect.objectContaining({ ai: "ai-sdk", name: "my-bot", yes: false })
    );
  });

  it.each([
    { args: ["my-bot", "--ai", "unknown"] },
    { args: ["my-bot", "--ai", ""] },
    { args: ["--ai="] },
    { args: ["--ai=unknown"] },
    { args: ["--ai", "my-bot"] },
  ])("rejects invalid or ambiguous AI arguments: $args", async ({ args }) => {
    const program = createProgram().exitOverride();
    program.configureOutput({ writeErr: () => {} });

    await expect(
      program.parseAsync(["node", "create-chat-sdk", ...args])
    ).rejects.toThrow("Choose ai-sdk or tanstack. Put the project name first");
    expect(determineAgent).not.toHaveBeenCalled();
    expect(runCli).not.toHaveBeenCalled();
  });

  it("passes --connect to runCli", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "create-chat-sdk",
      "my-bot",
      "--adapter",
      "slack",
      "--connect",
    ]);

    expect(runCli).toHaveBeenCalledWith(
      expect.objectContaining({ connect: true, selectedAdapters: ["slack"] })
    );
  });

  it("passes --vendor to runCli", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "create-chat-sdk", "my-bot", "--vendor"]);

    expect(determineAgent).not.toHaveBeenCalled();
    expect(runCli).toHaveBeenCalledWith(
      expect.objectContaining({
        detectedAgent: undefined,
        vendor: true,
        yes: false,
      })
    );
  });

  it("rejects --vendor with explicit adapter selection", async () => {
    const program = createProgram();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {} });

    await expect(
      program.parseAsync([
        "node",
        "create-chat-sdk",
        "my-bot",
        "--vendor",
        "--adapter",
        "slack",
      ])
    ).rejects.toThrow("cannot be used with option");
  });

  it("supports the short skip-install option", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "create-chat-sdk", "my-bot", "-s"]);

    expect(runCli).toHaveBeenCalledWith({
      connect: false,
      description: undefined,
      detectedAgent: undefined,
      force: false,
      framework: undefined,
      initializeGit: true,
      install: false,
      name: "my-bot",
      packageManager: undefined,
      quiet: false,
      selectedAdapters: undefined,
      vendor: false,
      yes: false,
    });
  });

  it("disables git initialization when requested", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "create-chat-sdk", "my-bot", "--no-git"]);

    expect(runCli).toHaveBeenCalledWith({
      connect: false,
      description: undefined,
      detectedAgent: undefined,
      force: false,
      framework: undefined,
      initializeGit: false,
      install: undefined,
      name: "my-bot",
      packageManager: undefined,
      quiet: false,
      selectedAdapters: undefined,
      vendor: false,
      yes: false,
    });
  });

  it("passes force when requested", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "create-chat-sdk", "my-bot", "-f"]);

    expect(runCli).toHaveBeenCalledWith({
      connect: false,
      description: undefined,
      detectedAgent: undefined,
      force: true,
      framework: undefined,
      initializeGit: true,
      install: undefined,
      name: "my-bot",
      packageManager: undefined,
      quiet: false,
      selectedAdapters: undefined,
      vendor: false,
      yes: false,
    });
  });

  it("uses non-interactive mode when an agent is detected", async () => {
    vi.mocked(determineAgent).mockResolvedValueOnce({
      agent: { name: "cursor" },
      isAgent: true,
    });
    const program = createProgram();
    await program.parseAsync(["node", "create-chat-sdk", "my-bot"]);

    expect(runCli).toHaveBeenCalledWith({
      connect: false,
      description: undefined,
      detectedAgent: "cursor",
      force: false,
      framework: undefined,
      initializeGit: true,
      install: undefined,
      name: "my-bot",
      packageManager: undefined,
      quiet: false,
      selectedAdapters: undefined,
      vendor: false,
      yes: true,
    });
  });

  it("stays interactive with --interactive even when an agent is detected", async () => {
    // No detection mock needed: --interactive must skip detection entirely.
    const program = createProgram();
    await program.parseAsync([
      "node",
      "create-chat-sdk",
      "my-bot",
      "--interactive",
    ]);

    expect(determineAgent).not.toHaveBeenCalled();
    expect(runCli).toHaveBeenCalledWith(
      expect.objectContaining({ detectedAgent: undefined, yes: false })
    );
  });

  it("skips agent detection when --yes already decides the mode", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "create-chat-sdk", "my-bot", "-y"]);

    expect(determineAgent).not.toHaveBeenCalled();
    expect(runCli).toHaveBeenCalledWith(
      expect.objectContaining({ detectedAgent: undefined, yes: true })
    );
  });

  it("keeps explicit yes behavior outside agents", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "create-chat-sdk", "my-bot", "--yes"]);

    expect(runCli).toHaveBeenCalledWith({
      connect: false,
      description: undefined,
      detectedAgent: undefined,
      force: false,
      framework: undefined,
      initializeGit: true,
      install: undefined,
      name: "my-bot",
      packageManager: undefined,
      quiet: false,
      selectedAdapters: undefined,
      vendor: false,
      yes: true,
    });
  });

  it("passes default option values to runCli", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "create-chat-sdk", "my-bot"]);

    expect(runCli).toHaveBeenCalledWith({
      ai: undefined,
      connect: false,
      description: undefined,
      detectedAgent: undefined,
      force: false,
      framework: undefined,
      initializeGit: true,
      install: undefined,
      name: "my-bot",
      packageManager: undefined,
      quiet: false,
      selectedAdapters: undefined,
      vendor: false,
      yes: false,
    });
  });

  it("rejects invalid package managers", async () => {
    const program = createProgram();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {} });

    await expect(
      program.parseAsync(["node", "create-chat-sdk", "--pm", "badpm"])
    ).rejects.toThrow("expected npm, yarn, pnpm, or bun");
  });
});
