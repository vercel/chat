import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/matchers.ts", "src/setup.ts"],
  format: ["esm"],
  dts: process.env.CHAT_INTEGRATION_JS_ONLY !== "1",
  clean: true,
  sourcemap: false,
});
