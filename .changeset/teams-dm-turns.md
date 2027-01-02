---
"@chat-adapter/teams": patch
"chat": patch
---

Keep overlapping Teams DM replies on their own streams and report `isDM` in `fetchThread()` without changing channel IDs. In a personal chat, `postEphemeral()` now returns `null` when `fallbackToDM` is `false`. When fallback is allowed, it sends to the requested user's DM instead of assuming the current chat belongs to that user. Chat binds button callbacks to the destination DM.
