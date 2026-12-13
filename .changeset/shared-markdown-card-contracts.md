---
"@chat-adapter/tests": minor
---

Add `markdownCardContract` and `plainTextCardContract` for testing card renderers. Use `markdownConverterContract` to test Markdown parsing and rendering, or `markdownParserContract` to test parsing alone.

Use `inboundMarkdownContract` to check that an adapter parses ordinary Markdown once and skips parsing over its length limit. `inboundMarkdownSample`, `markdownFallbackCases`, and the `toBeMarkdownFallback` matcher also work in adapter-specific tests.
