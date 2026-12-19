---
"@chat-adapter/web": patch
---

Preserve the order of interleaved text posts in the browser. Preserve React chat state when `id` is `undefined` with `@ai-sdk/react` v3. Reject empty conversation IDs with HTTP 400 for both AI SDK and AG-UI requests. Omit the ID to generate one.
