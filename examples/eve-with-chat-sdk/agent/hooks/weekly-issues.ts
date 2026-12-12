import { defineHook, type HookContext } from "eve/hooks";

// Each report reuses the channel address but should start without the
// previous week's data or any pending requests for input.
function endDigest(_event: unknown, ctx: HookContext) {
  if (ctx.session.schedule?.definition === "weekly-issues") {
    ctx.end();
  }
}

export default defineHook({
  events: {
    "turn.paused": endDigest,
    "turn.settled": endDigest,
  },
});
