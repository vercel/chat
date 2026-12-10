---
"@chat-adapter/teams": minor
---

feat(teams): render Actions in place when content follows them

An Adaptive Card has one action bar, below the whole body, and the Teams adapter used to put every `Button` and `LinkButton` there, wherever its `Actions` sat in the card. A row of buttons under each item in a list ended up as one row at the bottom, detached from the items. Once body content follows a button anywhere in the card, every `Actions` on it now renders in place as an Adaptive Card `ActionSet`, the way Slack places an actions block. A card whose buttons all come after its other content keeps the action bar, so its output doesn't change. Selects and radio groups still render in the body, followed by their group's buttons, and a button in an `ActionSet` submits the same `actionId`, `value`, and card inputs as before.

A card now gets at most one auto-injected **Submit** button, in the action bar. Every `Action.Submit` sends every input on the card, so the extra buttons that used to appear for each `Actions` group of inputs without a button sent the same data and fired the same `onAction` calls. The `@chat-adapter/teams/cards` subpath applies the same rules, and a `Section` with nothing left to render there no longer emits an empty `Container`, matching the full adapter.
