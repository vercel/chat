---
"@chat-adapter/gchat": patch
"chat": patch
---

Google Chat's `parseMessage()` now returns the same thread ID as `onDirectMessage`. Pub/Sub events and message history also use that ID when the adapter can identify the DM, so you can look up the conversation's state by thread ID.
