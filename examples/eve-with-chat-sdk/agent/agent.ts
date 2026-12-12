import { defineAgent } from "eve";

export default defineAgent({
  model: "openai/gpt-6.3-astra-fast",
  defaultTools: false,
});
