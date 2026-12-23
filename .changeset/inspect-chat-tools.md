---
"chat": minor
---

Use `listChatTools` from `chat/ai` or `chat/ai/tanstack` to preview tool names and approval defaults without creating a `Chat` instance.

The `reader` and `moderator` presets now include `isThreadSubscribed`. It checks whether the bot follows a thread without changing the subscription. You can also import the standalone tool factory from `chat/ai`.
