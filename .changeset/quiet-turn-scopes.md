---
"chat": minor
---

Adapters can register a running turn with `addCancellationScope` and stop related turns across conversations with `abortScope`. Handlers keep using `thread.signal`. A delayed stop leaves turns that started after the event running.
