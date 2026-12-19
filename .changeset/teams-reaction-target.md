---
"@chat-adapter/teams": patch
---

Report the reacted-to reply in `event.messageId` without changing the Teams thread. The webhook parser and SDK now fall back to the conversation root when Teams omits `replyToId`.
