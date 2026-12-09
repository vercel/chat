---
"@chat-adapter/linear": minor
---

Add `agentActivitySignal` to `LinearAgentSessionCommentRawMessage`. It carries the signal Linear sets on an agent activity, such as `"stop"` when a user asks the agent to stop. Prompted agent session webhooks and messages fetched from an agent session now set it, so a bot can tell a stop request from an ordinary prompt by reading `message.raw.agentActivitySignal`. Unknown signals are passed through as is, and the field is undefined when the activity has no signal. Messages are still dispatched the same way as before.
