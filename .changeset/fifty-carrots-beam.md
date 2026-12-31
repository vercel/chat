---
"chat": minor
"@chat-adapter/slack": minor
"@chat-adapter/teams": minor
"@chat-adapter/gchat": minor
"@chat-adapter/x": patch
"@chat-adapter/tests": minor
---

Add optional stack, columns, and carousel layout hints to sections, including JSX and React conversion. Slack, Teams, and Google Chat render eligible groups natively; unsupported groups retain the existing vertical rendering. Preserve nested controls and callback data in native layouts and fallbacks.

Render nested inline links once in XChat fallback text. Export a shared section-layout test fixture from the adapter test kit.
