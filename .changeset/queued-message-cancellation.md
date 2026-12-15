---
"chat": patch
---

Adapters can implement `getMessageCancellationScope(message)` to tell Chat which stop target a message belongs to. Chat then drops a message that was stopped while it waited in a `queue`, `debounce`, or `burst` queue before it chooses the queued message to dispatch, so a cancelled message can't displace one that should run or appear in `context.skipped`. If a scope stop cancels the chosen message before its handlers run, Chat dispatches the newest message that can still run. A direct `abortTurn` ends the batch without starting a skipped message. `abortScope` takes an optional lifetime for the stop, which defaults to one hour.

With `debounce`, a message carried over from an earlier window is checked for expiry again before it is dispatched, and it is no longer lost when the messages that superseded it can't run. The `message-dequeued` log now includes `skippedCount` and `totalSinceLastHandler` for `debounce`, as it does for `queue` and `burst`.
