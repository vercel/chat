---
"@chat-adapter/tests": patch
---

Fix `toHavePosted`, `toHaveEdited`, and `toHavePostedToChannel` so you can reuse global and sticky regular expressions without changing `lastIndex`. When the text doesn't match, the error now shows the message text for the requested target.
