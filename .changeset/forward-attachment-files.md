---
"chat": minor
"create-chat-sdk": patch
---

Use `bot.getWebhook(platform)` to look up a webhook handler from a route parameter. It returns `undefined` for unregistered keys. New Next.js, Nuxt, and TanStack Start projects use this lookup in their webhook routes.

Use `await attachmentToFile(attachment)` to send an incoming attachment through `files`. It uses the available bytes or calls `fetchData()` without fetching the URL directly.
