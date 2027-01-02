[![Notion adapter for Chat SDK](https://chat-sdk.dev/en/adapters/official/notion/og)](https://chat-sdk.dev/adapters/official/notion)

# @chat-adapter/notion

> npm package: [`@chat-adapter/notion`](https://www.npmjs.com/package/@chat-adapter/notion)

[![Agent Stack](https://img.shields.io/badge/Agent%20Stack-000?style=flat-square&logo=vercel&logoColor=FFF&labelColor=000&color=000)](https://vercel.com/kb/agent-stack)
[![MIT License](https://img.shields.io/badge/License-MIT-000?style=flat-square&logo=opensourceinitiative&logoColor=white&labelColor=000&color=000)](../../LICENSE)

Notion adapter for [Chat SDK](https://chat-sdk.dev). Participate in page and block comment discussions via Notion webhooks and the Comments API.

Documentation: [chat-sdk.dev/adapters/official/notion](https://chat-sdk.dev/adapters/official/notion) · Guides: [vercel.com/kb/chat-sdk](https://vercel.com/kb/chat-sdk)

## Installation

```bash
pnpm add @chat-adapter/notion
```

## Scaffold with the CLI

To scaffold a new Notion bot with this adapter preselected:

```bash
npx create-chat-sdk@latest my-bot --adapter notion memory
```

Visit the [adapters directory](https://chat-sdk.dev/adapters) to see other available official and vendor-official adapters.

## Quick start

For managed credentials, see [**Vercel Connect**](#vercel-connect).

The adapter auto-detects credentials from `NOTION_TOKEN`, `NOTION_VERIFICATION_TOKEN`, and optional `NOTION_BOT_USERNAME` / `NOTION_VERSION` / `NOTION_MENTION_MODE` / `NOTION_KEYWORDS`:

```typescript
import { Chat } from "chat";
import { createNotionAdapter } from "@chat-adapter/notion";

const bot = new Chat({
  userName: "my-bot",
  adapters: {
    notion: createNotionAdapter(),
  },
});

bot.onNewMention(async (thread, message) => {
  await thread.post("Hello from Notion!");
});
```

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## Configuration

| Option | Description |
|--------|-------------|
| `token` | Notion access token or async resolver. Auto-detected from `NOTION_TOKEN`. |
| `verificationToken` | Native webhook verification token. Auto-detected from `NOTION_VERIFICATION_TOKEN`. |

The adapter requires `token`. You only need `verificationToken` for signed webhook events. Without it, the adapter accepts the initial verification handshake and can make outbound API calls, but returns HTTP 401 for signed events. See the [full configuration reference](https://chat-sdk.dev/adapters/official/notion#configuration) for mention detection and other options.

## Vercel Connect

Use `connectNotionAdapter` to resolve the outbound Notion access token from
Vercel Connect:

```typescript
import { createNotionAdapter } from "@chat-adapter/notion";
import { connectNotionAdapter } from "@vercel/connect/chat";

const notion = createNotionAdapter({
  ...connectNotionAdapter("notion/acme-notion"),
  verificationToken: process.env.NOTION_VERIFICATION_TOKEN,
});
```

Connect does not forward Notion webhooks. Configure the webhook subscription
directly in Notion and keep `NOTION_VERIFICATION_TOKEN` for native HMAC
verification. `NOTION_TOKEN` is not needed when using the Connect helper.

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

## License

MIT
