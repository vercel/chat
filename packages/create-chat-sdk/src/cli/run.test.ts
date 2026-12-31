import { getAdapter } from "@chat-adapter/catalog";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectConfig } from "../types.js";

vi.mock("@clack/prompts", () => ({
  intro: vi.fn(),
  log: { info: vi.fn() },
  note: vi.fn(),
  outro: vi.fn(),
}));

vi.mock("../prompts/flow.js", () => ({
  runPrompts: vi.fn(),
}));

vi.mock("../scaffold/run.js", () => ({
  scaffold: vi.fn(),
}));

import { intro, log, note, outro } from "@clack/prompts";
import { runPrompts } from "../prompts/flow.js";
import { scaffold } from "../scaffold/run.js";
import { runCli } from "./run.js";

const config: ProjectConfig = {
  description: "",
  framework: "nextjs",
  name: "my-bot",
  packageManager: "npm",
  platformAdapters: [],
  shouldInstall: false,
  shouldInitializeGit: true,
  stateAdapter: getAdapter("memory"),
};

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
});

describe("runCli", () => {
  it("runs prompts and scaffold", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce(config);
    vi.mocked(scaffold).mockResolvedValueOnce(true);

    await runCli({
      force: false,
      initializeGit: true,
      quiet: false,
      yes: true,
    });

    expect(intro).toHaveBeenCalled();
    expect(runPrompts).toHaveBeenCalledWith({
      connect: undefined,
      description: undefined,
      framework: undefined,
      initializeGit: true,
      install: undefined,
      name: undefined,
      packageManager: undefined,
      quiet: false,
      selectedAdapters: undefined,
      vendor: undefined,
      yes: true,
    });
    expect(scaffold).toHaveBeenCalledWith(config, {
      force: false,
      quiet: false,
      yes: true,
    });
    expect(note).toHaveBeenCalledWith(
      "cd my-bot\ncp .env.example .env.local\nnpm run dev",
      "Next steps"
    );
    expect(outro).toHaveBeenCalledWith(expect.stringContaining("Done!"));
    expect(outro).toHaveBeenCalledWith(
      expect.stringContaining("Use the Chat SDK skill for agent guidance.")
    );
  });

  it.each([
    ["nextjs", "ai-sdk", false, ".env.local"],
    ["nuxt", "tanstack", true, ".env"],
    ["tanstack-start", "tanstack", false, ".env.local"],
    ["astro", "tanstack", false, ".env.local"],
    ["express", "ai-sdk", false, ".env"],
    ["hono", "ai-sdk", false, ".env"],
  ] as const)("passes the AI provider and shows gateway setup for %s", async (framework, ai, useConnect, envFile) => {
    const aiConfig = { ...config, ai, framework, useConnect };
    vi.mocked(runPrompts).mockResolvedValueOnce(aiConfig);
    vi.mocked(scaffold).mockResolvedValueOnce(true);

    await runCli({
      ai,
      connect: useConnect,
      force: false,
      framework,
      initializeGit: true,
      quiet: false,
      yes: true,
    });

    expect(runPrompts).toHaveBeenCalledWith(expect.objectContaining({ ai }));
    expect(scaffold).toHaveBeenCalledWith(aiConfig, {
      force: false,
      quiet: false,
      yes: true,
    });
    expect(note).toHaveBeenCalledWith(
      expect.stringContaining(
        `# set AI_GATEWAY_API_KEY in ${envFile} or use Vercel OIDC\nnpm run dev`
      ),
      "Next steps"
    );
  });

  it("uses the interactive Nuxt selection for the local env file", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce({
      ...config,
      framework: "nuxt",
    });
    vi.mocked(scaffold).mockResolvedValueOnce(true);

    await runCli({
      force: false,
      initializeGit: true,
      quiet: false,
      yes: false,
    });

    expect(note).toHaveBeenCalledWith(
      "cd my-bot\ncp .env.example .env\nnpm run dev",
      "Next steps"
    );
  });

  it.each([
    ["nextjs", ".env.local"],
    ["nuxt", ".env"],
    ["tanstack-start", ".env.local"],
    ["astro", ".env.local"],
    ["express", ".env"],
    ["hono", ".env"],
  ] as const)("pulls Vercel Connect variables into the %s env file", async (framework, envFile) => {
    vi.mocked(runPrompts).mockResolvedValueOnce({
      ...config,
      framework,
      useConnect: true,
    });
    vi.mocked(scaffold).mockResolvedValueOnce(true);

    await runCli({
      connect: true,
      force: false,
      framework,
      initializeGit: true,
      quiet: false,
      yes: true,
    });

    expect(runPrompts).toHaveBeenCalledWith(
      expect.objectContaining({ framework })
    );
    expect(note).toHaveBeenCalledWith(
      expect.stringContaining(`vercel link\nvercel env pull ${envFile}\n`),
      "Next steps"
    );
  });

  it("announces detected coding agents", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce(config);
    vi.mocked(scaffold).mockResolvedValueOnce(true);

    await runCli({
      detectedAgent: "cursor",
      force: false,
      initializeGit: true,
      quiet: false,
      yes: true,
    });

    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("Coding agent detected (cursor)")
    );
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("--interactive")
    );
  });

  it("handles prompt cancellation", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce(null);

    await runCli({
      force: false,
      initializeGit: true,
      quiet: false,
      yes: false,
    });

    expect(outro).toHaveBeenCalledWith(expect.stringContaining("Cancelled"));
    expect(process.exitCode).toBe(0);
    expect(scaffold).not.toHaveBeenCalled();
  });

  it("handles prompt cancellation in quiet mode", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce(null);

    await runCli({
      force: false,
      initializeGit: true,
      quiet: true,
      yes: false,
    });

    expect(outro).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it("handles scaffold cancellation", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce(config);
    vi.mocked(scaffold).mockResolvedValueOnce(false);

    await runCli({
      force: false,
      initializeGit: true,
      quiet: false,
      yes: false,
    });

    expect(outro).toHaveBeenCalledWith(expect.stringContaining("Cancelled"));
    expect(process.exitCode).toBe(0);
  });

  it("handles scaffold cancellation in quiet mode", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce(config);
    vi.mocked(scaffold).mockResolvedValueOnce(false);

    await runCli({
      force: false,
      initializeGit: true,
      quiet: true,
      yes: false,
    });

    expect(outro).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it("sets exitCode on errors", async () => {
    vi.mocked(runPrompts).mockRejectedValueOnce(new Error("bad"));

    await runCli({
      force: false,
      initializeGit: true,
      quiet: false,
      yes: false,
    });

    expect(outro).toHaveBeenCalledWith(expect.stringContaining("bad"));
    expect(process.exitCode).toBe(1);
  });

  it("handles non-Error exceptions", async () => {
    vi.mocked(runPrompts).mockRejectedValueOnce("bad");

    await runCli({
      force: false,
      initializeGit: true,
      quiet: false,
      yes: false,
    });

    expect(outro).toHaveBeenCalledWith(expect.stringContaining("bad"));
    expect(process.exitCode).toBe(1);
  });

  it("still reports errors to stderr in quiet mode", async () => {
    vi.mocked(runPrompts).mockRejectedValueOnce(new Error("bad"));
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await runCli({
      force: false,
      initializeGit: true,
      quiet: true,
      yes: false,
    });

    expect(outro).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith("bad");
    expect(process.exitCode).toBe(1);
    errorSpy.mockRestore();
  });

  it("suppresses output in quiet mode", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce(config);
    vi.mocked(scaffold).mockResolvedValueOnce(true);

    await runCli({ force: false, initializeGit: true, quiet: true, yes: true });

    expect(intro).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
    expect(outro).not.toHaveBeenCalled();
  });

  it("does not print success after a non-interactive install failure", async () => {
    vi.mocked(runPrompts).mockResolvedValueOnce(config);
    vi.mocked(scaffold).mockImplementationOnce(async () => {
      process.exitCode = 1;
      return true;
    });

    await runCli({
      force: false,
      initializeGit: true,
      quiet: false,
      yes: true,
    });

    expect(note).not.toHaveBeenCalled();
    expect(outro).not.toHaveBeenCalledWith(expect.stringContaining("Done!"));
  });
});
