# create-chat-sdk

## 0.9.0

### Minor Changes

- 4b37006: Choose **Astro** at the framework prompt or pass `--framework astro` to create a webhook-only bot that runs on Node.js or Vercel.
- 98c1e34: Choose **Express** at the framework prompt or pass `--framework express` to create a webhook-only TypeScript bot. The template requires Node.js 22.18.0 or later.
- bff84a0: Pass `--ai --adapter github --github-tools` or select GitHub Tools at the prompt to let an AI SDK or TanStack AI bot read issues and pull requests in the current GitHub repository.
- abecc91: Choose **Hono** at the framework prompt or pass `--framework hono` to create a webhook-only TypeScript bot. The starter requires Node.js 22.18.0 or later.
- ab7bc00: Create a webhook-only Chat SDK bot with Nuxt by choosing **Nuxt** at the framework prompt or passing `--framework nuxt`. Next.js remains the default.
- 77a5207: Pass `--ai` to create a streaming agent with AI SDK, or `--ai tanstack` to use TanStack AI. Both starters include thread history, cancellation, and a sample tool. Omit the flag to keep the echo bot.
- 2b6b6f4: Choose **TanStack Start** at the framework prompt or pass `--framework tanstack-start` to create a webhook-only bot with React, Vite, and Nitro. Next.js remains the default.

### Patch Changes

- 735eedf: New project READMEs show how to search Vercel docs and the Knowledge Base without logging in and how to use AI Gateway without a Vercel project.
- 5ce4466: Use `bot.getWebhook(platform)` to look up a webhook handler from a route parameter. It returns `undefined` for unregistered keys. New Next.js, Nuxt, and TanStack Start projects use this lookup in their webhook routes.
  
  Use `await attachmentToFile(attachment)` to send an incoming attachment through `files`. It uses the available bytes or calls `fetchData()` without fetching the URL directly.
