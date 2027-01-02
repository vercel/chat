---
"@chat-adapter/linear": minor
"@chat-adapter/catalog": patch
---

List a Linear issue's comment threads with `channel.threads()` or `bot.history.channel.listThreads()`, most recently active first. Use a listed thread's ID to subscribe to it or reply in it.

When you read messages, a comment from someone outside Linear, such as in a synced Slack thread, now has that person as its author instead of the integration. Authors without an email, which includes Slack bots, still have `isBot: true`.
