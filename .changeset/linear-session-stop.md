---
"@chat-adapter/linear": patch
---

In `agent-sessions` mode, Linear's Stop button now cancels the session's work instead of sending a new prompt. Every turn whose prompt was sent before the stop has its `thread.signal` aborted, including turns on other instances, and a prompt still waiting in a queue or debounce window is dropped before its turn starts. A prompt sent after the stop runs even when Linear delivers it ahead of an older one. The stop is kept for eight hours, so a prompt sent before it stays cancelled when Linear redelivers it. Pass `thread.signal` to your model and tools.

If no `onAgentSessionStopped` handler posts to the session, the adapter posts `Stopped.` as the final response. If that response fails, the webhook returns HTTP 500 so Linear can retry. When Linear redelivers a stop, your handlers aren't called again, and the adapter posts `Stopped.` only if the session didn't get a final response the first time.

Streaming to an agent session now honors the abort signal. When the turn's signal aborts, including through `bot.abortTurn()`, or the `signal` passed to `adapter.stream()` aborts, the call rejects with `AbortError` instead of posting the buffered text. Posts and typing updates from a stopped turn reject the same way.

In multi-tenant OAuth mode, agent-session message deduplication, locks, queues, and turn cancellation are now scoped to the organization. Restart all workers together when you upgrade, because prompts queued under the previous keys aren't migrated and old and new workers don't exclude each other. `bot.abortTurn(threadId)` outside webhook handling needs `adapter.withInstallation()` and throws `AuthenticationError` without it. Agent session events for another app user are ignored for follow-up prompts as well as new sessions. A mention that starts a session now reports the session's creation time as `message.metadata.dateSent` instead of the time Linear built the webhook delivery.
