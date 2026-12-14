---
"@chat-adapter/slack": minor
"chat": minor
---

Enable `code: true` on the Slack adapter to create a dedicated code channel from a message or continue a session started in Slack. Use `slack.code.create()` and `slack.code.from()` in message handlers, or `slack.code.openFromAction()` in a button handler. Follow-ups share thread state and subscriptions, and the channel's Stop button cancels the active work through `thread.signal`.

Adapters can use `runMessageTurn` to bind session context and cancellation scopes to the turn that runs a message handler, including queued turns.
