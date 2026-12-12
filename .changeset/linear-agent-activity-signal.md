---
"@chat-adapter/linear": minor
"chat": minor
---

Handle Linear agent session stop requests. A prompt with the `stop` signal no longer reaches message handlers: in `agent-sessions` mode the adapter aborts the active turn's `thread.signal` across instances that share the state adapter, then calls `onAgentSessionStopped`. An aborted `thread.post(stream)` sends no further task or plan updates and never posts an empty response. `AgentSessionStoppedEvent.threadTs` and `streamingMessageTs` are now optional, since only Slack sets them.

Add `agentActivitySignal` to `LinearAgentSessionCommentRawMessage` for the other signals Linear sets on agent activities, such as `"continue"`. Prompted webhooks and messages fetched from agent sessions, comment backed or not, now carry it. Unknown signals are passed through as is.
