---
"@chat-adapter/teams": minor
---

Add support for Microsoft Teams Adaptive Card dynamic typeahead search invokes (`application/search` / `card.search`) and `<ExternalSelect>` in Teams modals.

Incoming `application/search` invokes run through the verified webhook pipeline, cache user context, and dispatch to `bot.onOptionsLoad` with `value.dataset` as `actionId`, `value.queryText` as `query`, and the full Teams activity as `raw`. Returned `SelectOptionElement[]` or `OptionsLoadGroup[]` entries are mapped to Microsoft's synchronous `SearchInvokeResponse` (option groups are flattened in order). When no handler matches or a handler throws, the adapter logs the error and returns an HTTP 200 response with empty `results`.

In modals (`modals.ts` and `@chat-adapter/teams/modals`), `<ExternalSelect>` now renders as an `Input.ChoiceSet` with `style: "filtered"` and `choices.data` (`Data.Query`) targeting `select.id`, including `initialOption` as an initial choice and value when set. `parseTeamsWebhookBody` from `@chat-adapter/teams/webhook` returns the new `card_search` kind with `dataset`, `queryText`, `top`, and `skip`.
