---
"@chat-adapter/whatsapp": patch
---

Fix Markdown links and multi-paragraph block quotes in WhatsApp messages. `[Open draft](https://example.com/?a=1&b=2)` is now sent as `Open draft: https://example.com/?a=1&b=2` instead of raw Markdown with a backslash in the URL, and bare URLs, `www.` addresses, and email addresses are sent as written. The blank line between quoted paragraphs no longer shows a stray `>`.
