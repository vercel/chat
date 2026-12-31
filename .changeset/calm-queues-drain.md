---
"chat": patch
---

Fix a race in `queue`, `burst`, and `debounce` that could leave a message unprocessed until the next webhook. The SDK now checks for messages queued during lock release and continues draining pending messages when a handler throws.
