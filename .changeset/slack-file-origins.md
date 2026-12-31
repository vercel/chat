---
"@chat-adapter/slack": patch
"chat": patch
---

Distinguish Slack-hosted files from remote files when downloading attachments, including after restoring a saved message. For messages queued before the update, the adapter uses the original Slack file metadata when available.
