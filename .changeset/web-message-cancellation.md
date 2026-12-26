---
"chat": patch
"@chat-adapter/web": patch
---

Abort `thread.signal` when the server aborts a Web message request. Pass the signal to your model to stop generation without interrupting other turns in the same conversation. Chat SDK no longer saves partial replies from aborted streams in the thread cache.
