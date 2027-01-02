# Build a Slack bot for Linear with eve and Chat SDK

Ask about a Linear issue in a Slack direct message and get its status, assignee, and a link back to Linear. This TypeScript example uses [eve's Chat SDK channel](https://eve.dev/docs/channels/chat-sdk) for threaded replies, [Vercel Connect](https://chat-sdk.dev/docs/vercel-connect) for authentication, and [Linear's MCP server](https://linear.app/docs/mcp) to look up issues.

For example, you can ask a follow-up without repeating the issue ID:

> **You:** What's the status of ENG-123?
>
> **eve:** **ENG-123: Handle expired invite links**
>
> Status: In review · Assignee: Maya · **Open in Linear**
>
> **You:** What did the reviewer ask for?
>
> **eve:** The latest comment asks Maya to add a test for expired invite links.

Each new direct message (DM) starts a separate conversation. The bot ignores incoming channel messages. You can also [schedule a weekly table of your open Linear issues](#post-a-weekly-linear-digest-to-slack) in a Slack channel you choose.

## Run the bot locally

You need Node.js 24 or later and pnpm. You can check that the agent starts without connecting Slack or Linear.

From the repository root, build the local Chat SDK packages and start eve:

```bash
pnpm install
pnpm exec turbo build --filter='example-eve-with-chat-sdk^...'
cd examples/eve-with-chat-sdk
pnpm typecheck
pnpm test
pnpm exec eve info
pnpm dev --no-ui
```

Open [the local health endpoint](http://127.0.0.1:2000/eve/v1/health). If you see `"status":"ready"`, the server is running. Vercel Connect forwards Slack messages to your deployment, not to localhost.

To run a local agent turn without changing workspace dependencies, start Docker before `pnpm dev --no-ui`. Otherwise, [eve's default sandbox](https://eve.dev/docs/sandbox/default) can install `just-bash` on first use and update the pnpm workspace configuration.

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## Connect Slack and Linear with Vercel Connect

You'll need the [Vercel CLI](https://vercel.com/docs/cli/connect), a Vercel project with AI Gateway access, permission to install a Slack app, and a Linear account.

### 1. Configure the Vercel project

In the Vercel project settings, set **Root Directory** to `examples/eve-with-chat-sdk`. Enable [Include source files outside of the Root Directory in the Build Step](https://vercel.com/docs/monorepos/monorepo-faq) so Vercel can build the local Chat SDK packages.

Set **Build Command** to:

```bash
pnpm exec turbo build --filter='example-eve-with-chat-sdk^...' && pnpm build
```

Vercel runs this command from the example directory. Turbo builds the workspace dependencies first, then `pnpm build` runs `eve build` for the bot.

### 2. Connect Linear

Run the remaining [Vercel CLI commands from the repository root](https://vercel.com/docs/monorepos), not the example directory. When `vercel link` prompts you, select the project from step 1. Then create the [Linear connector for eve](https://eve.dev/integrations/linear) and pull the development environment into the example's `.env.local` file:

```bash
vercel link
vercel connect create linear
vercel env pull examples/eve-with-chat-sdk/.env.local
```

The [Linear MCP connection](agent/connections/linear.ts) uses `connect("linear")` for per-user sign-in. The connector name is `linear`, not the MCP server URL.

### 3. Set up the Slack app

Create the Slack connector and forward events to the [Chat SDK channel](agent/channels/slack.ts):

```bash
vercel connect create slack --name eve --triggers --trigger-path /eve/v1/slack
```

Follow the Slack setup prompts from Vercel Connect. Before installing the app in your workspace, check these settings:

| Slack setting | Value |
| --- | --- |
| Messaging experience | [Agent messaging](https://chat-sdk.dev/adapters/official/slack#agent-messaging-experience) (`agent_view`) so each new DM starts a thread |
| Event request URL | The URL from Vercel Connect, not your deployment URL |
| Bot event | `message.im` |
| Bot token scopes | `im:history`, `chat:write`, `users:read`, `assistant:write` |

### 4. Connect a private Vercel Blob store

The example includes [eve's file memory provider](https://eve.dev/docs/memory/file). From the repository root, link the example directory to the same Vercel project you selected in step 2. Then run the storage setup. Blob usage may incur charges.

```bash
pnpm --filter example-eve-with-chat-sdk exec eve link
pnpm --filter example-eve-with-chat-sdk exec eve integration setup file-memory
```

Setup creates or reuses a private Vercel Blob store and connects it to production, preview, and development using OIDC. Check that the project has `EVE_MEMORY_BLOB_STORE_ID` before deploying. You don't need a read-write token. If the bot is already deployed, redeploy it to pick up the new setting.

### 5. Deploy the bot

Run `vercel connect list` from the repository root. Make sure the linked project lists both connectors. If their IDs differ from `slack/eve` and `linear`, update `connectSlackAdapter` in [the Slack channel](agent/channels/slack.ts) and `connect` in [the Linear connection](agent/connections/linear.ts) to match.

When you're ready to [deploy to production](https://eve.dev/docs/guides/deployment/vercel), run this from the repository root:

```bash
vercel deploy --prod
```

Vercel Connect supplies short-lived Slack bot tokens, and AI Gateway uses your project's Vercel identity. You don't need to store a Slack bot token, Slack signing secret, or Linear API key in the app.

## Test a Linear lookup in Slack

1. Send the app a DM: `What's the status of ENG-123?` Replace `ENG-123` with an issue you can open in Linear.
2. If prompted, follow the sign-in link and authorize access to the Linear teams you want to query.
3. Check the status and assignee on the card. Select **Open in Linear** to verify the link. Ask `What was the last comment?` in the same thread to check that eve remembers the issue.

## Remember preferences across Slack DMs

Ask eve to remember how you like your replies. For example:

1. Send `Remember that I prefer Linear comment summaries in three bullet points.`
2. Start a new DM thread and ask `Summarize the comments on ENG-123.` Use an issue with several comments.
3. To remove the preference, send `Forget my three-bullet preference.`

The [preferences slot](agent/memory/preferences.ts) uses [eve memory](https://eve.dev/docs/memory) to keep a separate document for each Slack user. Only DMs can read or update it. The weekly channel digest can't access it, even though it uses your Linear account.

On Vercel, preferences persist in private Blob storage. In `eve dev`, they last only until the process stops.

## Post a weekly Linear digest to Slack

Every Monday at 09:00 UTC, the optional [weekly schedule](agent/schedules/weekly-issues.ts) asks Linear for up to 25 open issues assigned to you, highest priority first. The [digest tool](agent/tools/post-weekly-issues.ts) posts a native Slack table with the issue ID, title, status, and priority. If you have no open issues, it posts a short message instead.

Each run starts fresh. A [session hook](agent/hooks/weekly-issues.ts) ends the digest session after the report so the next run doesn't reuse last week's issue details. DM threads stay open for follow-ups.

Anyone in the channel can read the table, even if they can't access the issues in Linear. Choose a channel where you can share those details.

1. Complete a Linear lookup in a DM first so Vercel Connect has your Linear authorization.
2. Invite the bot to the destination channel.
3. Set these environment variables in your Vercel project's production environment and redeploy:

   | Variable | Value |
   | --- | --- |
   | `SLACK_DIGEST_USER_ID` | Your Slack member ID, for example `U0123ABCDEF`. Use the same account that signed in to Linear in step 1. |
   | `SLACK_DIGEST_CHANNEL_ID` | The destination channel ID, for example `C0123ABCDEF`, not a channel name. |

Leave both variables unset to disable the digest. To change the day or time, edit `cron` and `timezone` in the [schedule](agent/schedules/weekly-issues.ts).

Scheduled runs can't start a Linear sign-in. If your authorization expires, look up an issue in a DM to reconnect before the next run.

`eve dev` doesn't run [schedules](https://eve.dev/docs/schedules) automatically. To test a run, set both variables in the example's `.env.local` and restart `pnpm dev --no-ui`. With a connected account, this command can post to the real channel, so use a test channel first:

```bash
curl -X POST http://127.0.0.1:2000/eve/v1/dev/schedules/weekly-issues
```

## How does eve show a Linear issue in Slack?

The Linear MCP connection fetches the issue. Then [`show-issue`](agent/tools/show-issue.ts), a [custom eve tool](https://eve.dev/docs/tools), uses Chat SDK to post a card with the status, assignee, and an **Open in Linear** button. The tool gets the DM thread from the current session, so the model doesn't choose where to send the card.

## Which Linear account does the bot use?

Each person signs in with their own Linear account. The [Slack handler](agent/channels/slack.ts) passes the sender's Slack user ID to eve on every message. It also passes the thread to keep replies together and the message ID to avoid processing a retried event twice.

## Can the bot change Linear issues?

No. The [Linear connection](agent/connections/linear.ts) uses [Linear's read-only MCP endpoint](https://linear.app/docs/mcp), which only exposes tools that read data. This applies to both DMs and scheduled digests.

## Do I need Redis?

Not for this example. It handles DMs without thread subscriptions and passes the Slack message ID to eve to deduplicate retries within a session. The in-memory Chat SDK adapter warns in production because its locks and duplicate checks aren't shared across instances. For production deployments, use a [persistent state adapter](https://chat-sdk.dev/docs/state-adapters) such as Redis. Preferences stay in Vercel Blob.
