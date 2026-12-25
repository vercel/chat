---
"@chat-adapter/telegram": patch
---

Keep the blank line between paragraphs, lists, and other blocks inside a block quote when the adapter sends MarkdownV2. Previously, two quoted paragraphs in a file caption, a card, or a message sent without rich message support looked the same as one paragraph with a line break.
