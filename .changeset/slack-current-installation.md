---
"@chat-adapter/slack": minor
---

Use `slackAdapter.currentInstallation` in a handler to read the installation ID and bot token the adapter is using without another lookup. The getter returns `undefined` when no installation ID or bot token is in scope.
