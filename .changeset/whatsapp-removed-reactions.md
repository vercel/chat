---
"@chat-adapter/whatsapp": patch
---

Report a removed WhatsApp reaction to `onReaction` with `added: false` and an empty `rawEmoji`. Meta omits `emoji` from the webhook when a user removes a reaction, and the adapter treated the missing field as an added reaction. The `reaction.emoji` field on raw WhatsApp messages is now typed as optional.

Normalize the emoji on WhatsApp reactions so handlers filtered by name run. Previously, `onReaction(["thumbs_up"], handler)` never matched a 👍 because `event.emoji.name` held the Unicode character. Filters that use the Unicode character still match. To compare against that character in a handler, use `event.rawEmoji`.
