---
"@chat-adapter/linear": patch
---

Fix Linear agent session streams that dropped the start of a reply when a task update followed a Markdown table. Tables sent before a task update now appear as tables instead of inside an unclosed code block.
