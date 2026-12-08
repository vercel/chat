---
"@chat-adapter/state-pg": minor
---

Add `PostgresStateAdapter.cleanup()`, which deletes expired rows from the locks, cache, lists, and queues tables in bounded batches and returns how many rows it deleted. It waits at most 100 milliseconds for a locked row and then skips that table for the call. Call it from a scheduled job so rows for keys that are never read again, such as per-message deduplication keys, no longer stay in `chat_state_cache` indefinitely.

`appendToList()` now renews the TTL only on list entries that have not expired. An append with `ttlMs` used to make the expired entries of that list readable again. An expired list now starts over with the new entry, as it does with the Redis and memory state adapters.
