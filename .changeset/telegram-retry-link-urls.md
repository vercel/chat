---
"@chat-adapter/telegram": patch
"@chat-adapter/shared": patch
"@chat-adapter/instagram": patch
---

Keep link and image URLs when Telegram rejects MarkdownV2 and the adapter retries in plain text. Posts, replies, edits, media captions, streaming drafts, and final messages now use the same `label (url)` format as Instagram.
