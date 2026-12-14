---
"chat": minor
"@chat-adapter/state-memory": minor
"@chat-adapter/state-redis": minor
"@chat-adapter/state-ioredis": minor
"@chat-adapter/state-pg": minor
---

Adapters can register a running turn with `addCancellationScope` and stop related turns across conversations with `abortScope`. Handlers keep using `thread.signal`. A delayed stop leaves turns that started after the event running. State adapters gain an optional atomic `setMax` method for monotonic numeric updates.
