---
"@chat-adapter/linear": minor
"chat": minor
"@chat-adapter/catalog": patch
---

Send and receive files in Linear comments and agent sessions. Pass `files` to `thread.post()` to upload them, and read uploads from `message.attachments` with `fetchData()`, including after a message waits in a queue.

Editing a comment's text keeps its files, unless the new text contains Linear upload links of its own. Pass `files` to replace them, or `files: []` to remove them.

Adapters can return `attachments` from `postMessage()` and `editMessage()` so the sent message includes the files the platform stored.
