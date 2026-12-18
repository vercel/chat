---
"@chat-adapter/discord": patch
---

Fix Discord message edits that left the previous card's embed and buttons visible after replacing it with text. Editing a card to remove its actions now also removes the buttons and selects.
