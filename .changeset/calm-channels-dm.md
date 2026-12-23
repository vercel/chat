---
"chat": patch
---

Set `isDM` on the channel passed to slash command handlers and returned by `chat.channel()`, using the adapter's `isDM` check. Both previously always reported `false`, even in direct messages.
