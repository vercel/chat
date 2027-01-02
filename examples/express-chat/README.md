# Chat SDK with Express

Run an Express server that echoes messages through the [Web adapter](../../packages/adapter-web). You can also connect Slack to reply to mentions. The local example uses in-memory state and needs no credentials.

## Run locally

Use Node.js 24 and pnpm. From the repository root, install dependencies, build the example and its workspace dependencies, and start the server:

```bash
pnpm install --frozen-lockfile
pnpm turbo build --filter=example-express-chat
pnpm --filter example-express-chat start
```

In another terminal, send a message:

```bash
curl -N http://127.0.0.1:3000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","parts":[{"type":"text","text":"Hello"}]}]}'
```

Look for `You said: Hello` in the `text-delta` event, followed by `data: [DONE]` at the end of the stream.

To reload the server when you edit the example, stop it and run `pnpm --filter example-express-chat dev`. Run `pnpm --filter example-express-chat test` to test both adapters over local HTTP.

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## Use the routes in your app

[The Express routes](./src/app.ts) use `express.raw()` before any JSON or form parser. Slack verifies its signature against the original request body, so parsing and re-encoding the payload can invalidate it.

[The webhook helper](./src/webhook.ts) constructs a Web `Request` and passes it to a Chat SDK webhook handler. It copies the `Response` status and headers to Express and pipes the body to the client so server-sent events arrive as the bot responds.

The Web route assigns each request a new anonymous user ID and disables message history. Before exposing it publicly, replace `getUser` with a session check that returns the signed-in user or `null`. In-memory state resets when the server stops.

## Connect Slack (optional)

1. Follow the [Slack adapter setup](https://chat-sdk.dev/adapters/official/slack) to create and install a Slack app. For channel mentions, include `app_mentions:read` and `chat:write` in the bot scopes.
2. Copy `examples/express-chat/.env.example` to `examples/express-chat/.env`. Set `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET`, then restart the server.
3. Forward only `/api/webhooks/slack` to the local server through an HTTPS tunnel. Set the Slack event request URL to `https://<your-tunnel-host>/api/webhooks/slack` and subscribe to `app_mention`.
4. Invite the bot to a channel and mention it. The bot replies in the thread with `Hello from Express!`.
