---
"@chat-adapter/shared": patch
"@chat-adapter/slack": patch
---

Fix bare Slack mentions of names that contain `.` or `-`. `@jane.doe` now resolves as one name instead of becoming `<@jane>.doe`. A name that does not resolve to a user ID stays as `@name` text, because Slack renders `<@…>` only for IDs. Only an exact name match is mentioned, so `@jane-san` stays as text when only `jane` is known. A user ID keeps its suffix outside the mention: `@U123-san` becomes `<@U123>-san`. Streamed replies now mention bare user IDs too.
