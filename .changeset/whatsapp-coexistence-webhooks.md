---
"@chat-adapter/whatsapp": minor
---

Pass the WhatsApp Business app (Coexistence) webhook fields `smb_message_echoes`, `history`, and `smb_app_state_sync`, plus `account_update` and any other unhandled field, to new `onMessageEcho`, `onHistory`, `onHistoryMedia`, `onAppStateSync`, `onAccountUpdate`, and `onUnhandledChange` callbacks after signature verification. Message echoes and history messages are never dispatched to chat handlers.
