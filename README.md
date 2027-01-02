# Chat SDK

[![Agent Stack](https://img.shields.io/badge/Agent%20Stack-000?style=flat-square&logo=vercel&logoColor=FFF&labelColor=000&color=000)](https://vercel.com/kb/agent-stack)
[![MIT License](https://img.shields.io/badge/License-MIT-000?style=flat-square&logo=opensourceinitiative&logoColor=white&labelColor=000&color=000)](LICENSE)

Unified TypeScript SDK for building chat bots across Slack, Microsoft Teams, Google Chat, Discord, Telegram, GitHub, Linear, WhatsApp, and more. **Write your bot logic once, deploy everywhere.**

## Create a bot

Use `create-chat-sdk` to generate a Next.js app with the Slack adapter and in-memory state for local development:

```bash
npm create chat-sdk@latest -- my-bot --adapter slack memory -y
```

Follow [Getting Started](https://chat-sdk.dev/docs/getting-started) to connect Slack, mention the bot, and get a second reply without another mention. For other frameworks and adapters, see the [CLI options](https://chat-sdk.dev/docs/create-chat-sdk).

## Add Chat SDK to an existing app

To run the same handlers with shared state in Redis, install the SDK and both adapters:

```bash
npm install chat @chat-adapter/slack @chat-adapter/state-redis
```

Set `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, and `REDIS_URL` on the server. In `lib/bot.ts`, export the bot so your webhook route can import it:

```typescript
import { createSlackAdapter } from "@chat-adapter/slack";
import { createRedisState } from "@chat-adapter/state-redis";
import { Chat } from "chat";

export const bot = new Chat({
  userName: process.env.BOT_USERNAME ?? "my-bot",
  adapters: {
    slack: createSlackAdapter(),
  },
  state: createRedisState(),
});

bot.onNewMention(async (thread, message) => {
  await thread.subscribe();
  await thread.post(`Hello, ${message.author.fullName}! I'm listening to this thread.`);
});

bot.onSubscribedMessage(async (thread, message) => {
  await thread.post(`You said: ${message.text}`);
});
```

[Add the Slack webhook route](https://chat-sdk.dev/docs/usage#webhook-routing) to receive mentions and thread replies.

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## AI frameworks

To generate replies in a thread, connect your bot to [AI SDK](https://chat-sdk.dev/docs/ai/ai-sdk), [TanStack AI](https://chat-sdk.dev/docs/ai/tanstack-ai), [eve](https://chat-sdk.dev/docs/ai/eve), or [Mastra](https://chat-sdk.dev/docs/ai/mastra).

## Adapters

Browse official, vendor-official, and community adapters on [chat-sdk.dev/adapters](https://chat-sdk.dev/adapters). Learn how to [build your own adapter](https://chat-sdk.dev/docs/contributing/building).

## Adapter catalog

[`@chat-adapter/catalog`](packages/catalog) lists every adapter on chat-sdk.dev with its npm package, maintainer, and supported capabilities. Official and vendor-official entries also include the factory export, peer dependencies, and environment variables needed to set them up. It has no dependencies and imports no adapter code, so you can use it in websites, setup screens, build scripts, and CLIs. chat-sdk.dev and `create-chat-sdk` both read from it.

```bash
npm i @chat-adapter/catalog
```

```typescript
import {
  getFeatureSupport,
  getSecretEnvVars,
  listAdapters,
} from "@chat-adapter/catalog";

const streamingAdapters = listAdapters({ type: "platform" }).filter(
  (adapter) => getFeatureSupport(adapter, "streaming").status === "yes"
);

const slackSecrets = getSecretEnvVars("slack").map((envVar) => envVar.key);
```

See the [Adapter Catalog docs](https://chat-sdk.dev/docs/adapter-catalog) for the full API.

## Observability

Trace a webhook through its handler to the outgoing reply, or use metrics to track latency, errors, and dropped messages across requests. Install the optional OpenTelemetry API peer and add `telemetry` to your bot:

```bash
npm install @opentelemetry/api@^1.9.0
```

```typescript
import { Chat } from "chat";
import { OpenTelemetry } from "chat/otel";
import { createSlackAdapter } from "@chat-adapter/slack";
import { createRedisState } from "@chat-adapter/state-redis";

const bot = new Chat({
  userName: "mybot",
  adapters: { slack: createSlackAdapter() },
  state: createRedisState(),
  telemetry: new OpenTelemetry(),
});
```

`chat/otel` uses your application's tracer and meter providers. Configure exporters at server startup, not in `new Chat()`. See the [Observability docs](https://chat-sdk.dev/docs/observability) for setup, logging, and debugging guides.

## Features

- [**Event handlers**](https://chat-sdk.dev/docs/usage) — mentions, messages, reactions, button clicks, slash commands, modals
- [**AI streaming**](https://chat-sdk.dev/docs/streaming) — stream LLM responses with native Slack streaming, Telegram private chat draft previews, and post+edit fallback
- [**Cards**](https://chat-sdk.dev/docs/cards) — JSX-based interactive cards (Block Kit, Adaptive Cards, Google Chat Cards)
- [**Actions**](https://chat-sdk.dev/docs/actions) — handle button clicks and dropdown selections
- [**Modals**](https://chat-sdk.dev/docs/modals) — form dialogs with text inputs, dropdowns, and validation
- [**Slash commands**](https://chat-sdk.dev/docs/slash-commands) — handle `/command` invocations
- [**Emoji**](https://chat-sdk.dev/docs/emoji) — type-safe, cross-platform emoji with custom emoji support
- [**File uploads**](https://chat-sdk.dev/docs/files) — send and receive file attachments
- [**Direct messages**](https://chat-sdk.dev/docs/direct-messages) — initiate DMs programmatically
- [**Ephemeral messages**](https://chat-sdk.dev/docs/ephemeral-messages) — user-only visible messages with DM fallback
- [**Overlapping messages**](https://chat-sdk.dev/docs/concurrency) - burst, queue, debounce, drop, or process concurrent messages on the same thread

## AI Coding Agents

If you use an AI coding agent such as OpenAI Codex, Claude Code, or Cursor, install the Chat SDK skill so it knows the SDK APIs, adapter patterns, and project conventions before writing code.

```bash
npx skills add vercel/chat
```

The skill references bundled documentation in `node_modules/chat/docs`, plus adapter guides and starter templates in the published package.

You can also install the [Vercel Plugin](https://vercel.com/plugin) for a broader agent toolkit. It includes the Chat SDK skill alongside specialist agents, slash commands, and more:

```bash
npx plugins add vercel/vercel-plugin
```

For agent-readable documentation, see [chat-sdk.dev/llms.txt](https://chat-sdk.dev/llms.txt) (page index) or [chat-sdk.dev/llms-full.txt](https://chat-sdk.dev/llms-full.txt) (full text).

## Documentation

Full documentation is available at [chat-sdk.dev/docs](https://chat-sdk.dev/docs) and guides are available in the [Vercel Knowledge Base](https://vercel.com/kb/chat-sdk).

## Contributing

All contributions to Chat SDK must follow [CONTRIBUTING.md](./.github/CONTRIBUTING.md). Read it before opening an issue or pull request.

## Support

For help or questions, see [SUPPORT.md](./.github/SUPPORT.md).

To report a security vulnerability, see [SECURITY.md](./.github/SECURITY.md).

## License

MIT

[![Made by Vercel](https://img.shields.io/badge/Made%20By%20Vercel-000?style=flat-square&logo=vercel&logoColor=white&labelColor=000&color=000)](https://vercel.com)
