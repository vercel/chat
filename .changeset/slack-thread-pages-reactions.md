---
"@chat-adapter/slack": patch
"chat": patch
---

Fix skipped threads when paging through Slack channel history. `channel.threads()` now follows advancing cursors even when a page has no threads.

Retrying a Slack reaction now succeeds if the bot already added it or has no matching reaction to remove.
