---
"chat": minor
"@chat-adapter/teams": minor
---

feat(cards): add a semantic text color

`Text` and `CardText` take an optional `color`: `"default"`, `"accent"`, `"good"`, `"warning"`, or `"attention"`. These are Adaptive Cards color names, and all five are also `Table` `gridStyle` values. Teams renders it as the `TextBlock` color, next to the `weight` or `isSubtle` that `style` sets, on cards and in dialogs. The `@chat-adapter/teams/cards` and `@chat-adapter/teams/modals` subpaths emit the same element. Other adapters ignore it: Slack Block Kit has no text color, and the other adapters don't emit one. The option survives `Text()`, the JSX runtime, and `fromReactElement`. `TextColor` and `TextOptions` are exported next to `TextStyle`, and `TextProps` now extends `TextOptions`. Every field is optional, so no existing call site changes.
