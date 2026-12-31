---
"@chat-adapter/messenger": patch
"@chat-adapter/twilio": patch
"@chat-adapter/shared": patch
---

Send text such as `snake_case` and `3 * 4` without extra backslashes in Twilio and Messenger messages. Hard breaks become newlines, and bare URLs, `www.` addresses, and email addresses appear without Markdown link syntax. Bold text and labeled links keep their Markdown formatting.
