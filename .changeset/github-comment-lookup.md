---
"@chat-adapter/github": minor
"@chat-adapter/catalog": patch
---

Fetch individual GitHub issue, pull request, and review comments with `fetchMessage(threadId, messageId)`. The GitHub adapter now accepts Unicode emoji when adding and removing reactions. `fetchThread` returns a `github:owner/repo` channel ID that you can pass directly to `fetchChannelInfo`.
