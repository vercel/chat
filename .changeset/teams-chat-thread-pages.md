---
"@chat-adapter/teams": patch
---

Return a cursor from `listThreads` in Teams group chats and DMs when Microsoft Graph has another page. `channel.threads()` previously stopped after the first page and left out older messages.
