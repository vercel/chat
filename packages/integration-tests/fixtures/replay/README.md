# Replay test fixtures

Replay tests pass saved webhook payloads through the SDK without contacting a live platform.

## Add a fixture

1. Choose a JSON fixture for the same platform and interaction. Use its structure for the new payloads.
2. Remove credentials and replace identifying data before saving the file. Keep references to the same user, channel, and thread consistent across events.
3. Load the fixture in a replay test. For examples, see [mentions and follow-ups](../../src/replay.test.ts), [actions and reactions](../../src/replay-actions-reactions.test.ts), and [direct messages](../../src/replay-dm.test.ts).

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## Fixture Directory Structure

```
fixtures/replay/
├── README.md
├── slack.json           # Basic Slack messaging
├── gchat.json           # Basic Google Chat messaging
├── teams.json           # Basic Teams messaging
├── actions-reactions/   # Button clicks and reactions
│   ├── slack.json
│   ├── gchat.json
│   └── teams.json
└── dm/                  # Direct message flows
    ├── slack.json
    ├── gchat.json
    └── teams.json
```

## Fixture Formats

### Basic messaging (`slack.json`, `gchat.json`, `teams.json`)

```json
{
  "botName": "My Bot",
  "botUserId": "U123...",
  "mention": {
    /* webhook body for @mention */
  },
  "followUp": {
    /* webhook body for follow-up message */
  }
}
```

### Actions & reactions (`actions-reactions/*.json`)

```json
{
  "botName": "My Bot",
  "botUserId": "U123...",
  "mention": {
    /* webhook to subscribe the thread */
  },
  "action": {
    /* button click webhook */
  },
  "reaction": {
    /* emoji reaction webhook */
  }
}
```

### DM flows (`dm/*.json`)

```json
{
  "botName": "My Bot",
  "botUserId": "U123...",
  "dmChannelId": "D123...", // Slack only
  "dmSpaceName": "spaces/...", // GChat only
  "mention": {
    /* initial @mention in channel */
  },
  "dmRequest": {
    /* user says "DM me" in thread */
  },
  "dmMessage": {
    /* user's message in DM */
  }
}
```

## Platform-Specific Webhook Formats

### Google Chat

| Event     | Format                                                              |
| --------- | ------------------------------------------------------------------- |
| Mention   | Direct webhook with `chat.messagePayload`                           |
| Follow-up | Pub/Sub with `message.data` (base64)                                |
| Reaction  | Pub/Sub with `ce-type: "google.workspace.chat.reaction.v1.created"` |
| Action    | `type: "CARD_CLICKED"` event                                        |
| DM Space  | `chat.messagePayload.space.type: "DM"`                              |

### Slack

| Event     | Format                                                        |
| --------- | ------------------------------------------------------------- |
| Mention   | `event_callback` with `event.type: "app_mention"`             |
| Follow-up | `event_callback` with `event.type: "message"` and `thread_ts` |
| Reaction  | `event_callback` with `event.type: "reaction_added"`          |
| Action    | `block_actions` (URL-encoded form: `payload=...`)             |
| DM        | `event_callback` with `event.channel_type: "im"`              |

Raw emoji format: Slack shortcode without colons (e.g., `+1`, `heart`)

### Teams

| Event     | Format                                                |
| --------- | ----------------------------------------------------- |
| Mention   | `type: "message"` with bot in `entities` array        |
| Follow-up | `type: "message"` with same `conversation.id`         |
| Reaction  | `type: "messageReaction"` with `reactionsAdded` array |
| Action    | `type: "message"` with `value.actionId`               |
| DM        | `conversation.conversationType: "personal"`           |

Raw emoji format: Teams reaction type (e.g., `like`, `heart`)

## Troubleshooting

### DM tests failing with subscription issues

DM threads need explicit subscription. When using `openDM()`, remember to call `subscribe()`:

```typescript
const dmThread = await chat.openDM(message.author);
await dmThread.subscribe();
await dmThread.post("Hello!");
```

### Google Chat Pub/Sub messages have base64 data

Decode the `message.data` field:

```bash
echo '<base64-data>' | base64 -d | jq .
```

### Teams DM not working

Teams DM functionality requires additional Azure Bot configuration. See SETUP.md for details.
