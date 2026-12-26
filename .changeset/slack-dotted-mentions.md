---
"@chat-adapter/shared": patch
"@chat-adapter/slack": patch
---

Fix bare Slack mentions of names that contain `.` or `-`. `@jane.doe` now resolves as one name instead of becoming `<@jane>.doe`. A name that does not resolve to a user ID stays as `@name` text, because Slack renders `<@…>` only for IDs. When the full name is unknown, the adapter also tries the name before a `.` or `-` suffix, so `@jane-san` still mentions `jane`.
