---
"chat": minor
"@chat-adapter/slack": minor
"@chat-adapter/teams": patch
---

Allow `requestApproval()` in `chat/workflow` to take a custom `CardElement`, persist verified `value` and `values` on callback receipts, extract Slack `block_actions` `state.values` into `ActionEvent.values`, and avoid stray Teams auto-submit buttons when a card already has submit buttons.

- `requestApproval()`, `buildApprovalCard()`, and `buildResolvedCard()` now accept `CustomApprovalCardOptions` / `CustomRequestApprovalOptions` (`{ card: CardElement | ChatElement }`) while preserving the existing `ApprovalCardOptions` and `RequestApprovalOptions` interfaces unchanged.
- If `card` already contains `Button` elements with `id: "approve"` or `id: "deny"`, `buildApprovalCard()` wires their `callbackUrl` to the workflow webhook in place without mutating the input card (rejecting `actionType: "modal"` and duplicate approve/deny IDs in the same `Actions` row); otherwise it appends the default Approve and Deny buttons. `buildResolvedCard()` preserves display blocks and `LinkButton` elements while stripping buttons, selects, radio selects, text inputs, and empty sections before appending the outcome line.
- `CallbackReceipt` now stores the clicked button's original `value` and verified card input `values`, and `ApprovalResult` exposes `value?: string` and `values?: Record<string, string>` read exclusively from that server-side receipt.
- `SlackAdapter.handleBlockActions()` now flattens populated `payload.state.values` (`static_select`, `radio_buttons`, `plain_text_input`, `datepicker`) into `ActionEvent.values`, omitting unset controls and ambiguous `action_id`s duplicated across blocks, and `parseSlackWebhookBody()` exposes `values` on `block_actions` payloads.
- `@chat-adapter/teams` (`cardToAdaptiveCard` and `@chat-adapter/teams/cards`) now checks for submit buttons card-wide before injecting an `__auto_submit` Submit button, preventing a stray Submit button when a `Select` or `RadioSelect` sits in a separate `Actions` row from the card's buttons.
