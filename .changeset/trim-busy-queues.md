---
"chat": patch
"@chat-adapter/state-redis": patch
---

Skip the queue depth check on busy threads unless the queue or burst strategy uses `drop-newest`. The Redis state adapter now returns the depth from the push and trims the queue only when it exceeds the limit.
