---
"@chat-adapter/twilio": patch
---

Deliver inbound messages that have media or a shared location but no text. Twilio sends every inbound message with `SmsStatus=received`, so an MMS picture without a caption, or a WhatsApp location, arrived with a status and an empty `Body`. The adapter treated these as delivery status callbacks and dropped them. A request is now a status callback only when it has no `Body`, no media, and no location.
