---
"chat": minor
"@chat-adapter/slack": minor
"@chat-adapter/web": patch
---

Stream Slack Block Kit blocks between text with a `blocks` chunk in `thread.post()`. The Slack adapter continues the reply in a new message before Slack's limits of 50 blocks and 12,000 characters, skips blocks Slack rejects, and keeps blocks when it repairs an expired stream. Other adapters ignore the chunk.
