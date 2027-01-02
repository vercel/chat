# @chat-adapter/catalog

## 4.50.0

### Minor Changes

- 413d49f: Use `sourceUrl` to link to an adapter's source code on GitHub. The existing `readme` field remains available as a deprecated alias.
- 4b1d343: Filter `listAdapters()` by npm package name or by the features your app needs. Set `includePartial: true` to accept partial support for any requested feature.
  
  Use `isCatalogSlug()` to narrow a string to `CatalogSlug`, including community adapters. `getCatalogEntry()` now returns a defined entry for known slugs.

### Patch Changes

- 782c66c: Handle edits and deletions of GitHub issue comments, pull request conversation comments, and inline review comments with `onMessageUpdated` and `onMessageDeleted`.
- bd5a036: Fetch individual GitHub issue, pull request, and review comments with `fetchMessage(threadId, messageId)`. The GitHub adapter now accepts Unicode emoji when adding and removing reactions. `fetchThread` returns a `github:owner/repo` channel ID that you can pass directly to `fetchChannelInfo`.
- ee7989b: Subscribe your GitHub webhook to **Issues** to receive newly opened issues as messages in the same thread as their comments. The opening message includes the original issue in `message.raw.issue`. Use the thread ID to fetch or react to the opening message.
- fe22473: Mark GitHub link buttons as partially supported. The adapter renders them as Markdown links in comments.
- e16ccfc: Add Atlassian's vendor-official Jira adapter (`@atlassian/jira-chat-sdk-adapter`) to the catalog and `create-chat-sdk`.
- 8c1466e: Use `bot.history.channel.listMessages()` to read top-level comments on a Linear issue. Replies stay in their comment threads.
- a095422: Handle edits and deletions of Linear issue comments with `onMessageUpdated` and `onMessageDeleted` in `comments` mode. Use `fetchMessage()` to read a single comment and `thread.channel.fetchMetadata()` to get the issue title, identifier, and URL.
- 8415b8c: Send and receive files in Linear comments and agent sessions. Pass `files` to `thread.post()` to upload them, and read uploads from `message.attachments` with `fetchData()`, including after a message waits in a queue.
  
  Editing a comment's text keeps its files, unless the new text contains Linear upload links of its own. Pass `files` to replace them, or `files: []` to remove them.
  
  Adapters can return `attachments` from `postMessage()` and `editMessage()` so the sent message includes the files the platform stored.
- abffe0b: Use `LINEAR_MODE` to select `comments` or `agent-sessions` when you omit `mode`. The Linear adapter now fetches the issue state, assignee, and labels in parallel for `message.subject`.
- 9fe14f4: Handle reactions on Linear issue comments with `onReaction`, and remove the bot's own reactions with `removeReaction`. To receive reactions, enable **Emoji reactions** in your Linear webhook settings.
  
  `addReaction` now succeeds if the bot already added the reaction, and accepts SDK names, Unicode emoji, and Linear names in colons, such as `:tada:`.
  
  Adapters can pass `claim` to `chat.processReaction()` to check for duplicate deliveries right before handlers run.
