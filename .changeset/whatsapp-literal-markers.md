---
"@chat-adapter/whatsapp": patch
---

Keep literal `*` and `~` characters in `message.formatted` for incoming WhatsApp messages. Text such as `5 * 3 and 4 * 2` and `width*height and cost*count` now stays as typed, and so do links and inline code that contain either character. The adapter converts `*bold*` and `~strike~` only when the markers touch the text they wrap and no letter or digit touches them from outside.
