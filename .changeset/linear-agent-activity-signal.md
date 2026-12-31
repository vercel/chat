---
"@chat-adapter/linear": minor
"chat": minor
---

Handle Linear agent session stops through `onAgentSessionStopped` instead of message handlers. Register this handler to confirm the stop to the user, because Chat SDK doesn't post a confirmation itself. With a shared state adapter that supports `setMax`, Stop cancels concurrent and queued prompts up to the stop timestamp. Stopped streams discard buffered text so the handler can send the final acknowledgment. Linear sets `threadTs` to `""` and `streamingMessageTs` to `[]`. Slack's event type is unchanged.

In multi-tenant OAuth mode, `LinearAdapter` scopes thread locks and cancellation to the Linear organization. During rolling upgrades, new workers also honor delivery reservations from older workers. Use `withInstallation()` to call `abortTurn` outside a webhook.

Read other signals, such as `"continue"`, on `message.raw.agentActivitySignal` in prompts and session history, including sessions backed by comments.

Use `chat.abortTurn(threadId, { through })` to stop only active turns whose messages were sent at or before that Unix timestamp in milliseconds. Linear uses this cutoff on state adapters without `setMax` so a delayed Stop cannot cancel a newer prompt.
