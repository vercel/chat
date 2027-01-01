---
"@chat-adapter/slack": patch
---

The Slack adapter now throws a `ValidationError` before sending a modal if a static `Select` has more than 100 options. It shortens static `Select` placeholders in modals to at most 150 UTF-16 code units, including the ellipsis.
