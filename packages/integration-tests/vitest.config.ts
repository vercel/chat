import { configDefaults, defineProject } from "vitest/config";

export default defineProject({
  test: {
    globals: true,
    exclude: [...configDefaults.exclude, "src/e2e/**", "teams/**"],
    environment: "node",
    // Keep each file's globals isolated without forking a process per file.
    pool: "threads",
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
    },
  },
});
