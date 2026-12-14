# Slack Code event examples

These are illustrative payloads with fictional IDs and timestamps, not captured Slack events or test fixtures. Each example shows only the `event` object inside an Events API `event_callback`. See [Slack Code setup](README.md#slack-code) for the adapter configuration.

## First mention in a code channel

A user starts a code channel in Slack and mentions the bot. The mention looks like one from a regular channel:

```json
{
  "type": "app_mention",
  "channel": "C012CODE123",
  "user": "U012USER123",
  "text": "<@U012BOT1234> Collect test cases for login.",
  "ts": "1784744700.000100",
  "event_ts": "1784744700.000100"
}
```

The adapter recognizes the [code channel](https://docs.slack.dev/ai/slack-code/lifecycle#added-to-channel) from `conversations.info`, not the mention text. In `onNewMention`, `await slack.code.from(thread)` returns a session for `C012CODE123`. In a regular channel it returns `null`, so the handler can decide whether to create a channel from the message.

## Follow-up without a mention

After the adapter subscribes, `onSubscribedMessage` receives this top-level message. `thread.post()` replies in the channel.

```json
{
  "type": "message",
  "channel": "C012CODE123",
  "user": "U012USER123",
  "text": "Sign in with an expired link. Expect a prompt to request a new one.",
  "ts": "1784744720.000200",
  "event_ts": "1784744720.000200"
}
```

## Reply in a thread

Here `thread_ts` points to the preceding test case. `thread.post()` replies in that thread. The channel still has one session.

```json
{
  "type": "message",
  "channel": "C012CODE123",
  "user": "U012USER123",
  "text": "Check the same link on mobile too.",
  "thread_ts": "1784744720.000200",
  "ts": "1784744750.000300",
  "event_ts": "1784744750.000300"
}
```

## Stop the session

Without `thread_ts`, the stop applies to the whole channel. A stop with `thread_ts` targets that thread. Pass `thread.signal` to ongoing work and stop posting or updating status when the signal aborts.

```json
{
  "type": "agent_session_stopped",
  "channel": "C012CODE123",
  "user": "U012USER123",
  "streaming_message_ts": [],
  "event_ts": "1784744760.000400"
}
```
