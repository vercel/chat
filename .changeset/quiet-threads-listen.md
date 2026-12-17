---
"chat": minor
"@chat-adapter/github": patch
"@chat-adapter/gmail": patch
"@chat-adapter/notion": patch
"@chat-adapter/slack": patch
"@chat-adapter/teams": patch
---

Filter individual message handlers with a synchronous or asynchronous predicate. Use `decide` from `chat/ai` to ask a yes/no question or choose `decide.shouldRespond()`, `decide.shouldSubscribe()`, or `decide.shouldUnsubscribe()`. The presets use Gemini Decision 2 by default and leave replies and subscription changes to your handler.

Decision filters share a bounded history read within a turn. Set `history: false` for the current message only, or supply a callback to choose the earlier messages. Gmail defaults to the current message only. GitHub, Notion, Slack, and Teams support bounded thread reads with `singleNativePage`, and Teams recognizes the bot's own messages and mentions in Graph history even when the app ID differs in case or carries a `28:` prefix.
