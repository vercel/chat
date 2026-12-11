---
"@chat-adapter/web": minor
"@chat-adapter/catalog": patch
"chat": patch
---

Stream posted and edited Chat SDK cards as `data-card` parts in `@chat-adapter/web` and add verified same-request interactive card actions.

- `WebAdapter.postMessage()` and `WebAdapter.editMessage()` now emit `data-card` events (`WebCardData = CardElement`) keyed by message ID when passed a `CardElement` or `{ card, fallbackText }`. With `protocol: "ag-ui"`, cards arrive as `CUSTOM` events named `"card"` with `value: { id, card }`. Note: `{ card, fallbackText }` now streams as a `data-card` part instead of a plain text part (`fallbackText` still populates `SentMessage.text` and persisted thread history).
- `WebAdapter.editMessage()` supports replacing cards during the active request for the matching thread; non-card edits continue to throw `NotImplementedError`, and writes to a different thread or after the request closes throw an error.
- `WebDataParts` gains `card: WebCardData`, so `useChat<WebUIMessage>()` narrows `part.type === "data-card"` to `CardElement`.
- Before emitting a card, the adapter filters `visibleTo` buttons for the resolved user ID, removes empty `Actions` rows left by that filter, strips `visibleTo` and raw `callbackUrl` fields, and stores the card's enabled button actions, select options, and input IDs in the state adapter for 7 days.
- `WebAdapter.handleWebhook()` now accepts `application/json` `{ type: "action", conversationId, messageId, actionId, value?, values?, runId? }` requests authenticated by `getUser` and verified against the stored card controls (including `Select` and `RadioSelect` option values in `values`, rejecting unknown, forged, disabled, or hidden controls with HTTP 403 and non-JSON MIME types with HTTP 415). Verified actions dispatch to `chat.processAction()` inside an SSE stream so `onAction` handlers can edit the card in place and post follow-up replies, and tokenized `callbackUrl` buttons fire their server-side callback POST during the request.
- `@chat-adapter/web/react`, `@chat-adapter/web/vue`, and `@chat-adapter/web/svelte` expose `sendAction` (serialized against `sendMessage` and `regenerate`), reactive `isActionPending`, and `sendWebAction` to post card actions and apply in-place `data-card` updates and streamed replies onto `messages`.
- `Chat.handleActionEvent()` debug logs now record `userId` instead of `userName` to avoid logging display names on incoming actions.
- Update `@chat-adapter/catalog` capabilities for `@chat-adapter/web` to reflect client-rendered `data-card` support and card-only in-request `editMessage`.
