---
"@chat-adapter/linear": patch
---

Return the response activity ID when Linear creates an agent reply without a source comment. Both `postMessage()` and `stream()` now report success instead of throwing after Linear accepts the reply.
