---
"@chat-adapter/slack": minor
---

Coordinate Slack Web API HTTP 429 cooldowns per method and installation across both `SlackAdapter` and the standalone `@chat-adapter/slack/api` subpath:

- Fail fast without retrying HTTP 429 responses on transient status writes (`assistant.threads.setStatus`, `agents.sessions.setStatus`) and suppress follow-up calls during the cooldown window so throttled typing indicators do not block message delivery.
- Share per-method, per-installation cooldowns across workspace-scoped read methods (`conversations.info`, `conversations.replies`, `conversations.history`, `conversations.list`, `users.info`, `chat.getPermalink`), failing fast on long cooldowns and allowing at most one recovery probe per read cooldown window while leaving per-channel write methods such as `chat.postMessage` unaffected.
- Export `createSlackApiFetch`, `createSlackRateLimitTracker`, and `parseSlackRetryAfterMs` from `@chat-adapter/slack/api`, and populate `SlackApiError.retryAfter` on HTTP 429 responses (including non-JSON error bodies).
