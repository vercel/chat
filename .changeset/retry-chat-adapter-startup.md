---
"chat": patch
---

Retry failed adapters on the next webhook or `initialize()` call without restarting adapters that already initialized. You no longer need to call `shutdown()` or restart the process after a temporary adapter failure.
