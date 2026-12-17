# AGENTS.md — `@chat-adapter/teams`

Guidance for coding agents working inside the Microsoft Teams adapter
package. The top-level repository [AGENTS.md](../../AGENTS.md) covers
monorepo-wide build, lint, and release rules — read it first. This
file documents the adapter-specific surface, conventions, and pitfalls.

## Overview

`@chat-adapter/teams` connects a Chat SDK bot to a Microsoft Teams
tenant via the Bot Framework + Microsoft Graph. It covers:

- HTTP webhook endpoint at `/api/webhooks/teams` (Bot Framework
  Activity payload, JWT-signed by Microsoft).
- Adaptive Card rendering for cards, modals (Task Modules), and
  inline-action buttons.
- Microsoft Graph fallbacks for fetch/list endpoints the Bot Framework
  doesn't expose.
- Single-tenant and multi-tenant app support, plus channel + DM
  conversations and threaded replies.
- Streaming with the Bot Framework Activity update flow (post a
  placeholder, edit as deltas arrive).

The adapter wraps both transports — Bot Framework for inbound
events/outbound posts and Graph API for richer reads — through a
single `TeamsAdapter` instance.

## Directory layout

```
packages/adapter-teams/
├── src/
│   ├── index.ts             # TeamsAdapter + createTeamsAdapter factory
│   ├── index.test.ts
│   ├── app.ts               # TeamsApp: SDK App that targets per-thread service URLs
│   ├── bridge-adapter.ts    # adapter-side glue between Bot Framework + Chat SDK
│   ├── api/                 # low-level Bot Connector REST primitives
│   ├── cards.ts             # Card / PostableMessage → Adaptive Cards
│   ├── cards-primitives/    # plain-object Adaptive Card primitives
│   ├── cards.test.ts
│   ├── config.ts            # configuration parsing & env resolution
│   ├── errors.ts            # AuthenticationError / RateLimit mapping
│   ├── errors.test.ts
│   ├── format/              # runtime-free Teams string helpers
│   ├── graph/               # low-level Microsoft Graph REST primitives
│   ├── graph-api.ts         # Microsoft Graph client wrapper
│   ├── graph-api.test.ts
│   ├── installation.ts      # installationUpdate action parsing
│   ├── markdown.ts          # TeamsFormatConverter (mdast ↔ Teams HTML)
│   ├── markdown.test.ts
│   ├── modals.ts            # Modal → Task Module conversion
│   ├── modals-primitives/   # plain-object Task Module primitives
│   ├── modals.test.ts
│   ├── test-utils.ts        # TestTeamsAdapter harness shared by SDK-router tests
│   ├── thread-id.ts         # encode/decode/isDM helpers
│   ├── types.ts             # internal Teams payload typings
│   └── webhook/             # parse-only Activity webhook primitives
├── fixtures/               # webhook payloads for regression tests
├── package.json
├── tsconfig.json
├── tsup.config.ts
├── vitest.config.ts
└── README.md
```

`bridge-adapter.ts` adapts the `@microsoft/teams.apps` route handler
into the Chat SDK adapter contract. Keep it free of business logic —
convert and forward only.

## Build, test, typecheck

```bash
pnpm build
pnpm dev
pnpm test
pnpm test:watch
pnpm typecheck
pnpm clean

# from repo root
pnpm --filter @chat-adapter/teams build
pnpm --filter @chat-adapter/teams test
```

Replay tests for Teams live in
`packages/integration-tests/src/replay-teams-*.test.ts` — extend the
fixture corpus instead of mocking new payloads when adding behavior.

## Public surface

The package's main exports (see `src/index.ts`):

