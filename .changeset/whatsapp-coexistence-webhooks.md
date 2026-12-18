---
"@chat-adapter/whatsapp": minor
---

Pass the WhatsApp Business app (Coexistence) webhook fields `smb_message_echoes`, `history`, and `smb_app_state_sync`, plus `account_update`, to new `onMessageEcho`, `onHistory`, `onHistoryMedia`, `onAppStateSync`, and `onAccountUpdate` callbacks after signature verification. Any other field, and a typed field whose callback isn't set, goes to the new `onUnhandledChange` callback with Meta's raw value. Message echoes and history messages are never dispatched to chat handlers.
