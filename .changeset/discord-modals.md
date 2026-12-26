---
"@chat-adapter/discord": minor
"@chat-adapter/catalog": patch
---

Support modals in the Discord adapter. A button with `actionType="modal"` received through HTTP interactions can open a modal with `event.openModal()`, and submissions reach `onModalSubmit`. Modals support `TextInput` and `Select`. An action ID of `__m` with a value is now reserved.
