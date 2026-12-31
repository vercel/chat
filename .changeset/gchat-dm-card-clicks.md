---
"@chat-adapter/gchat": patch
---

Google Chat card clicks in direct messages now use the same `:dm` thread ID as incoming messages. Action handlers can read the conversation's state and subscriptions. If you stored state under the previous card-specific thread ID, move it to the DM thread ID.
