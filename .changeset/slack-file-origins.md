---
"@chat-adapter/slack": patch
---

Distinguish Slack-hosted files from remote files when downloading attachments, including after restoring a saved message. Fetch the message again if an older saved attachment needs a bot token.
