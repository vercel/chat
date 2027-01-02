# create-chat-sdk

> npm package: [`create-chat-sdk`](https://www.npmjs.com/package/create-chat-sdk)

[![Agent Stack](https://img.shields.io/badge/Agent%20Stack-000?style=flat-square&logo=vercel&logoColor=FFF&labelColor=000&color=000)](https://vercel.com/kb/agent-stack)
[![MIT License](https://img.shields.io/badge/License-MIT-000?style=flat-square&logo=opensourceinitiative&logoColor=white&labelColor=000&color=000)](../../LICENSE)

Create a webhook-only [Chat SDK](https://chat-sdk.dev) bot with Next.js, Nuxt, TanStack Start, Astro, Express, or Hono.

Documentation: [chat-sdk.dev/docs/create-chat-sdk](https://chat-sdk.dev/docs/create-chat-sdk) · Guides: [vercel.com/kb/chat-sdk](https://vercel.com/kb/chat-sdk)

## Usage

```bash
npm create chat-sdk@latest my-bot
```

With another package manager:

```bash
pnpm create chat-sdk@latest my-bot
yarn create chat-sdk my-bot
bunx create-chat-sdk@latest my-bot
```

Choose **Next.js** (the default), **Nuxt**, **TanStack Start**, **Astro**, **Express**, or **Hono** at the framework prompt. The CLI skips this prompt if you pass `--framework`, `--adapter`, or `--yes` (`-y`). Without an explicit `--framework`, commands that skip the prompt use Next.js. Use a new directory to switch frameworks, even with `--force`.

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## Non-interactive mode

Pass at least one platform adapter with `--adapter` and use `-y` to skip all prompts. For example, create a Slack bot with Redis on Express:

```bash
npm create chat-sdk@latest -- my-bot --framework express --adapter slack redis -y
```

Omit `--framework` for Next.js, or pass `nuxt`, `tanstack-start`, `astro`, `express`, or `hono`. See the [framework examples](https://chat-sdk.dev/docs/create-chat-sdk#non-interactive-usage).

Minimum Node.js versions: **22.22.0** for TanStack Start, **22.23.4** for Astro, and **22.18.0** for Express and Hono.

With npm, the `--` separator is required because npm consumes flags before it instead of forwarding them to the CLI. `pnpm create` and `yarn create` forward flags without it.

Adapter values come from [`@chat-adapter/catalog`](https://chat-sdk.dev/docs/adapter-catalog). The default interactive prompt lists official adapters. Pass `--vendor` to list vendor-official adapters instead. For automation and coding agents, pass official or vendor adapter slugs directly with `--adapter`. Community adapters are not scaffolded.

When the CLI detects a coding agent environment, it announces the detection and automatically runs in non-interactive mode. Pass at least one platform adapter with `--adapter`; the state adapter defaults to `memory`. If no project name is provided, the default name is `my-bot`. Pass `--interactive` to force prompts.

## Build an AI agent

Pass `--ai` after the project name to generate an agent instead of the default echo bot. The agent responds to mentions, subscribes to follow-ups, and answers direct messages. It streams replies using up to 20 messages of thread history, including the current message.

```bash
npm create chat-sdk@latest -- slack-agent --ai --adapter slack redis -y
npm create chat-sdk@latest -- web-agent --ai tanstack --adapter web memory -y
```

- `--ai`, `--ai ai-sdk`, and `--ai aisdk` select the [AI SDK](https://ai-sdk.dev).
- `--ai tanstack` and `--ai tanstack-ai` select [TanStack AI](https://chat-sdk.dev/docs/ai/tanstack-ai).

`--framework` still selects the app framework. Either AI library works with all supported frameworks. For the [Web adapter](https://chat-sdk.dev/adapters/official/web), `/api/chat` uses the AI SDK UI message stream protocol with AI SDK and AG-UI with TanStack AI.

Set `AI_GATEWAY_API_KEY` in your local environment file or use [Vercel OIDC](https://vercel.com/docs/ai-gateway/authentication-and-byok). Ask "What time is it in UTC?" to try the generated `getCurrentTime` tool. To change the model, instructions, or tools, edit `src/lib/bot.ts` (`server/lib/bot.ts` on Nuxt).

When you select GitHub with either AI library, the CLI asks whether to add [GitHub Tools](https://ai-sdk.dev/resources/tools/github-tools). To opt in without prompts, run:

```bash
npm create chat-sdk@latest -- review-bot --adapter github --ai --github-tools -y
```

The tools reuse the GitHub adapter credentials and can only read issues, pull requests, and changed files in the GitHub thread's repository. They don't run on other platforms or custom GitHub API hosts.

## Vercel Connect

Pass `--connect` or choose **Vercel Connect** at the interactive prompt to use managed credentials for [supported adapters](https://chat-sdk.dev/docs/vercel-connect#adapter-support). If you also select adapters that don't support Connect, the CLI keeps their native setup. Notion and Telegram still require native webhook verification.

```bash
npm create chat-sdk@latest -- my-bot --adapter slack --connect -y
```

The CLI adds `@vercel/connect` to your dependencies. The generated bot spreads the matching helper from `@vercel/connect/chat` into the adapter factory. Set each connector UID in the environment variable listed in `.env.example`, such as `SLACK_CONNECTOR`.

For Resend, use `--adapter resend --connect`. Set `RESEND_CONNECTOR` to your connector UID, replace `fromAddress` in the bot configuration with a verified sender address, and forward Connect triggers to `/api/webhooks/resend`. You don't need `RESEND_API_KEY` or `RESEND_WEBHOOK_SECRET` in this mode.

For Linear, `--adapter linear --connect` explicitly sets `mode: "agent-sessions"`, the recommended setup for Connect bots. Enable **Agent session events** on the Linear app and use an app-actor installation. The adapter itself still defaults to `"comments"` when `mode` is omitted.

For Microsoft Teams, use `--adapter teams --connect`. The generated bot uses
`connectTeamsAdapter(requireEnv("TEAMS_CONNECTOR"))`, and `.env.example` expects
a connector UID such as `microsoft-teams/my-bot` instead of Azure credentials.
Forward Connect triggers to `/api/webhooks/teams`. Microsoft Graph reads require
the bot's resource-specific permissions to be granted when it is installed in a
team. This setup requires releases of both `@vercel/connect` and
`@chat-adapter/teams` that support the Teams Connect helper.

## Options

```txt
Usage: create-chat-sdk [options] [name]

Arguments:
  name                      name of the project

Options:
  -d, --description <text>  project description
  --framework <name>        framework to use (default: nextjs) (choices:
                            "nextjs", "nuxt", "tanstack-start", "astro",
                            "express", "hono")
  --adapter <values...>     platform or state adapters to include
  --vendor                  list vendor-official adapters in the interactive
                            prompt
  --ai [provider]           stream replies with ai-sdk (alias: aisdk) or
                            tanstack (alias: tanstack-ai) (preset: "ai-sdk")
  --github-tools            add read-only GitHub tools (requires --ai and the
                            GitHub adapter)
  --connect                 authenticate supported adapters with Vercel Connect
  --pm <manager>            package manager to use (npm, yarn, pnpm, bun)
  -y, --yes                 skip prompts and accept defaults
  --interactive             always prompt, even when a coding agent
                            environment is detected
  -f, --force               overwrite generated files in an existing directory
  -s, --skip-install        skip dependency installation
  --no-git                  skip git repository initialization
  -q, --quiet               suppress non-essential output
  -h, --help                display help for command
```

Color output follows the [NO_COLOR standard](https://no-color.org/) — set `NO_COLOR=1` to disable colors.

## Generated project

The CLI generates a webhook-only app without a client UI. All frameworks use the same API endpoints but store the handlers in different files.

| File | Next.js (`nextjs`) | Nuxt (`nuxt`) | TanStack Start (`tanstack-start`) | Astro (`astro`) | Express (`express`) and Hono (`hono`) |
| --- | --- | --- | --- | --- | --- |
| Bot configuration and handlers | `src/lib/bot.ts` | `server/lib/bot.ts` | `src/lib/bot.ts` | `src/lib/bot.ts` | `src/lib/bot.ts` |
| `GET` and `POST` `/api/webhooks/{platform}` | `src/app/api/webhooks/[platform]/route.ts` | `server/api/webhooks/[platform].ts` | `src/routes/api/webhooks/$platform.ts` | `src/pages/api/webhooks/[platform].ts` | `src/routes/webhooks.ts` |
| Web adapter only: `/api/chat` | `src/app/api/chat/route.ts` | `server/api/chat.post.ts` | `src/routes/api/chat.ts` | `src/pages/api/chat.ts` | `src/routes/chat.ts` |
| Web adapter only: authentication stub | `src/lib/auth-stub.ts` | `server/lib/auth-stub.ts` | `src/lib/auth-stub.ts` | `src/lib/auth-stub.ts` | `src/lib/auth-stub.ts` |
| Discord only: `/api/discord/gateway` | `src/app/api/discord/gateway/route.ts` | `server/api/discord/gateway.get.ts` | `src/routes/api/discord/gateway.ts` | `src/pages/api/discord/gateway.ts` | `src/routes/discord.ts` |
| Framework configuration | `next.config.ts` | `nuxt.config.ts` | `vite.config.ts` | `astro.config.ts` | None |

The TanStack Start template uses React, Vite, and Nitro. It includes a minimal router and the required root route, but no home page. The development server defaults to port `3000`.

The Astro template uses server endpoints. The development server and the standalone Node.js build default to port `3000`. On Vercel (`VERCEL=1`), Astro generates `.vercel/output` instead of a standalone server.

If you run the standalone server behind a reverse proxy, add your public hostname to `security.allowedDomains` in `astro.config.ts`. Otherwise, Astro can use `localhost` for the request URL, which affects adapters that verify the public URL, such as Twilio.

In Express and Hono projects, `src/index.ts` exports the app by default. During development, Node.js runs TypeScript directly. The standalone server in `src/server.ts` listens on port `3000` by default. Set `PORT` to change it.

The Express app uses `express.raw()` to preserve the original bytes for signature verification. Register JSON and form parsers after the webhook routes.

Some adapters, such as Twilio, verify the full webhook URL. If you use Express or Hono with a tunnel, reverse proxy, or custom domain, set `PUBLIC_URL` to the public origin without the webhook path, for example `https://bot.example.com`. Without `PUBLIC_URL`, Express production deployments prefer `VERCEL_PROJECT_PRODUCTION_URL`. The fallback is `VERCEL_URL` (also used for previews), then `http://localhost:${PORT}` for local development.

Hono passes `c.req.raw` directly to the adapter unless `PUBLIC_URL` changes the origin. In that case, Hono preserves the path, query string, headers, and body. Leave the request body unread so the adapter can verify the signature.

`.env.example` lists the environment variables for your adapters. The generated `package.json` includes dependencies and scripts for `dev`, `typecheck`, `build`, and `start`. The CLI tracks optional files in `.chat-sdk.json` for `--force` reruns. With Discord, the CLI also generates a `vercel.json` cron job for `/api/discord/gateway`. Express sets `maxDuration` to 800 seconds in `vercel.json`. Hono sets the same limit in `src/index.ts`.

Set up your local environment file with the command for your framework. If you use Vercel Connect, run `vercel link` first.

| Framework | Provider secrets | Vercel Connect |
| --- | --- | --- |
| Next.js, TanStack Start, and Astro | `cp .env.example .env.local` | `vercel env pull .env.local` |
| Nuxt, Express, and Hono | `cp .env.example .env` | `vercel env pull .env` |

Fill in any missing values from `.env.example` before you run `npm run dev`.

## Development

```bash
pnpm --filter create-chat-sdk build
pnpm --filter create-chat-sdk typecheck
pnpm --filter create-chat-sdk test
```

## AI Coding Agents

If you use an AI coding agent such as OpenAI Codex, Claude Code, or Cursor, install the Chat SDK skill so it knows the SDK APIs, adapter patterns, and project conventions before writing code.

```bash
npx skills add vercel/chat
```

The skill references bundled documentation in `node_modules/chat/docs`, plus adapter guides and starter templates in the published package.

You can also install the [Vercel Plugin](https://vercel.com/docs/agent-resources/vercel-plugin) for a broader agent toolkit — it includes the Chat SDK skill alongside specialist agents, agent slash commands, and more:

```bash
npx plugins add vercel/vercel-plugin
```

The plugin is optional; the skill alone is enough to build with Chat SDK.

For agent-readable documentation, see [chat-sdk.dev/llms.txt](https://chat-sdk.dev/llms.txt) (page index) or [chat-sdk.dev/llms-full.txt](https://chat-sdk.dev/llms-full.txt) (full text).

## Documentation

Full documentation is available at [chat-sdk.dev/docs/create-chat-sdk](https://chat-sdk.dev/docs/create-chat-sdk).

- [Getting Started](https://chat-sdk.dev/docs/getting-started) — first steps with Chat SDK
- [Platform Adapters](https://chat-sdk.dev/docs/platform-adapters) — supported platform adapters
- [State Adapters](https://chat-sdk.dev/docs/state-adapters) — persistence, locking, and dedupe options
- [Adapters](https://chat-sdk.dev/adapters) — full adapter catalog

## License

MIT
