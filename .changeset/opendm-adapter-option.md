---
"chat": minor
"@chat-adapter/twilio": minor
---

`chat.openDM()` and `chat.getUser()` take an `{ adapter }` option that names the adapter to use (its registered key, or its `name` when only one adapter has it), skipping inference from the user ID. Adapters can also claim user IDs with an optional `ownsUserId()` method. An ID that matches more than one registered adapter, by a claim or a built-in format, throws `AMBIGUOUS_USER_ID` and points to the option; a name shared by several adapters throws `AMBIGUOUS_ADAPTER`. The Twilio adapter claims E.164 phone numbers, plain or with its `whatsapp:` or `rcs:` prefix, so `chat.openDM("+14155550123")` now works.
