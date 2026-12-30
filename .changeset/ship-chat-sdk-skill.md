---
"chat": patch
"@chat-adapter/shared": patch
"@chat-adapter/tests": patch
"create-chat-sdk": patch
---

Ship the `chat-sdk` agent skill with `chat`, `@chat-adapter/shared`, and `@chat-adapter/tests` so pnpm can discover it in direct dependencies. The skill now includes guidance on building and testing platform adapters.
