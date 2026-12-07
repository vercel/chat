---
"@chat-adapter/instagram": patch
---

Keep link destinations in text sent to Instagram. A Markdown link such as `[the docs](https://x.dev)` is now sent as `the docs (https://x.dev)` instead of `the docs`, in messages and in the plain-text fallback for cards. A link whose text is its own address, such as a bare URL, an autolink, a `www.` address, or an email address, is still sent once as written. A link with no text is sent as its URL.
