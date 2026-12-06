---
"@chat-adapter/state-pg": minor
---

Add `PostgresStateAdapter.cleanup()`, which deletes expired rows from the locks, cache, lists, and queues tables in bounded batches and returns how many rows it deleted. Call it from a scheduled job so rows for keys that are never read again, such as per-message deduplication keys, no longer stay in `chat_state_cache` indefinitely.
