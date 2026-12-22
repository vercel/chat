---
"chat": minor
---

Use `include` and `exclude` with `createChatTools` or `createTanStackTools` to filter tools by name. `include` narrows the selected presets, and `exclude` removes tools even when they appear in `include`.

Pass `includeAttachments: false` to `toAiMessages` or `toTanStackMessages` to keep text and links without downloading attachments.
