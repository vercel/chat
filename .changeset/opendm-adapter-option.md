---
"chat": minor
---

`chat.openDM()` and `chat.getUser()` take an `{ adapter }` option that skips inference from the user ID: a registered adapter key, or the adapter instance itself. In a handler, `{ adapter: thread.adapter }` uses the same account that received the message, even when two registered adapters share a `name`. A key that isn't registered, or an instance registered with another `Chat`, throws `ADAPTER_NOT_FOUND`. Without the option, inference is unchanged; its `AMBIGUOUS_USER_ID` and `UNKNOWN_USER_ID_FORMAT` errors now point to the option.
