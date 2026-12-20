---
"chat": patch
---

Retry chat initialization after a transient adapter `initialize()` failure instead of replaying the cached rejected promise. The next `initialize()` or webhook call reconnects the state adapter only if needed and reinitializes only adapters that have not finished initializing, while the failed attempt still rejects with its original error.
