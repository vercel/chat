---
"@chat-adapter/teams": patch
---

Read Teams DM and group chat history oldest first with `thread.allMessages`, `thread.getParticipants()`, or `direction: "forward"`. Microsoft Graph rejected these requests because it lists chat messages newest first only. A `limit` above 50 no longer fails in chats: `fetchMessages` and `fetchChannelMessages` send several Graph requests, and `listThreads` returns 50 threads with a cursor for the rest.
