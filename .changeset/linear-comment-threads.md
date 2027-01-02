---
"@chat-adapter/linear": minor
"@chat-adapter/catalog": patch
---

Start a comment thread on a Linear issue with `bot.channel("linear:{issue}").post()`, and list an issue's threads with `channel.threads()` or `bot.history.channel.listThreads()`, most recently active first.

Posting or streaming a top-level comment now returns the new thread's ID, `linear:{issueUUID}:c:{commentId}`, instead of the issue's ID. Posting to the returned ID replies in that thread. To start another thread, post to the issue again. If you scope AI tools to an issue, use its UUID instead of a key such as `ENG-123`, because the returned ID contains the UUID.

`bot.channel()` now needs an issue ID to post on Linear. To post in a comment thread or agent session, use `bot.thread()`.

When you read messages, a comment from someone outside Linear, such as in a synced Slack thread, now has that person as its author instead of the integration.
