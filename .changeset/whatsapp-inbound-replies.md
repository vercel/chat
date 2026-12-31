---
"@chat-adapter/whatsapp": patch
---

Preserve incoming video captions in `message.text`. For button replies, list selections, and template quick replies, `event.messageId` now identifies the original WhatsApp message when the webhook includes `context.id`.
