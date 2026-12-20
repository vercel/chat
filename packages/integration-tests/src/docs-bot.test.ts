import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import {
  createTempProject,
  DOCS_CONTENT_DIR,
  extractTypeScriptBlocks,
  REPO_ROOT,
} from "./documentation-test-utils";

function example(page: string, marker: string): string {
  const source = readFileSync(
    join(DOCS_CONTENT_DIR, "docs", `${page}.mdx`),
    "utf8"
  );
  const start = source.indexOf(marker);
  const section = start < 0 ? "" : source.slice(start).split("\n##", 1)[0];
  const block = extractTypeScriptBlocks(section)[0];
  if (!block) {
    throw new Error(`Missing example for ${marker} in ${page}.mdx`);
  }
  return block;
}

it("type-checks the Slack bot, its webhook route, and the error handlers", () => {
  const dir = createTempProject([
    example("usage", "## Basic setup"),
    example("usage", "## Webhook routing"),
    example("error-handling", "### NotImplementedError"),
    example("error-handling", "## Catching errors"),
  ]);
  try {
    execFileSync("pnpm", ["exec", "tsc", "--project", dir, "--noEmit"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("runs the testing guide's two-message example with its Vitest setup", () => {
  // Resolve the example's dependencies from the integration workspace.
  const dir = mkdtempSync(join(import.meta.dirname, "../.bot-test-"));
  try {
    for (const file of ["vitest.config.ts", "bot.test.ts"]) {
      writeFileSync(
        join(dir, file),
        example("testing", `\`\`\`typescript title="${file}"`)
      );
    }
    execFileSync("pnpm", ["exec", "vitest", "run", "bot.test.ts"], {
      cwd: dir,
      stdio: "inherit",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
