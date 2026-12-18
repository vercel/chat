---
"@chat-adapter/github": patch
---

Fix `getUser` in multi-tenant GitHub App webhooks and `fetchSubject` after a webhook has saved the repository's installation ID. `removeReaction` now checks all pages for the bot's reaction on issue comments and pull request review comments.
