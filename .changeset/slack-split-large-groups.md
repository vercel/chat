---
"@chat-adapter/slack": patch
---

Split an `Actions` group with more than 25 elements or a `Fields` group with more than 10 fields across several Slack blocks. Each group used to become one block that exceeded Slack's limits, so Slack could reject the whole message or modal.
