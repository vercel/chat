---
"@chat-adapter/notion": patch
---

Preserve image, audio, and video types on incoming Notion comments. Use the comment's display name when the creator's name is missing. Fetch up to 100 comments per request when reading recent history so small limits require fewer requests on busy pages.
