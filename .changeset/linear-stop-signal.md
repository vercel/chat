---
"@chat-adapter/linear": minor
---

Cancel running prompts and skip older queued ones when a user stops a Linear agent session, and call `onAgentSessionStopped` instead of routing the stop to message handlers. Register that handler to confirm the stop, because Chat SDK doesn't post a confirmation. State adapters without `setMax` still receive the stop as a message.

When a turn in an agent session is stopped, including with `abortTurn()`, `thread.post(stream)` now discards the unsent text and rejects with an `AbortError` instead of posting a partial response.
