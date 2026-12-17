---
"chat": patch
---

Preserve the original send time and report the latest edit time on messages returned by `edit()`. Ignore empty AI SDK and AG-UI text deltas when separating streamed paragraphs. Stop automatic pagination after an adapter returns the same cursor it received.
