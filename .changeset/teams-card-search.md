---
"@chat-adapter/teams": minor
---

Add support for Microsoft Teams Adaptive Card dynamic typeahead search invokes (`application/search` / `card.search`) and `<ExternalSelect>` in Teams modals.

Incoming `application/search` invokes run through the verified webhook pipeline, cache user context, and dispatch to `bot.onOptionsLoad` with `value.dataset` as `actionId`, `value.queryText` as `query`, and the full Teams activity as `raw`. Returned `SelectOptionElement[]` or `OptionsLoadGroup[]` entries are mapped to Microsoft's synchronous `SearchInvokeResponse` (option groups are flattened in order, a repeated `value` is listed once, and the response holds at most `queryOptions.top` results, capped at 100). The adapter answers a verified invoke with an HTTP 200 response. `results` is empty when no matching handler returns options, the matching handlers take longer than 2.5 seconds in total, or the invoke has no `dataset`.

In modals (`modals.ts` and `@chat-adapter/teams/modals`), `<ExternalSelect>` now renders as an `Input.ChoiceSet` with `style: "filtered"` and `choices.data` (`Data.Query`) targeting `select.id`, including `initialOption` as an initial choice and value when set. `parseTeamsWebhookBody` from `@chat-adapter/teams/webhook` returns the new `card_search` kind with `dataset`, `queryText`, `top`, and `skip`.
