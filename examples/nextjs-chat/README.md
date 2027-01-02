# Next.js Chat Example

A full-featured example app demonstrating the Chat SDK with Next.js. Integrates with Slack, Microsoft Teams, Google Chat, Discord, GitHub, Linear, Instagram, and other supported platforms — configure whichever platforms you need via environment variables.

## Getting started

### Prerequisites

- Node.js 20+
- pnpm 9+
- Redis (for state persistence)
- At least one platform configured (see [Environment variables](#environment-variables))

### Setup

1. Install dependencies from the monorepo root:

```bash
pnpm install
```

2. Copy the example environment file and fill in your platform credentials:

```bash
cp .env.example .env.local
```

3. Start the dev server:

```bash
pnpm dev
```

The app runs at `http://localhost:3000`. Platform webhooks should point to `/api/webhooks/{platform}` (e.g. `/api/webhooks/slack`).

> For local development with real webhooks, use a tunneling tool like [ngrok](https://ngrok.com) or [`localtunnel`](https://github.com/localtunnel/localtunnel).

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## What it demonstrates

- **Event handlers** — mentions, thread subscriptions, pattern matching, reactions
- **AI mode** — `@mention AI` to enable streaming LLM responses via the Vercel AI SDK
- **Cards** — interactive JSX-based cards with buttons, dropdowns, and fields
- **Modals** — form dialogs with text inputs, validation, and private metadata
- **Actions** — button clicks and dropdown selections with response handlers
- **Slash commands** — platform-specific command handling
- **Ephemeral messages** — user-only visible messages with DM fallback
- **DMs** — programmatic direct message initiation
- **File uploads** — attachment detection and display
- **Multi-platform** — same bot logic across all six platforms

## Try decision filters

[Gemini Decision 2](https://vercel.com/ai-gateway/models/google/gemini-decision-2) requires purchased AI Gateway credits. Set `ENABLE_DECISION_API=true` in `.env.local` and restart the app. For local development, set `AI_GATEWAY_API_KEY` if you don't use [Vercel OIDC](https://vercel.com/docs/ai-gateway/authentication-and-byok).

Mention the bot in a regular Slack thread with `@mybot AI Explain how previews work`. Then ask `Can you give me an example?` without mentioning the bot. Try a side conversation with a teammate in the same thread. The bot uses [`decide.shouldRespond()`](https://chat-sdk.dev/docs/ai/decision-filters) to decide which follow-ups to answer. It stays subscribed even when it skips a reply.

The decision sends up to eight messages of thread text to Gemini Decision 2 through AI Gateway. If the decision fails, the bot skips that reply. Direct messages, explicit mentions, Slack Code sessions, Telegram, and the Notion `SUBJECT` demo keep their existing behavior without a decision call. The flag doesn't turn on AI response generation by itself.

## Open a Slack Code channel

Set the event and interactivity URLs in [the Slack manifest](slack-manifest.yml) to your deployed Slack webhook. Apply the manifest and reinstall the app to grant `code_channels:manage`.

Mention the bot in a new Slack conversation or send `post-card` in a DM. Choose **Open Code Channel** on your own card. Slack links the new channel to your original message. Send a follow-up there without mentioning the bot, or type `enable AI` to try streaming responses. **Slack Code Docs** opens the [adapter guide](https://chat-sdk.dev/adapters/official/slack#slack-code).

### Try code channel views

Use the buttons in the new channel's greeting. If you started the code channel in Slack, mention the bot to get its welcome card. If a button replies that the channel isn't a known code session, for example after a restart with in-memory state, mention the bot in the channel and try again.

- **Set Context** replaces the channel's context bar with the `vercel/chat` repository and the branch for [PR #1285](https://github.com/vercel/chat/pull/1285).
- **Show Diff** adds a tab with the `adapters.ts` change from that PR.
- **Show PR** requests a pull request tab. If GitHub isn't connected or Slack rejects the view type, the bot shows the same diff excerpt in a separate tab. Slack can keep the PR tab even when it can't load the PR. If the request fails after Slack saved the tab, the bot looks for a PR tab it created with the demo's key and records that tab's ID, so **Remove Demo Views** can still remove it.
- **List Views** shows you the channel's tabs, including tabs outside the demo.
- **Remove Demo Views** removes only tabs whose IDs the bot recorded for this demo in the last 30 days. It leaves the channel context in place.

## Test multiple selections in Slack

Mention the bot in a new Slack thread or send `post-card` in a DM. Select **Multi-select & Checkboxes**, choose up to two projects, and clear all the alert checkboxes. Select **Show choices**. The bot posts the selected projects and **None** for alert types in the original thread. The demo doesn't change any alert settings.

## Inspect chat logs

The [evlog integration for Next.js](https://www.evlog.dev/integrate/frameworks/nextjs) writes structured events to the server console. You don't need a logging service. Open `/chat`, send `post-card`, and select **Say Hello**. Look for `dm` and `action.hello` in the `eventType` field.

When an adapter calls `waitUntil`, match the request to the `chat.background` event by `deliveryId`. A `200` response confirms the webhook acknowledgment. Check the background event's `level` and `failedOperation` to see whether processing failed after the acknowledgment.

To try a [structured error](https://www.evlog.dev/learn/structured-errors), open `/api/webhooks/missing`. The app returns HTTP 404 with `data.code` set to `UNKNOWN_PLATFORM`. Read `data.why` and `data.fix` for guidance, or search the server logs for `errorCode`. The app passes responses from configured adapters through unchanged.

To correlate these logs with traces, [initialize OpenTelemetry](https://opentelemetry.io/docs/languages/js/instrumentation) with a tracer provider, context manager, and exporter in the server process. Set `CHAT_OTEL_ENABLED=1` and restart the app. Send `post-card` again and look up the log's `traceId` in your tracing backend. The `chat.onDirectMessage` span contains the `chat.thread.post` span. Without a provider, the app doesn't export traces.

To also collect metrics, configure an OpenTelemetry meter provider and metric reader in the server process. Send `post-card` and look for `chat.webhook.count` and `chat.handler.duration` on the `chat` meter. Metrics work without a tracer provider.

## Project structure

```
src/
├── app/
│   ├── api/
│   │   ├── webhooks/[platform]/route.ts   # Main webhook entry point
│   │   └── discord/gateway/route.ts        # Discord gateway cron
│   ├── settings/page.tsx                   # Preview branch config UI
│   └── page.tsx                            # Home page
├── lib/
│   ├── bot.tsx                             # Bot logic and handlers
│   └── adapters.ts                         # Adapter initialization
└── middleware.ts                            # Preview branch proxy
```

## Environment variables

Copy `.env.example` for the full list. At minimum, set `BOT_USERNAME` and credentials for one platform:

| Variable | Description |
|----------|-------------|
| `BOT_USERNAME` | Bot display name |
| `ENABLE_DECISION_API` | Set to `true` to [filter unmentioned follow-ups](#try-decision-filters). Off by default. |
| `AI_GATEWAY_API_KEY` | AI Gateway API key for local development without Vercel OIDC. |
| `SLACK_CONNECTOR` | Slack [Vercel Connect](https://vercel.com/docs/connect) connector UID (e.g. `slack/acme-slack`) |
| `SLACK_AGENT_VIEW` | Set to `true` when your Slack manifest uses `agent_view` (see the commented blocks in `slack-manifest.yml`) — enables the Agent messaging experience with auto-applied suggested prompts |
| `SLACK_NATIVE_STREAMING` | Set to `false` to stream via post-and-edit (`chat.update`) instead of Slack's native streaming API — useful on Slack flavours without `chat.startStream` (e.g. GovSlack) |
| `VERCEL_OIDC_TOKEN` | Vercel OIDC token used by Connect (run `vercel env pull`) |
| `TEAMS_APP_ID` | Teams app ID |
| `TEAMS_APP_PASSWORD` | Teams app password |
| `GOOGLE_CHAT_CREDENTIALS` | Google Chat service account JSON |
| `DISCORD_BOT_TOKEN` | Discord bot token |
| `DISCORD_PUBLIC_KEY` | Discord interaction verification key |
| `INSTAGRAM_ACCESS_TOKEN` | Instagram User access token |
| `INSTAGRAM_ACCOUNT_ID` | Instagram professional account ID returned by `/me?fields=user_id,username` |
| `INSTAGRAM_APP_SECRET` | Meta app secret used to verify Instagram webhook signatures |
| `INSTAGRAM_VERIFY_TOKEN` | Private value configured as the Instagram webhook verify token |
| `GITHUB_CONNECTOR` | GitHub [Vercel Connect](https://vercel.com/docs/connect) connector UID (needs `VERCEL_OIDC_TOKEN` — run `vercel env pull`) |
| `LINEAR_CONNECTOR` | Linear [Vercel Connect](https://vercel.com/docs/connect) connector UID (needs `VERCEL_OIDC_TOKEN` — run `vercel env pull`) |
| `LINEAR_MODE` | Linear inbound mode: `comments` or `agent-sessions` |
| `NOTION_TOKEN` | Notion connection access token |
| `NOTION_VERIFICATION_TOKEN` | Notion webhook HMAC key (from subscription verification handshake) |
| `NOTION_MENTION_MODE` | Optional: `mention` \| `all-comments` \| `keyword` (adapter default `mention`) |
| `NOTION_KEYWORDS` | Optional: comma-separated keywords when `NOTION_MENTION_MODE=keyword` |
| `REDIS_URL` | Redis connection string |

See the [Chat SDK docs](https://chat-sdk.dev/docs) for full platform setup guides.

For Linear app-actor mode, set `LINEAR_MODE=agent-sessions`, enable **Agent session events** on the webhook, install the Linear app with `actor=app` and `app:mentionable`, and keep using the existing `thread.startTyping()` / `thread.post(...)` handler flow. The adapter maps those calls onto Linear agent activities automatically.

### Test Instagram DMs

1. Add the four required `INSTAGRAM_*` variables to `.env.local`.
2. Expose the app through an HTTPS tunnel or deploy it to Vercel.
3. Configure Meta's callback URL as
   `https://your-domain.com/api/webhooks/instagram`.
4. Subscribe the professional account to the webhook fields:

```bash
curl -X POST \
  "https://graph.instagram.com/v26.0/me/subscribed_apps?subscribed_fields=messages,message_reactions,messaging_postbacks,messaging_seen&access_token=$INSTAGRAM_ACCESS_TOKEN"
```

Send the professional account a DM from another Instagram account. Normal
messages run the example's AI response; send `post-card` to test Instagram
quick replies without invoking the model.

## Preview branch testing

Test PRs with real webhook traffic by proxying requests from production to a preview deployment:

1. Deploy a preview branch to Vercel
2. Set `PREVIEW_BRANCH_SECRET` on the production deployment to a long, random value
3. Optionally set `PREVIEW_BRANCH_ALLOWED_HOSTS` to a comma-separated list of exact preview hostnames (otherwise any `*.vercel.app` hostname is accepted)
4. Go to `/settings` on the production deployment
5. Enter the operator secret, load the setting, then enter the preview branch URL and save

The settings API requires the operator secret as a bearer token. Only HTTPS Vercel deployments or explicitly allowed hosts are accepted, and all webhook requests are proxied until the URL is cleared.
