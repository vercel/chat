---
"chat": minor
---

Filter individual message handlers with a synchronous or asynchronous predicate. Use `decide` from `chat/ai` to ask a yes/no question or choose `decide.shouldRespond()`, `decide.shouldSubscribe()`, or `decide.shouldUnsubscribe()`. The presets use Gemini Decision 2 by default and leave replies and subscription changes to your handler.
