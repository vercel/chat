---
"@chat-adapter/slack": patch
---

Honor `fallbackText` when posting, editing, or scheduling Slack cards, including ephemeral messages. The adapter still generates text from the card when `fallbackText` is empty or omitted.
