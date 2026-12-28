[![Google Reviews adapter for Chat SDK](https://chat-sdk.dev/en/adapters/official/google-reviews/og)](https://chat-sdk.dev/adapters/official/google-reviews)

# @chat-adapter/google-reviews

> npm package: [`@chat-adapter/google-reviews`](https://www.npmjs.com/package/@chat-adapter/google-reviews)

Receive new and updated Google Business Profile reviews through authenticated Pub/Sub pushes. Each location is a channel and each review is a thread with one public owner reply.

Documentation: [Google Reviews setup](https://chat-sdk.dev/adapters/official/google-reviews) | Guides: [Chat SDK](https://vercel.com/kb/chat-sdk)

## Installation

```bash
pnpm add chat @chat-adapter/google-reviews @chat-adapter/state-memory
```

Add Google Reviews to an existing app. The `npx create-chat-sdk@latest` starter doesn't include an approval step for public replies, so it doesn't offer this adapter. See the [adapters directory](https://chat-sdk.dev/adapters) for other platforms.

## Receive reviews

Follow the [platform setup](https://chat-sdk.dev/adapters/official/google-reviews#platform-setup) to authorize a Business Profile manager and configure a wrapped, authenticated Pub/Sub subscription. Use Node.js 20 or later.

```typescript
import { Chat } from "chat";
import { createGoogleReviewsAdapter } from "@chat-adapter/google-reviews";
import { createMemoryState } from "@chat-adapter/state-memory";

export const bot = new Chat({
  userName: "my-bot",
  adapters: {
    "google-reviews": createGoogleReviewsAdapter(),
  },
  state: createMemoryState(),
});

bot.onNewMessage(async (thread) => {
  console.info("New review", thread.id);
});

bot.onMessageUpdated(async (thread) => {
  console.info("Updated review", thread.id);
});

export async function POST(request: Request): Promise<Response> {
  return bot.webhooks["google-reviews"](request);
}
```

The memory state adapter keeps subscriptions and locks in process memory, which suits local development. Use [Redis](https://chat-sdk.dev/adapters/official/redis) or [PostgreSQL](https://chat-sdk.dev/adapters/official/postgres) in production.

`thread.post(text)` creates or replaces the public owner reply. Use the returned message to edit or delete the reply. Obtain [prior specific and express consent](https://developers.google.com/my-business/content/policies) before automating replies.

## Resources for coding agents

Install the Chat SDK skill with `npx skills add vercel/chat`. See [llms.txt](https://chat-sdk.dev/llms.txt) or [llms-full.txt](https://chat-sdk.dev/llms-full.txt) for the documentation.
