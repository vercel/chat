---
"chat": patch
---

Keep a code block intact when it directly follows a table in `StreamingMarkdownRenderer.getCommittableText()`. Previously, the renderer missed the opening fence of the code block, so a table inside it got a second pair of fences and the block closed early.
