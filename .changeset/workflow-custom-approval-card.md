---
"chat": minor
"@chat-adapter/slack": minor
---

Allow `requestApproval()` in `chat/workflow` to take a custom `CardElement`, persist verified `value` and `values` on callback receipts, and extract Slack `block_actions` `state.values` into `ActionEvent.values`.

- `requestApproval()`, `buildApprovalCard()`, and `buildResolvedCard()` now accept `CustomApprovalCardOptions` / `CustomRequestApprovalOptions` (`{ card: CardElement | ChatElement }`) while preserving the existing `ApprovalCardOptions` and `RequestApprovalOptions` interfaces unchanged.
- If `card` already contains `Button` elements with `id: "approve"` or `id: "deny"`, `buildApprovalCard()` wires their `callbackUrl` to the workflow webhook in place without mutating the input card (rejecting `actionType: "modal"` and duplicate approve/deny IDs in the same `Actions` row); otherwise it adds the default Approve and Deny buttons (merging into a trailing input-only `Actions` row so Teams does not inject an extra Submit button). `buildResolvedCard()` preserves display blocks and `LinkButton` elements while stripping buttons, selects, radio selects, text inputs, and empty sections before appending the outcome line.
- `CallbackReceipt` now stores the clicked button's original `value` and verified card input `values`, and `ApprovalResult` exposes `value?: string` and `values?: Record<string, string>` read exclusively from that server-side receipt.
- `SlackAdapter.handleBlockActions()` now flattens populated `payload.state.values` (`static_select`, `radio_buttons`, `plain_text_input`, `datepicker`) into `ActionEvent.values`, omitting unset controls and ambiguous `action_id`s duplicated across blocks, and `parseSlackWebhookBody()` exposes `values` on `block_actions` payloads.
