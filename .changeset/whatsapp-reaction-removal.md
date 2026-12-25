---
"@chat-adapter/whatsapp": patch
---

Report WhatsApp reaction removals correctly: Meta omits the emoji field when a reaction is removed, and the adapter now treats a missing or empty emoji as `added: false` with `rawEmoji: ""` instead of reporting an addition.
