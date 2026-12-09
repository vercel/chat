---
"chat": minor
"@chat-adapter/teams": minor
---

feat(cards): add a semantic text color

`Text` and `CardText` take an optional `color`: `"default"`, `"accent"`, `"good"`, `"warning"`, or `"attention"`, the names Adaptive Cards uses and the same set `Table`'s `gridStyle` draws from. Teams renders it as the `TextBlock` color, next to the `weight` or `isSubtle` that `style` sets, and the `@chat-adapter/teams/cards` subpath emits the same element. Other adapters ignore it: Slack Block Kit has no text color, and the other adapters don't emit one. The option survives `Text()`, the JSX runtime, and `fromReactElement`. `TextColor` and `TextOptions` are exported next to `TextStyle`, and `TextProps` now extends `TextOptions`. Every field is optional, so no existing call site changes.