- e16ccfc: Add Atlassian's vendor-official Jira adapter (`@atlassian/jira-chat-sdk-adapter`) to the catalog and `create-chat-sdk`.
- 1433a73: Add the vendor-official Postilon adapter `@postilon/chat-sdk-adapter` to the catalog and `create-chat-sdk`.
- c490961: Add Rizamo as a vendor-official adapter (`@rizamo/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec.
- c1408fc: Add Samva's vendor-official adapter (`@samva/chat-adapter`) to the catalog and `create-chat-sdk` for email and WhatsApp bots.
- 326e6a3: Ship the `chat-sdk` agent skill with `chat`, `@chat-adapter/shared`, and `@chat-adapter/tests` so pnpm can discover it in direct dependencies. The skill now includes guidance on building and testing platform adapters.

## 0.8.0

### Minor Changes

- dcc6517: Expose Vercel Connect setup through `CatalogAdapter.vercelConnect`. `create-chat-sdk` now reads this metadata to configure supported adapters. Use `--adapter resend --connect` to scaffold a Resend bot with managed credentials and forwarded webhooks. Set `RESEND_CONNECTOR` and replace the generated `fromAddress` with a verified sender address.

## 0.7.2

### Patch Changes

- 82b401c: Add Hibira Live Chat as a vendor-official adapter (`@hibira-io/chat-adapter`) to the catalog, docs listing, and CLI scaffold spec.
- e490e84: Add the vendor-official Wati adapter `@wati-io/chat-sdk-adapter` to the catalog and `create-chat-sdk`.
- 9faccfa: Add the vendor-official Wayza adapter `@wayza/chat-adapter` to the catalog and `create-chat-sdk`.

## 0.7.1

### Patch Changes

- 09cb11e: Add Adeli as a vendor-official adapter (`@adeli/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec.
- 0801548: Point the Photon vendor-official adapter at `@photon-ai/chat-adapter`, which replaces `@photon-ai/chat-adapter-imessage`. The catalog entry, docs page, and CLI scaffold now use `createPhotonAdapter` and the `PHOTON_*` environment variables.

## 0.7.0

### Minor Changes

- 115cd39: Add `@chat-adapter/gitlab` for merge request and issue comment threads on GitLab.com, GitLab Self-Managed, and GitLab Dedicated. It verifies webhooks with a signing token or secret token, replies inside each comment's discussion, handles emoji reactions, uploads files, and resolves `message.subject` to the parent merge request or issue. Registers the adapter in `@chat-adapter/catalog` and the `create-chat-sdk` CLI scaffold, and adds GitLab emoji platform support.

## 0.6.0

### Minor Changes

- f635dbe: Add a Twitch adapter. It reads channel chat through EventSub webhooks, replies with the Helix Chat API as a bot account, deletes messages as a moderator, and sends and receives whispers. The `chat/adapters` catalog and `create-chat-sdk` now include Twitch.

### Patch Changes

- daaa0ac: Add `@chat-adapter/catalog`, a zero-dependency catalog of every adapter on chat-sdk.dev. It lists official, vendor-official, and community adapters with their npm package, maintainer, README, and capability support, plus the factory export, peer dependencies, and environment variables for official and vendor-official adapters. New helpers include `listAdapters()`, `getCatalogEntry()`, and `getFeatureSupport()`.
  
  The `chat/adapters` subpath is now deprecated. It re-exports the original API from `@chat-adapter/catalog`, so existing imports keep working. Its `ADAPTERS` keeps alphabetical key order, and its `CatalogAdapter` type accepts objects without the new `features` and `readme` fields. In `@chat-adapter/catalog`, `ADAPTERS` follows chat-sdk.dev listing order and `CatalogAdapter` requires both fields. `create-chat-sdk` reads adapter metadata from `@chat-adapter/catalog`.
  
  `getAdapter()` and `listEnvVars()` now return `undefined` and `[]` for inherited object keys such as `"toString"`, instead of returning `Object.prototype` members.

## 0.5.0

### Minor Changes

- 961cf45: Generate Linear Connect bots with explicit agent-session mode and setup guidance. Recommend agent sessions once during initialization when a token resolver and webhook verifier are configured without a mode, while preserving the adapter's comments default.
- 139d337: Support Vercel Connect in the Teams adapter with lazy app identity resolution and custom webhook verification. Ensure custom Bot Framework and Graph token factories take precedence over client-secret environment variables.
  
  Add Teams to `create-chat-sdk --connect` and interactive Connect scaffolding, including the helper, connector environment variable, and setup documentation.

### Patch Changes

- 1136c96: Tailor generated README setup instructions to Connect-forwarded and native webhooks, including projects that use both.

## 0.4.0

### Minor Changes

- a0cba02: Add Vercel Connect credential resolvers and custom webhook verification to the Discord adapter, with `create-chat-sdk --connect` scaffolding for Discord bots.
- 06b04ac: Add outbound-only Vercel Connect authentication for Notion while retaining native webhook verification and scaffolding.
- 7a1150c: Add outbound-only Vercel Connect authentication for Telegram while retaining native webhook verification or polling.

## 0.3.0

### Minor Changes

- 2a2b2c5: Add a native Instagram Direct Messages adapter with signed webhooks, media, quick replies, story context, reactions, and typed Meta API errors.
- 0ec6a73: Add `@chat-adapter/notion` for Notion page and block comment discussions: webhook HMAC verification, Post+Edit streaming, conversation history, `message.subject` page metadata, plain-text `@userName`/`@botUserId` mention detection, and File Uploads (up to 3 native attachments). Registers the adapter in the `chat/adapters` catalog and `create-chat-sdk` CLI scaffold, and adds Notion emoji platform support.

## 0.2.1

### Patch Changes

- caa6325: Add XChat support to `@chat-adapter/x`, shipped from the new `@chat-adapter/x/chat` subpath so it sits alongside the existing X adapter. The XChat crypto stack (`@xdevplatform/chat-xdk`, `@xdevplatform/xdk`, `juicebox-sdk`) is an optional peer dependency, so existing `@chat-adapter/x` users are unaffected. All cryptography is handled inside the adapter via `@xdevplatform/chat-xdk` (wasm) and all REST goes through the typed `@xdevplatform/xdk` client. Only a bot token and a Juicebox PIN are required: the bot's identity (user id and @handle) is resolved from `GET /2/users/me` at startup.

  - Encrypted send/receive in DMs and groups (webhook push + polling), signature verification on by default; undecryptable or unverified events are dropped
  - Webhook POSTs must carry a valid `x-twitter-webhooks-signature`, which X sends on every delivery. Set `consumerSecret` (or `X_CONSUMER_SECRET`) to receive webhooks, or `disableWebhookVerification` when an upstream layer already verifies them. Polling deployments are unaffected
  - Mention detection from structured mention entities, swipe-replies to the bot, and a plain-text `@handle` fallback; group replies sent as quoted replies
  - `openDM(userId)` starts (or reuses) an encrypted 1:1, running a full key exchange when needed so the bot can message first
  - Media both ways: inbound attachments with lazy download+decrypt, outbound encrypted uploads
  - Edit and delete of the bot's own messages; the first edit of a fresh message is age-gated by `editSafetyDelayMs` (default 5000ms) so receiving clients have stored the original
  - Reactions in and out, read receipts (`sendReadReceipts`, default on), typing keep-alive, configurable group welcome message
  - Cards degrade to text with tappable URL/mention entities plus a URL preview attachment
  - Requests carry a `chat-sdk-xchat/<version>` User-Agent product token so Chat SDK traffic is identifiable in X API request logs (a User-Agent set via `apiHeaders` takes precedence)
  - Registered in the `chat/adapters` catalog and the `create-chat-sdk` CLI scaffold, with a new optional `importPath` catalog field for adapters that ship on a subpath

## 0.2.0

### Minor Changes

- ba375ce: Add Vercel Connect support to the scaffolder. Pass `--connect` (or choose **Vercel Connect** at the new interactive auth-mode prompt) to authenticate the Slack, GitHub, and Linear adapters with a Vercel Connect connector instead of stored provider secrets. The generated `src/lib/bot.ts` spreads the matching helper from `@vercel/connect/chat` into the adapter factory, `@vercel/connect` is added to dependencies, and `.env.example` lists each connector UID (for example `SLACK_CONNECTOR`) plus the recommended `GITHUB_BOT_USER_ID` for GitHub, in place of native secrets.
- ef2542c: add X (Twitter) adapter: reply to public mentions, send and receive direct messages, post and edit from the bot account, and like posts, using the X API v2 with OAuth 2.0 and managed token refresh

### Patch Changes

- 3abdc69: docs(adapters): add Cloudflare Agents as a vendor-official state adapter (`agents/chat-sdk`) to the catalog and docs listing. It is hidden from the create-chat-sdk CLI (Worker/Durable Objects runtime), and the interactive state picker now filters out CLI-incompatible state adapters.
- 0c761f1: docs(adapters): add Dial as a vendor-official adapter (`@getdial/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec
- 24a04d5: docs(adapters): add Photon as a vendor-official adapter (`@photon-ai/chat-adapter-imessage`) to the catalog, docs listing, and CLI scaffold spec

## 0.1.1

### Patch Changes

- d034b8b: docs(adapters): add Linq as a vendor-official adapter (`@linqapp/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec
- 06af3e1: docs(adapters): add Novu as a vendor-official adapter (`@novu/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec

## 0.1.0

### Minor Changes

- 8f3af76: Add the `create-chat-sdk` CLI for scaffolding webhook-only Next.js Chat SDK bot projects. Supports interactive prompts, non-interactive `--adapter` selection from the `chat/adapters` catalog, coding-agent detection with an `--interactive` escape hatch, and generated `src/lib/bot.ts`, `.env.example`, `next.config.ts`, and README output per selected adapter.
