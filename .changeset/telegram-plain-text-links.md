---
"@chat-adapter/telegram": patch
---

Keep link destinations in the plain-text message that Telegram receives when it rejects MarkdownV2 with "can't parse entities". A Markdown link such as `[the docs](https://x.dev)` is now resent as `the docs (https://x.dev)` instead of `the docs`, for `{ markdown }` and `{ ast }` posts, replies, edits, media captions, and streams (both plain drafts and the final message). Reference-style links are resent the same way, and an image such as `![logo](https://x.dev/a.png)` is resent as `logo (https://x.dev/a.png)`. A link whose text is its own address, such as a bare URL or an autolink, is written once, and a link with no text is written as its URL. A relative, fragment, or `data:` destination is left out, because it can't be opened from a chat.

When plain text is longer than a Telegram limit and the cut would land inside a URL that follows other text, the whole URL is now left out instead of being sent shortened.
