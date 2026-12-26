---
"chat": minor
---

Use `bot.onSubscribedMessage({ filter: mentionsBot }, handler)` to catch mentions in the latest message or any message in `context.skipped`. Call `message.toMarkdown()` to render the message's formatted content as Markdown.

Import the `WebhookHandler` type from `chat` to type a webhook wrapper, or use `POSTABLE_OBJECT` as the `$$typeof` value of a custom `PostableObject`.