- 87b7bd0: Replace promotional and overstated vendor-official adapter descriptions in `@chat-adapter/catalog` with neutral, factual wording.
- c3d68d9: Correct feature filters for Slack's native client, Google Chat message lookup, X user lookup, and list and queue support in the built-in state adapters. Update card rendering, Discord command responses, WhatsApp history, and XChat endpoint support to match the adapters.
- 1433a73: Add the vendor-official Postilon adapter `@postilon/chat-sdk-adapter` to the catalog and `create-chat-sdk`.
- c490961: Add Rizamo as a vendor-official adapter (`@rizamo/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec.
- c1408fc: Add Samva's vendor-official adapter (`@samva/chat-adapter`) to the catalog and `create-chat-sdk` for email and WhatsApp bots.
- f173779: Preserve plain text in Teams Graph reads and include the last edit time in message history. The Teams webhook parser now reads nested Adaptive Card action IDs and matches bot mentions case-insensitively. The adapter catalog now lists Teams as supporting select menus.
- 8ca220d: The Telegram adapter reports `edited_message`, `edited_channel_post`, and `edited_business_message` updates to `onMessageUpdated`. It used to send edits through the new message path with the original message ID, so the Chat dedupe dropped an edit made within 10 minutes and handled a later one as a new message. Edits also started a typing indicator in private chats. Telegram sends only the new version, so `previousMessage` is `undefined`. Edits no longer start typing or run slash commands. The adapter reports caption edits immediately. If the album is still pending, the combined message includes the updated caption.
  
  The catalog lists Telegram message edit events as supported.
- 3124d0c: Fix WhatsApp cards that silently dropped tables, charts, and inline links. Tables and charts now render as ASCII tables in code blocks, and inline links render as `Label: url`. When a card with reply buttons exceeds WhatsApp's 1024-character body limit, tables and charts lose rows before other text is truncated. The adapter catalog now lists partial table support for WhatsApp.

## 4.49.0

### Minor Changes

- dcc6517: Expose Vercel Connect setup through `CatalogAdapter.vercelConnect`. `create-chat-sdk` now reads this metadata to configure supported adapters. Use `--adapter resend --connect` to scaffold a Resend bot with managed credentials and forwarded webhooks. Set `RESEND_CONNECTOR` and replace the generated `fromAddress` with a verified sender address.

## 4.48.0

### Patch Changes

- 4259613: Stream posted and edited Chat SDK cards as `data-card` parts in `@chat-adapter/web` and add verified same-request interactive card actions.
  
  - `WebAdapter.postMessage()` and `WebAdapter.editMessage()` now emit `data-card` events (`WebCardData = CardElement`) keyed by message ID when passed a `CardElement` or `{ card, fallbackText }`. With `protocol: "ag-ui"`, cards arrive as `CUSTOM` events named `"card"` with `value: { id, card }`. Note: `{ card, fallbackText }` now streams as a `data-card` part instead of a plain text part (`fallbackText` still populates `SentMessage.text` and persisted thread history).
  - `WebAdapter.editMessage()` supports replacing cards during the active request for the matching thread; non-card edits continue to throw `NotImplementedError`, and writes to a different thread or after the request closes throw an error.
  - `WebDataParts` gains `card: WebCardData`, so `useChat<WebUIMessage>()` narrows `part.type === "data-card"` to `CardElement`.
  - Before emitting a card, the adapter filters `visibleTo` buttons for the resolved user ID, removes empty `Actions` rows left by that filter, strips `visibleTo` and raw `callbackUrl` fields, and stores the card's enabled button actions, select options, and input IDs in the state adapter for 7 days.
  - `WebAdapter.handleWebhook()` now accepts `application/json` `{ type: "action", conversationId, messageId, actionId, value?, values?, runId? }` requests authenticated by `getUser` and verified against the stored card controls (including `Select` and `RadioSelect` option values in `values`, rejecting unknown, forged, disabled, or hidden controls with HTTP 403 and non-JSON MIME types with HTTP 415). Verified actions dispatch to `chat.processAction()` inside an SSE stream so `onAction` handlers can edit the card in place and post follow-up replies, and tokenized `callbackUrl` buttons fire their server-side callback POST during the request.
  - `@chat-adapter/web/react`, `@chat-adapter/web/vue`, and `@chat-adapter/web/svelte` expose `sendAction` (serialized against `sendMessage` and `regenerate`), reactive `isActionPending`, and `sendWebAction` to post card actions and apply in-place `data-card` updates and streamed replies onto `messages`.
  - `Chat.handleActionEvent()` debug logs now record `userId` instead of `userName` to avoid logging display names on incoming actions.
  - Update `@chat-adapter/catalog` capabilities for `@chat-adapter/web` to reflect client-rendered `data-card` support and card-only in-request `editMessage`.

## 4.47.0

## 4.46.0

### Patch Changes

- 66f2672: Add the community Chatwoot adapter `chat-adapter-chatwoot` to the catalog.
- 82b401c: Add Hibira Live Chat as a vendor-official adapter (`@hibira-io/chat-adapter`) to the catalog, docs listing, and CLI scaffold spec.
- a7e2745: Add the community Supergreen adapter `chat-adapter-supergreen` to the catalog.
- e490e84: Add the vendor-official Wati adapter `@wati-io/chat-sdk-adapter` to the catalog and `create-chat-sdk`.
- 9faccfa: Add the vendor-official Wayza adapter `@wayza/chat-adapter` to the catalog and `create-chat-sdk`.
- 66f2672: Add the community WhatsApp adapter `chat-adapter-wwebjs`, built on whatsapp-web.js, to the catalog.

## 4.45.0

### Patch Changes

- 09cb11e: Add Adeli as a vendor-official adapter (`@adeli/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec.
- 50c1116: Correct three Meta adapter entries. Messenger: fields render as plain text, message history comes from an in-memory cache of received and sent messages, there is no mention detection, and the adapter has no custom API endpoint option. Instagram: message history comes from an in-memory cache of received and sent messages. WhatsApp: message history comes from the thread history that Chat SDK persists in the state adapter.
- 0801548: Point the Photon vendor-official adapter at `@photon-ai/chat-adapter`, which replaces `@photon-ai/chat-adapter-imessage`. The catalog entry, docs page, and CLI scaffold now use `createPhotonAdapter` and the `PHOTON_*` environment variables.
- e5e5206: Add the community Rocket.Chat adapter `chat-adapter-rocketchat` to the catalog.
- a6ec788: Add the community Signal adapter `@stibbons/chat-adapter-signal` to the catalog.
- 6e0bba3: The Teams adapter reports edited messages to `onMessageUpdated`. It used to drop Teams `messageUpdate` activities, so a bot never saw an edit. The updated message has `isMention` set from its mention entities, like a new message. Teams sends only the new version, so `previousMessage` is `undefined`. Undeletes are still ignored.
  
  Webhook options are now scoped to each request instead of the activity id, so an edit that reuses its message's id no longer loses its `waitUntil` while the original message is still being handled.
  
  In a DM, a stream posted from `onMessageUpdated` goes out as its own message instead of being written into the reply to the original message, which may still be streaming.
  
  The catalog lists Teams message edit events as partial, because channel edits haven't been checked against captured traffic.
- 0471806: **Zoom Team Chat community adapter**
  
  - Lists the independently maintained `zoom-chat-adapter` package for Zoom Team Chat, including its source repository and capability matrix.
  - Adds setup and usage documentation for Zoom Marketplace credentials, HMAC-SHA256 webhook verification, channel and DM messaging, formatting, and thread IDs.
  - Documents the current capabilities and limits: post, edit, delete, post+edit streaming, direct-only threaded replies, no reactions or message history, no thread subscription, and no webhook for DM thread replies.

## 4.44.0

### Patch Changes

- 6300fe4: Add a `persistThreadHistory` option to the Telegram adapter. It defaults to `true`, so nothing changes unless you set it. With `false`, the Chat SDK stops saving Telegram messages in the state adapter, both incoming messages and the bot's own posts, for apps that keep their own transcript. `persistThreadHistory` is now typed `boolean`, so a subclass can also override it.

## 4.43.0

### Minor Changes

- 115cd39: Add `@chat-adapter/gitlab` for merge request and issue comment threads on GitLab.com, GitLab Self-Managed, and GitLab Dedicated. It verifies webhooks with a signing token or secret token, replies inside each comment's discussion, handles emoji reactions, uploads files, and resolves `message.subject` to the parent merge request or issue. Registers the adapter in `@chat-adapter/catalog` and the `create-chat-sdk` CLI scaffold, and adds GitLab emoji platform support.

### Patch Changes

- 9ff2537: List `@microsoft/teams.graph` as a peer dependency of the Teams adapter, which now constructs a Graph client at runtime.
- 228b30d: Add WhatsApp and RCS typing indicators through Twilio's Messaging v3 Indicators API, with a `messagingApiUrl` option to override its base URL. On WhatsApp, Twilio marks the referenced message as read. `TwilioApiError` messages now include the Twilio error code and message when the response body is JSON.
- 2e7e0ef: The Web adapter's server entry no longer depends on the AI SDK at runtime, and a new `protocol` option lets it speak AG-UI (`protocol: "ag-ui"`) for TanStack AI and other AG-UI clients. The default stays `"ai-sdk"`. `ai` is now an optional peer dependency, needed only for the `react`, `vue`, and `svelte` helpers.
  
  `message.raw` is now typed as the new `WebMessage` type instead of the AI SDK `UIMessage`. A `UIMessage` is still assignable to `WebMessage`, but part fields other than `type` are typed `unknown`. If your handler reads typed part fields with the `"ai-sdk"` protocol, cast with `message.raw as UIMessage`.
  
  Request handling is stricter and handles retries:
  
  - The last entry in `messages` must be a user message. Bodies ending in an assistant or tool message, such as client-side tool results, now get a 400 instead of being silently ignored.
  - A conversation id (`id` with `"ai-sdk"`, `threadId` with `"ag-ui"`) that is present but not a string gets a 400 instead of a new conversation.
  - Resending the same user message, as regenerate in `useChat` or reload in TanStack AI does, now runs the handler again instead of being dropped as a duplicate. History keeps the earlier reply and stores the repeated message a second time.
  - A body shaped for the other protocol gets a 400 that names the `protocol` option.

## 4.42.0

### Minor Changes

- daaa0ac: Add `@chat-adapter/catalog`, a zero-dependency catalog of every adapter on chat-sdk.dev. It lists official, vendor-official, and community adapters with their npm package, maintainer, README, and capability support, plus the factory export, peer dependencies, and environment variables for official and vendor-official adapters. New helpers include `listAdapters()`, `getCatalogEntry()`, and `getFeatureSupport()`.
  
  The `chat/adapters` subpath is now deprecated. It re-exports the original API from `@chat-adapter/catalog`, so existing imports keep working. Its `ADAPTERS` keeps alphabetical key order, and its `CatalogAdapter` type accepts objects without the new `features` and `readme` fields. In `@chat-adapter/catalog`, `ADAPTERS` follows chat-sdk.dev listing order and `CatalogAdapter` requires both fields. `create-chat-sdk` reads adapter metadata from `@chat-adapter/catalog`.
  
  `getAdapter()` and `listEnvVars()` now return `undefined` and `[]` for inherited object keys such as `"toString"`, instead of returning `Object.prototype` members.
