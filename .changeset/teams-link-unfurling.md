---
"@chat-adapter/teams": minor
"chat": minor
---

Add Microsoft Teams link unfurling (`composeExtension/queryLink`) support via `createTeamsAdapter({ onLinkUnfurl })` and `link_unfurl` payload parsing in `@chat-adapter/teams/webhook`.

Use `runInHandlerWithoutConversation` to dispatch adapter callbacks like `onLinkUnfurl` without inheriting a conversation. Thread and channel tools in these callbacks require an explicit scope.
