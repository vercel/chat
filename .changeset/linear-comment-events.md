---
"@chat-adapter/linear": minor
"@chat-adapter/catalog": patch
---

Handle edits and deletions of Linear issue comments with `onMessageUpdated` and `onMessageDeleted` in `comments` mode. Use `fetchMessage()` to read a single comment and `thread.channel.fetchMetadata()` to get the issue title, identifier, and URL.
