---
"chat": minor
"@chat-adapter/slack": minor
---

Add `visibleTo` support to `@chat-adapter/slack/blocks`, enforce Slack's 10-user `visible_to_user_ids` limit fail-closed in Slack converters, and wire `requestApproval()` `approvers` to `visibleTo` on Approve and Deny buttons.

- `@chat-adapter/slack/blocks` (`SlackButtonElement`, `SlackLinkButtonElement`, `cardToSlackBlocks`) now accepts `visibleTo?: string[]` and emits Slack's `visible_to_user_ids`, matching `@chat-adapter/slack`'s main card converter.
- Both `@chat-adapter/slack` card converters (`cardToBlockKit` and `cardToSlackBlocks`) deduplicate `visibleTo` user IDs and throw a `ValidationError` / `SlackBlockError` when more than 10 unique IDs are given, matching Slack's 10-item `visible_to_user_ids` cap fail-closed rather than silently showing restricted buttons to everyone.
- `buildApprovalCard()` (via the new `BuildApprovalCardOptions` interface) and `requestApproval()` in `chat/workflow` set deduplicated `visibleTo` on the Approve and Deny buttons when 1 to 10 unique `approvers` are provided (omitting `visibleTo` above 10 so Slack still posts the card while `requestApproval()` enforces the full allowlist server-side). `requestApproval()` also snapshots `approvers` at request start so button visibility and click authorization cannot diverge.
