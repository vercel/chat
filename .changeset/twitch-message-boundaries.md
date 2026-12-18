---
"@chat-adapter/twitch": patch
---

Keep the last word when it fits exactly before the ellipsis in Twitch chat and whispers. Collapse standalone carriage returns into spaces, identify the bot account in `getUser()`, and use `Retry-After` when a 429 response lacks a valid `Ratelimit-Reset` header.
