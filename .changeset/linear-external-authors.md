---
"@chat-adapter/linear": minor
---

In `comments` mode, handlers now receive comments from people without a Linear account, such as replies in a synced Slack thread. The adapter used to ignore them. `onMessageUpdated` now fires for their edits, and `onMessageDeleted` includes their previous message. To keep ignoring people outside your workspace, check `message.author.userId` against the users you allow.

Comments whose outside author has no email are still ignored, because Linear sends messages from Slack bots that way.
