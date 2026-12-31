---
"chat": patch
---

Fix `thread.isSubscribed()` returning `true` after `await thread.unsubscribe()` in a subscribed handler. On adapters that persist history in the SDK, `chat.channel(id)` now shares cached reads and posts with `thread.channel`, and `history.thread.list()` returns no cached messages for `limit: 0`.
