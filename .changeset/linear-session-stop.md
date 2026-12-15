---
"@chat-adapter/linear": patch
---

In `agent-sessions` mode, Linear's Stop button now cancels the active turn instead of sending a new prompt. Pass `thread.signal` to your model and tools, and use `onAgentSessionStopped` to post a final response. Interrupted streams reject with `AbortError` instead of posting buffered text.
