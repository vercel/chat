---
"chat": minor
"@chat-adapter/slack": minor
---

Add `visibleTo` support to `@chat-adapter/slack/blocks`, handle Slack's 10-user `visible_to_user_ids` limit, and wire `requestApproval()` `approvers` to `visibleTo` on Approve and Deny buttons.

- `@chat-adapter/slack/blocks` (`SlackButtonElement`, `SlackLinkButtonElement`, `cardToSlackBlocks`) now accepts `visibleTo?: string[]` and emits Slack's `visible_to_user_ids`, matching `@chat-adapter/slack`'s main card converter.
- Both `@chat-adapter/slack` card converters (`cardToBlockKit` and `cardToSlackBlocks`) now deduplicate `visibleTo` user IDs and omit `visible_to_user_ids` when more than 10 unique IDs are given, avoiding Slack's undocumented 10-item `invalid_blocks` error without silently hiding buttons from later users.
- `buildApprovalCard()` (via the new `BuildApprovalCardOptions` interface) and `requestApproval()` in `chat/workflow` now set deduplicated `visibleTo` on the Approve and Deny buttons when `approvers` is provided. `requestApproval()` also snapshots `approvers` at request start so button visibility and click authorization cannot diverge, and throws early if an explicit empty `approvers: []` array is passed.
