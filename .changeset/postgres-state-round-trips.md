---
"@chat-adapter/state-pg": patch
---

Use the PostgreSQL clock to set lock expiration so that clock skew between the application and database doesn't change the lock duration. Reduce `get()` for missing keys and `dequeue()` from two database round trips to one. Both operations still remove expired entries.
