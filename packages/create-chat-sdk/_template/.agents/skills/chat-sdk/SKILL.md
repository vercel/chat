---
name: chat-sdk
description: Build multi-platform chat bots with Chat SDK (`chat` npm package). Use when developers want to scaffold a bot with create-chat-sdk, build a Slack, Teams, Google Chat, Discord, Telegram, GitHub, Linear, or WhatsApp bot, handle mentions, direct messages, subscribed threads, reactions, slash commands, cards, modals, files, or AI streaming, set up webhook routes or multi-adapter bots, send rich cards or streamed AI responses to chat platforms, or develop and test custom platform or state adapters.
license: MIT
---

# Chat SDK

Unified TypeScript SDK for building chat bots across Slack, Microsoft Teams, Google Chat, Discord, Telegram, GitHub, Linear, WhatsApp, and more. Write your bot logic once, deploy everywhere.

## Scaffold a new project

Use `create-chat-sdk` to scaffold a basic Next.js bot project without prompts. Run `npx create-chat-sdk --help` to see the available options and how the CLI works.

## Start with Chat SDK documentation

When Chat SDK is installed, start with the docs in `node_modules/chat/docs/` and the open source templates in `node_modules/chat/resources/templates.json`.

If those paths are missing, check whether `chat` is a direct dependency. An adapter may depend on `chat` without exposing it at `node_modules/chat/`.

You can also read the [Chat SDK docs](https://chat-sdk.dev/docs) online.

## Connect to an eve agent

Use `chatSdkChannel` from `eve/channels/chat-sdk` when the project uses eve and needs custom Chat SDK handlers or an adapter for a platform without a built-in eve channel. Keep the project's existing agent loop unless the developer asks to change it.

Register handlers on the returned `bot`, pass `thread` and `idempotencyKey: message.id` to `send`, and export `channel` as the default. See the [eve integration guide](https://chat-sdk.dev/docs/ai/eve) and the [Slack and Linear example](https://github.com/vercel/chat/tree/main/examples/eve-with-chat-sdk).

## Available resources

### Find guides and Vercel docs

Use the Vercel CLI with `npx` to search for the task or platform you're working on:

- Run `npx vercel@latest kb search "Chat SDK Slack"` to find Slack bot guides in the [Vercel Knowledge Base](https://vercel.com/kb/chat-sdk).
- Run `npx vercel@latest docs search "Chat SDK"` to find documentation on using Chat SDK on Vercel.

To read a result as Markdown, pass its URL to `npx vercel@latest kb inspect <url>` for a guide or `npx vercel@latest docs inspect <url>` for a docs page.

<!-- RESOURCES:START -->

### Templates

Listed in `node_modules/chat/resources/templates.json`:

- **Chat SDK Liveblocks Bot** — Build a bot that you can engage with inside Liveblocks. (https://vercel.com/templates/next.js/chat-sdk-liveblocks-bot)
- **Durable iMessage Agent** — Durable iMessage agent powered by the Sendblue adapter. (https://vercel.com/templates/nitro/durable-imessage-ai-agent)
- **Knowledge Agent** — Open source file-system and knowledge based agent template. Build AI agents that stay up to date with your knowledge base. (https://vercel.com/templates/nuxt/chat-sdk-knowledge-agent)
- **Community Agent** — Open source AI-powered Slack community management bot with a built-in Next.js admin panel. Uses Chat SDK, AI SDK, and Vercel Workflow. (https://vercel.com/templates/next.js/chat-sdk-community-agent)
- **Caltext** — iMessage calorie tracking assistant powered by AI. (https://vercel.com/templates/hono/caltext)

<!-- RESOURCES:END -->

## Chat SDK adapters

### Build and test a platform adapter

Follow [Building an adapter](https://chat-sdk.dev/docs/contributing/building) to implement `Adapter<TThreadId, TRawMessage>` from `chat`. Verify incoming webhooks before dispatching events. For outgoing messages, use `extractCard()` and `extractFiles()` from `@chat-adapter/shared` to handle cards and file uploads.

Use the [Vitest helpers](https://chat-sdk.dev/docs/contributing/testing) from `@chat-adapter/tests`:

- Use `threadIdContract()` to check that `decodeThreadId(encodeThreadId(id))` returns the original ID. Include malformed IDs and IDs from another platform in `invalidIds`.
- Initialize the adapter with `createMockChatInstance()` and call `handleWebhook()` with a request built from a sanitized message fixture. Assert that `processMessage()` receives the expected thread ID and message. If the adapter passes a lazy message factory, await its result before checking the message.

### Adapter directory

See the 'Official Adapters', 'Vendor-Official Adapters', and 'Community Adapters' sections in the [Chat SDK llms.txt file](https://chat-sdk.dev/llms.txt) for the current list of official, vendor-official, and community adapters.

### Adapter catalog package

`@chat-adapter/catalog` is a zero-dependency static catalog of official, vendor-official, and community adapters. It replaces the deprecated `chat/adapters` subpath, which still re-exports the original API.

Agents can import `listAdapters`, `getCatalogEntry`, `getFeatureSupport`, `ADAPTERS`, `ADAPTER_NAMES`, `getAdapter`, `isAdapterSlug`, `listEnvVars`, `getSecretEnvVars`, and metadata types like `CatalogAdapter`, `CatalogEntry`, and `AdapterSlug` without importing any adapter implementation package.

Use it for:
- Listing adapter slugs, names, npm packages, maintainers, groups, and platform vs state types.
- Checking which capabilities an adapter supports, such as streaming, modals, or distributed locking.
- Building setup or onboarding flows that need package names, peer dependencies, and install guidance before any adapter is installed.
- Discovering required, optional, and credential-mode environment variables for official and vendor-official adapters, including which variables are secrets.
- Keeping adapter docs and metadata aligned with the catalog when adding or updating a listed adapter.