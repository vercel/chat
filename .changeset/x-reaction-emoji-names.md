---
"@chat-adapter/x": patch
---

Normalize the emoji on XChat reactions so handlers filtered by name run. Previously, `onReaction(["thumbs_up"], handler)` never matched a 👍 because `event.emoji.name` held the Unicode character. Filters that use the Unicode character still match. To compare against that character in a handler, use `event.rawEmoji`.
