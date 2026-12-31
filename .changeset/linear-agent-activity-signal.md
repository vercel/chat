---
"@chat-adapter/linear": minor
"chat": minor
---

Handle Linear agent session stop requests. A prompt with the `stop` signal no longer reaches message handlers: in `agent-sessions` mode the adapter aborts the active turn's `thread.signal` across instances that share the state adapter, then calls `onAgentSessionStopped`. An aborted `thread.post(stream)` sends no further task or plan updates and never posts an empty response. `AgentSessionStoppedEvent.threadTs` and `streamingMessageTs` are now optional, since only Slack sets them.

In multi tenant OAuth mode, `LinearAdapter` now implements `getConcurrencyScope()` and returns the webhook's organization ID, so thread locks and stop markers stay separate per Linear workspace. Outside a webhook or `withInstallation()` it throws, like Slack's multi workspace mode.

Add `agentActivitySignal` to `LinearAgentSessionCommentRawMessage` for the other signals Linear sets on agent activities, such as `"continue"`. Prompted webhooks and messages fetched from agent sessions, comment backed or not, now carry it. Unknown signals are passed through as is.
