[![TikTok adapter for Chat SDK](https://chat-sdk.dev/en/adapters/official/tiktok/og)](https://chat-sdk.dev/adapters/official/tiktok)

# @chat-adapter/tiktok

> npm package: [`@chat-adapter/tiktok`](https://www.npmjs.com/package/@chat-adapter/tiktok)

[![Agent Stack](https://img.shields.io/badge/Agent%20Stack-000?style=flat-square&logo=vercel&logoColor=FFF&labelColor=000&color=000)](https://vercel.com/kb/agent-stack)
[![MIT License](https://img.shields.io/badge/License-MIT-000?style=flat-square&logo=opensourceinitiative&logoColor=white&labelColor=000&color=000)](../../LICENSE)

TikTok adapter for [Chat SDK](https://chat-sdk.dev). Receive text comments on your public videos, reply as the owner, and read each conversation's history with the TikTok API for Business.

Documentation: [chat-sdk.dev/adapters/official/tiktok](https://chat-sdk.dev/adapters/official/tiktok) · Guides: [vercel.com/kb/chat-sdk](https://vercel.com/kb/chat-sdk)

## Installation

```bash
pnpm add chat @chat-adapter/tiktok @chat-adapter/state-memory
```

## Scaffold with the CLI

To start a new project with TikTok and in-memory state:

```bash
npx create-chat-sdk@latest my-bot --adapter tiktok memory
```

## TikTok setup

Request the **Get Business Comment** and **Manage Business Comment** [permissions](https://business-api.tiktok.com/portal/docs/permission-scope/v1.3) for your app. Have the account owner grant `comment.list` and `comment.list.manage`, then set these server-side environment variables:

| Variable | Value |
| --- | --- |
| `TIKTOK_BUSINESS_ID` | Account `open_id` from `/tt_user/oauth2/token/` |
| `TIKTOK_ACCESS_TOKEN` | Access token from the same response, unless you pass `accessToken` directly |
| `TIKTOK_APP_SECRET` | Developer app secret for webhook verification |
| `TIKTOK_UNIQUE_IDENTIFIER` | `unique_identifier` from a [comment by the video owner](https://business-api.tiktok.com/portal/docs/get-comments-on-an-owned-video/v1.3) (`owner: true`). The adapter uses this to ignore the account's own messages. |

[Access tokens expire after 24 hours](https://business-api.tiktok.com/portal/docs/accounts-api-authentication/v1.3). Keep the refresh token on the server and renew the access token at `/tt_user/oauth2/refresh_token/`. Pass `accessToken` as a string or a function returning `string | Promise<string>` on each API request. The adapter doesn't renew tokens for you.

## Usage

Set `dedupeTtlMs` to cover [TikTok's 72-hour retry window](https://business-api.tiktok.com/portal/docs/accounts-api-webhooks-guide/v1.3). In production, use a [persistent state adapter](https://chat-sdk.dev/adapters) shared across instances to retain subscriptions and deduplication records.

```typescript
import { createMemoryState } from "@chat-adapter/state-memory";
import { createTikTokAdapter } from "@chat-adapter/tiktok";
import { Chat } from "chat";

export const bot = new Chat({
  userName: "myshop",
  adapters: { tiktok: createTikTokAdapter() },
  dedupeTtlMs: 72 * 60 * 60 * 1000,
  state: createMemoryState(),
});

bot.onNewMessage(/\bhours\b/i, async (thread) => {
  await thread.subscribe();
  await thread.post("We're open Monday through Friday, 9 am to 5 pm.");
});

bot.onSubscribedMessage(async (thread, message) => {
  if (/\bweekends?\b/i.test(message.text)) {
    await thread.post("We're closed on weekends.");
  }
});
```

Deploy a [webhook route](https://chat-sdk.dev/adapters/official/tiktok#quick-start) that passes the original request to `bot.webhooks.tiktok(request)`. [Register the callback for your developer app](https://business-api.tiktok.com/portal/docs/subscribe-to-tiktok-account-webhook-events-via-webhooks-api/v1.3) with `event_type: "COMMENT"` and your route's public HTTPS URL. TikTok sends [comment updates](https://business-api.tiktok.com/portal/docs/comment-update-event/v1.3) for public videos and photo posts.

Each video is a channel. A top-level comment starts a thread (`tiktok:{businessId}:{videoId}:{rootCommentId}`). The adapter follows parent IDs to group nested replies in that thread. `thread.post()` always replies to the top-level comment.

`thread.allMessages` includes the public root comment and its replies. Images appear in `message.attachments`. The adapter buffers streams and posts one text reply of up to 1,200 characters. It doesn't support direct messages, edits, deletions, or reactions.

## AI Coding Agents

If you use an AI coding agent such as OpenAI Codex, Claude Code, or Cursor, install the Chat SDK skill so it knows the SDK APIs, adapter patterns, and project conventions before writing code.

```bash
npx skills add vercel/chat
```

The skill references bundled documentation in `node_modules/chat/docs`, plus adapter guides and starter templates in the published package.

You can also install the [Vercel Plugin](https://vercel.com/docs/agent-resources/vercel-plugin) for a broader agent toolkit: it includes the Chat SDK skill alongside specialist agents, agent slash commands, and more:

```bash
npx plugins add vercel/vercel-plugin
```

The plugin is optional; the skill alone is enough to build with Chat SDK.

For agent-readable documentation, see [chat-sdk.dev/llms.txt](https://chat-sdk.dev/llms.txt) (page index) or [chat-sdk.dev/llms-full.txt](https://chat-sdk.dev/llms-full.txt) (full text).

## License

MIT
