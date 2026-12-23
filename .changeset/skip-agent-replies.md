---
"chat": minor
---

Use `createSkipReply()` from `chat/ai` or `chat/ai/tanstack` to let a model finish a turn without sending a reply. Register the `skipReply` tool and its loop hook for each run, then call `reply.post(thread, result)` to send only the replies the model hasn't skipped. Existing tool presets are unchanged.
