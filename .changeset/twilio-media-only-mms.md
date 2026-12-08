---
"@chat-adapter/twilio": patch
---

Deliver inbound messages that have media or a shared location but no text. Twilio sends inbound messages with `SmsStatus=received`, so an MMS picture without a caption, or a WhatsApp location, arrived with a status and an empty `Body`. The adapter treated these as delivery status callbacks and dropped them.

A request is now a status callback when its `MessageStatus` or `SmsStatus` is anything other than `received` or `receiving`, whatever else it carries. A button tap that has `SmsStatus=received` and no `Body` now reaches `onAction`. An inbound request with no text, media URL, location, or button payload is parsed as `kind: "unsupported"` instead of `kind: "status"`, including a request whose `NumMedia` is above `0` but has no `MediaUrl`. The adapter logs status callbacks and ignored requests at debug level.
