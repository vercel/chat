---
"@chat-adapter/x": patch
---

Limit the X adapter's in-memory history to the newest 100 messages per thread and about 64 MB overall. The adapter remembers reply targets for the 1,000 most recently active conversations and removes cached posts and DMs when X confirms deletion.
