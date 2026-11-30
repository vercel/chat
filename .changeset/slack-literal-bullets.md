---
"@chat-adapter/slack": patch
---

Keep `•` (U+2022) in Slack `markdown_text` messages and native streams. Slack shows the character as `-`, so the adapter now sends it as `&#8226;` outside code. A `•` that starts a line is left as it is, so it still renders as a list item. Inside inline code and code blocks Slack shows entities literally, so a `•` there still renders as `-`.
