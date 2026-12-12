---
"@chat-adapter/catalog": minor
"create-chat-sdk": minor
---

Expose Vercel Connect setup through `CatalogAdapter.vercelConnect`. `create-chat-sdk` now reads this metadata to configure supported adapters. Use `--adapter resend --connect` to scaffold a Resend bot with managed credentials and forwarded webhooks. Set `RESEND_CONNECTOR` and replace the generated `fromAddress` with a verified sender address.
