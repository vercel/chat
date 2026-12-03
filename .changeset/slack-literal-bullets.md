---
"@chat-adapter/slack": patch
---

Keep `•` (U+2022) in Slack `markdown_text` messages and native streams. Slack shows the character as `-`, so the adapter now sends it as `&#8226;` outside code. A `•` that starts a line is left as it is, so it still renders as a list item. Slack shows entities literally inside code, so a `•` that may be in code (a code span, also one across lines, a fenced block, also inside a list item or blockquote, or an indented line) is left as it is and still renders as `-`.
