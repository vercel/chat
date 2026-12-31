---
"@chat-adapter/github": patch
"@chat-adapter/shared": patch
---

Fix `onNewMention` firing when a GitHub issue or pull request comment mentions the bot only in inline code, code blocks, block quotes, or raw HTML. Mentions in the rest of the comment still count.
