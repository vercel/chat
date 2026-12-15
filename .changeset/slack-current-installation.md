---
"@chat-adapter/slack": minor
---

Use `slackAdapter.currentInstallation` in a handler to read the installation ID and bot token for the current delivery without another lookup. The getter returns `undefined` when no installation ID is in scope.
