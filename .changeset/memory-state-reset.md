---
"@chat-adapter/state-memory": patch
---

Clear cached values and lists on disconnect, and prevent a pending connection from reopening the adapter. Return a shallow copy from `getList()` and reject lock extensions at the exact expiration time.