- `createTeamsAdapter(config?)` — primary factory. Auto-detects
  `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, `TEAMS_APP_TENANT_ID`,
  `TEAMS_APP_TYPE` (single/multi tenant), and the optional
  `TEAMS_GRAPH_TENANT` overrides.
- `TeamsAdapter` class — implements `Adapter<TeamsThreadId, unknown>`.
  Public methods: `handleWebhook`, `postMessage`, `editMessage`,
  `deleteMessage`, `addReaction`, `removeReaction`, `startTyping`,
  `openModal`, `pushModal`, `fetchThread`, `listThreads`, `fetchMessages`,
  `fetchSingleMessage`, `fetchChannelInfo`, `postChannelMessage`,
  `openDM`.
- Configuration types: `TeamsAdapterConfig`, `TeamsThreadId`.
- Message types: `TeamsPostableMessage`, `TeamsPostableAdaptiveCard`.
  `postMessage`, `postChannelMessage`, `postEphemeral`, and `editMessage`
  take a Chat SDK postable or a raw Adaptive Card as
  `{ adaptiveCard, fallbackText }`. All four resolve the card through
  `prepareTeamsMessage` and build the activity with `createCardActivity`, so
  a change to card sending belongs in those two functions.
- Helpers re-exported from sub-modules:
  `cardToAdaptiveCard`, `cardToFallbackText`, `TeamsFormatConverter`,
  `decodeThreadId`, `encodeThreadId`, `isDM`.

Low-level subpaths are exported for custom runtimes that do not want the
full Chat SDK adapter graph:

- `@chat-adapter/teams/api` — fetch-based Bot Connector message,
  typing, and conversation helpers.
- `@chat-adapter/teams/graph` — fetch-based Microsoft Graph reads with
  explicit `teamId`, `channelId`, or `chatId`.
- `@chat-adapter/teams/webhook` — parse-only Activity classification
  and continuation extraction. It does **not** verify Bot Framework
  JWTs.
- `@chat-adapter/teams/format` — runtime-free Teams HTML, mention, and
  emoji helpers.
- `@chat-adapter/teams/cards` — plain-object Adaptive Card helpers.
- `@chat-adapter/teams/modals` — plain-object Task Module helpers.

Primitive subpaths must not import `chat`, `@chat-adapter/shared`,
`@microsoft/teams.apps`, or the main adapter entry. Keep boundary tests
updated whenever a new primitive file is added.

## Thread ID format

Teams conversation IDs contain colons (e.g.
`19:abc@thread.tacv2;messageid=…`), so the adapter base64url-encodes
them before assembling the Chat SDK identifier:

```
teams:{conversationId_base64url}:{serviceUrl_base64url}                    # legacy
teams:{conversationId_base64url}:{serviceUrl_base64url}:{conversationType} # classification override
```

`encodeThreadId` / `decodeThreadId` are the only sanctioned way to
construct these — never `string.replace(":", …)` your way around the
encoding. The optional conversation type is added only when `personal`,
`groupChat`, or `channel` disagrees with the legacy conversation-ID
prefix heuristic, so existing IDs stay stable unless that heuristic
would route them incorrectly.

`isDM(threadId)` returns `true` when the underlying conversation type
is `personal` (1:1 with the bot) — useful inside handlers that need to
branch on private vs channel context.

## Webhook flow

`TeamsAdapter.handleWebhook(request, options)` is the entry point.
It performs:

1. **JWT validation** — Bot Framework signs every activity with a
   tenant-aware JWT. Validation uses the
   `microsoftAppCredentialsFactory` configured with `appId`,
   `appPassword`, and `tenantId`.
2. **Activity routing**
   - `message` → `chat.handleIncomingMessage` (or `onNewMention` /
     `onSubscribedMessage` depending on @mention detection).
   - `messageReaction` → `chat.handleReaction`.
   - `messageUpdate` / `messageDelete` → optional update/delete hooks.
   - `invoke` (`task/fetch`, `task/submit`, `adaptiveCard/action`) →
     modal lifecycle and action callbacks.
   - `invoke` (`application/search`) → `chat.processOptionsLoad`
     (matching `value.dataset` to `actionId` and returning Microsoft's
     synchronous `SearchInvokeResponse`, with empty 200 fallback on a
     missing `dataset`, missing handler, error, or a handler that
     outlasts `SEARCH_INVOKE_TIMEOUT_MS`; see `search.ts`).
   - `invoke` (`composeExtension/queryLink`) → `config.onLinkUnfurl`
     (returning Microsoft's synchronous `MessagingExtensionResponse`
     with an Adaptive Card attachment and optional thumbnail `preview`,
     with empty 200 fallback on a missing `url`, missing callback,
     invalid card, error, or a callback that outlasts
     `LINK_UNFURL_TIMEOUT_MS`; see `unfurl.ts`).
   - `invoke` (`message/submitAction`, a click on the native feedback
     buttons) → `chat.processAction` with the action ID
     `"message_feedback"`, matching the Slack adapter.
3. **Outbound `Activity`** — `postMessage` constructs an Activity with
   the Adaptive Card payload + fallback text, then sends it through
   the connector client. Sub-second roundtrips matter; long-running
   work goes through `waitUntil`.

## Authentication

Teams uses Bot Framework + Microsoft Entra ID. Three modes:

- **Single-tenant** (`appType: "SingleTenant"`) — one app registration
  in your tenant. Simple, but cannot install into other tenants.
- **Multi-tenant** (`appType: "MultiTenant"`) — public app, OAuth
  consent in each tenant. Requires `tenantId` per webhook (looked up
  from the activity's `serviceUrl`).
- **Managed Identity** — set `appType: "ManagedIdentity"` and rely on
  the Azure-side identity assigned to the host. No `appPassword`
  needed.

Channel-and-DM tokens are issued by Microsoft on the inbound JWT and
re-used for outgoing requests. Outbound calls go through `TeamsApp`
(`app.ts`), which targets the service URL encoded in each thread ID
rather than the SDK's single app-wide URL. Applications can persist the
`channelId` from `onInstalled` in their own durable store and post to it
later with `bot.channel()`. Use `onUninstalled` for application-owned
cleanup; there are no adapter installation CRUD methods.

## Microsoft Graph

`graph-api.ts` wraps the Graph client with:

- Lazy initialization — instantiated on first call so unit tests don't
  pull network credentials.
- Retry-aware request helper that maps `401` to `AuthenticationError`,
  `403` to `PermissionError`, `429` to `AdapterRateLimitError` (with
  the `Retry-After` header surfaced via `retryAfterMs`), and `5xx` to
  `NetworkError`.
- Graph-only methods: `fetchChannelInfo`, `fetchTeamInfo`,
  `listChannelMessages`, `fetchSingleMessage`, `addReaction`,
  `removeReaction`. The Bot Framework alone cannot serve these.

## Format conversion

`TeamsFormatConverter` (in `markdown.ts`) maps:

- mdast → Teams HTML — Teams renders message text as HTML, not
  markdown. Headings → `<h*>`, lists → `<ul>` / `<ol>`, blockquotes,
  inline code, fenced code → `<pre><code>`, tables → `<table>`. Bold
  / italic / strike / link work via `<strong>`, `<em>`,
  `<s>`, `<a href>`.
- Teams HTML → mdast — DOMParser-light walk that recognises the same
  tags. Robust against the noisy markup Teams sometimes injects (extra
  `<div>` wrappers, `dir="ltr"` attributes, OneNote-style namespaced
  spans).
- Mentions — `<at>name</at>` tags are paired with `entities` on the
  Activity, so `toAst` and `fromAst` keep entities and inline text in
  sync.

`renderPostable` converts a `PostableMessage` into the HTML body shape
Teams expects. Use it through `cards.ts`; bypassing it is a code
smell.

## Cards & modals

`cardToAdaptiveCard` walks a Chat SDK `Card` JSX tree and emits
Adaptive Card v1.5 JSON. Notable mappings:

- `<Section>` → `Container`; `<Header>` → `TextBlock` with
  `size: large weight: bolder`.
- `<CardText color>` → `TextBlock` `color`, capitalized the way
  `@microsoft/teams.cards` types it (`good` → `Good`). One map in
  `cards-primitives/text-color.ts` serves cards and modals on both subpaths
  (the primitives through `textBlockStyle`), and `modals.ts` renders text
  through `textToAdaptive` from `cards.ts`.
- `<Field>` → `FactSet`.
- `<Image>` → `Image` (data URLs and http(s) URLs both supported).
- `<Actions>` / `<Button>` → `Action.Submit` (with `data` carrying the
  callback metadata). Buttons go to the card's top-level `actions` unless
  body content follows a button somewhere in the card; then every
  `<Actions>` renders in place as an `ActionSet`. Selects and radio groups
  always render in the body. A card gets at most one auto-injected
  `__auto_submit` button, in the top-level `actions`, because every
  `Action.Submit` sends every input on the card. Both converters take these
  rules from `cards-primitives/action-placement.ts` (`hasContentAfterButtons`,
  and the per-card `CardPlacement` that records the one auto Submit, so a
  caller button with the `__auto_submit` id is never dropped).
- `<LinkButton>` → `Action.OpenUrl`.
- `tooltip` on either button → the action `tooltip` (Adaptive Card 1.5+,
  which is why the emitted `version` is `1.5`).
- `<Card width="full">` → `msteams: { width: "full" }`.
- `<Select>` → `Input.ChoiceSet` (single, multi, or compact based on
  options).
- `<Divider>` → `Container` with a top border.
- `<Table>` → `Table` (Adaptive Card 1.5+).
- `<TextInput>` → `Input.Text` (required unless `optional`; Teams validates
  every input on the card before it lets any `Action.Submit` through, so
  `actionType="modal"` buttons set `associatedInputs: "none"`). Its value
  comes back merged into the submit payload, so `cardInputValues` skips
  `BUTTON_SUBMIT_KEYS` (or `AUTO_SUBMIT_KEYS` for the auto-injected submit)
  to tell inputs from the adapter's own keys. A card input whose ID is in
  `BUTTON_SUBMIT_KEYS` throws at render time; modals don't have that limit.

`modals.ts` handles Task Modules: `Modal.title` / `submitLabel` map to
`title` / `value` of the surrounding `task/fetch` response. Submit
events arrive as `invoke` activities and are dispatched through
`chat.handleAction`.

## Streaming

`postMessage` accepts `AsyncIterable<string | StreamChunk>` and
implements the Bot Framework streaming pattern: post a placeholder
Adaptive Card, then update it as deltas arrive. The minimum interval
between edits avoids hitting the per-conversation rate limit (default
~1 RPS in Teams).

## Teams quirks worth remembering

- **JWT clock skew.** Microsoft tokens have a hard 5-minute window —
  containers running with skewed clocks fail validation. Surface clock
  drift as a deployment-level alert.
- **Conversation IDs leak channel ↔ DM context.** Use `isDM` rather
  than parsing the encoded blob.
- **Adaptive Card 1.6 is not universally available.** Stay on 1.5
  primitives unless the rendering host is known to support newer
  features.
- **Threaded replies require a root `messageId`.** When you reply,
  encode the root into the thread id (see `thread-id.ts`).
- **Graph fetches need delegated permissions** for cross-team reads.
  `fetchChannelMessages` will return 403 in some tenants until a
  Graph-API admin consent is granted.
- **`messageReaction` events are coalesced** — the Activity describes
  the *delta* (added vs removed) rather than the current state. Keep
  reaction handlers idempotent.

## Testing approach

- **Unit tests** colocated with each module (`*.test.ts`). Use the
  Bot Framework activities in `fixtures/` for parser regressions.
- **Replay tests** at `packages/integration-tests/src/replay-teams*.test.ts`
  feed recorded webhook traffic through the full adapter.
- **Graph API tests** stub the HTTP transport with `vi.fn()` (see
  `graph-api.test.ts`) — never call the real Graph API in unit tests.

Add a sanitized fixture and a parser test for each new activity type.
`team-installation.json` pairs the captured install and join activities.
The personal installation tests use a synthetic activity.

- The `message/submitAction` feedback tests use a synthetic activity because
  Microsoft documents only the invoke's `value`. When you capture feedback
  from a personal chat, a channel thread, or a streamed reply, check that
  `replyToId` identifies the rated message and that the channel invoke's
  `conversation.id` carries `;messageid=<root>`.
- `edits.test.ts` uses [Microsoft's personal-chat edit example](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/build-conversational-capability#receive-edit-message-activity)
  in `personal-edit.json` and derives channel edits from `channel-mention.json`.
  Check `conversation.id` against a captured channel edit when available.
- `search-invoke.json` follows [Microsoft's dynamic search example](https://learn.microsoft.com/en-us/microsoftteams/platform/task-modules-and-cards/cards/dynamic-search).
  Replace it with a sanitized capture when available.
- `query-link-invoke.json` is a sanitized channel `composeExtension/queryLink` capture.

## Coding conventions

- Use the named-export style throughout. No default exports.
- Keep `index.ts` slim — push helper logic into `cards.ts`,
  `markdown.ts`, `modals.ts`, `graph-api.ts`, etc.
- Wrap Microsoft Graph errors in the typed errors from `errors.ts`;
  never let raw `RestError` instances escape.
- Avoid `process.env` outside the factory. Pass config explicitly.
- Top-level regex literals; reuse the helpers in `thread-id.ts`
  instead of writing your own colon-splitter.

## Releases

Behavioural changes need a changeset (`pnpm changeset`, choose
`@chat-adapter/teams` plus `chat` if a public type changed). Internal
refactors and AGENTS.md edits don't.

## Where to look next

- User-facing docs: [`apps/docs/content/adapters/official/teams.mdx`](../../apps/docs/content/adapters/official/teams.mdx)
- README: [`packages/adapter-teams/README.md`](README.md)
- Shared error/utility helpers: [`packages/adapter-shared/src/index.ts`](../adapter-shared/src/index.ts)
- Core Adapter contract: [`packages/chat/src/types.ts`](../chat/src/types.ts)
- Webhook fixtures: [`fixtures/`](fixtures/)
