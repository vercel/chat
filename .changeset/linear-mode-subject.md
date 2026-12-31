---
"@chat-adapter/linear": patch
"@chat-adapter/catalog": patch
---

Use `LINEAR_MODE` to select `comments` or `agent-sessions` when you omit `mode`. The Linear adapter now fetches the issue state, assignee, and labels in parallel for `message.subject`.
