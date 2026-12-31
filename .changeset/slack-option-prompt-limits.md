---
"@chat-adapter/slack": patch
---

Shorten modal select option labels and descriptions to Slack's 75-character limit, which stops Slack from rejecting the modal. `setSuggestedPrompts()` now sends at most four prompts and logs a warning when it drops any.
