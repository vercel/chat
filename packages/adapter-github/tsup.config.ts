import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: process.env.CHAT_INTEGRATION_JS_ONLY !== "1",
  clean: true,
  sourcemap: false,
  external: ["@octokit/rest", "@octokit/webhooks", "@octokit/auth-app"],
});
