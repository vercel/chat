---
"@chat-adapter/instagram": patch
---

Keep link destinations in text sent to Instagram. A Markdown link such as `[the docs](https://x.dev)` is now sent as `the docs (https://x.dev)` instead of `the docs`, in messages and in the plain-text fallback for cards. Reference-style links are sent the same way, and an image such as `![logo](https://x.dev/a.png)` is sent as `logo (https://x.dev/a.png)`. A link whose text is its own address, such as a bare URL, an autolink, a `www.` address, or an email address, is sent once. A link with no text is sent as its URL. A relative, fragment, or `data:` destination is left out, because it can't be opened from a direct message.

The title and subtitle of a generic template are now rendered as plain text the same way, instead of showing raw Markdown. When text is longer than an Instagram limit and the cut would land inside a URL that follows other text, the whole URL is left out instead of being sent shortened.
