---
"@chat-adapter/slack": patch
---

Keep literal `*` and `~` characters inside words in incoming Slack messages. Text such as `width*height and cost*count` now stays as typed in `message.text` and `message.formatted`. Previously, the adapter read the two operators as bold markers and removed them. `slackMrkdwnToMarkdown` now converts `*bold*` and `~strike~` only when no letter or digit touches the markers from outside.
