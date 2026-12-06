---
"@chat-adapter/whatsapp": minor
---

Add an `onStatus` option to the WhatsApp adapter. It receives each sent, delivered, read, and failed status update from the webhook after signature verification, and `WhatsAppStatus` now includes the `errors` Meta sets on failed statuses.
