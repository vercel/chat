import { defineMemory } from "eve/memory";
import { fileMemory } from "eve/memory/file";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description:
    "Remember the user's preferred language, reply length, and format for Linear summaries.",
  provider: fileMemory(),
  scope(ctx) {
    // The weekly digest uses the same Slack identity but posts in a shared channel.
    return ctx.conversation?.space?.type === "direct" ? byPrincipal(ctx) : null;
  },
});
