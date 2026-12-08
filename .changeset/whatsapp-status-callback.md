---
"@chat-adapter/whatsapp": minor
---

Add an `onStatus` option to the WhatsApp adapter. It receives each status update (sent, delivered, read, played, or failed) from the webhook after signature verification, along with a context that carries the ID of the business phone number that sent the message. The `WhatsAppStatus`, `WhatsAppStatusError`, and `WhatsAppStatusContext` types are exported, and `WhatsAppStatus` includes the `errors` Meta sets on failed statuses.
