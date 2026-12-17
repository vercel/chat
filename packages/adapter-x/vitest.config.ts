import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    globals: true,
    setupFiles: ["@chat-adapter/tests/setup"],
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
    },
  },
});
