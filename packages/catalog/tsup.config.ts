import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: process.env.CHAT_INTEGRATION_JS_ONLY !== "1",
  sourcemap: false,
  clean: true,
  target: "es2022",
});
