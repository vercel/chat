---
"@chat-adapter/linear": minor
"chat": minor
"@chat-adapter/catalog": patch
---

Handle reactions on Linear issue comments with `onReaction`, and remove the bot's own reactions with `removeReaction`. To receive reactions, enable **Emoji reactions** in your Linear webhook settings.

`addReaction` now succeeds if the bot already added the reaction, and accepts SDK names, Unicode emoji, and Linear names in colons, such as `:tada:`.

Adapters can pass `claim` to `chat.processReaction()` to check for duplicate deliveries right before handlers run.
