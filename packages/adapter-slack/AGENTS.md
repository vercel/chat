# AGENTS.md — `@chat-adapter/slack`

Guidance for coding agents working inside the Slack adapter package. The
top-level repository [AGENTS.md](../../AGENTS.md) covers monorepo-wide
build, lint, and release rules — read it first. This file documents the
adapter-specific surface, conventions, and pitfalls.

## Overview

`@chat-adapter/slack` connects a Chat SDK bot to a Slack workspace. It
covers:

- HTTP webhook endpoint at `/api/webhooks/slack` (events, slash commands,
  interactivity, view submissions, block_suggestion options loads, OAuth
  callback dispatch).
- Optional Socket Mode transport with a forwarding mechanism for
  serverless platforms (Vercel cron → transient WebSocket → forwarded
  HTTP).
- Single-workspace bot tokens or multi-workspace OAuth (with token
  encryption-at-rest and an external installation provider hook).
- Block Kit rendering for cards, modals, ephemeral messages, slash
  commands, scheduled messages, file uploads, and the Slack Assistants
  API.
- Native streaming via `chat.startStream` / `chat.appendStream` /
  `chat.stopStream` (including structured task/plan chunks), with an
  automatic post-and-edit fallback for threads without streaming
  context and Slack flavours without the streaming methods (e.g.
  GovSlack; also `nativeStreaming: false`).

The adapter is the first Chat SDK target and the most fully-featured —
several conventions in `packages/chat` were originally shaped here.

## Directory layout

```
packages/adapter-slack/
├── src/
│   ├── index.ts             # SlackAdapter class + createSlackAdapter factory
│   ├── index.test.ts        # unit tests for adapter behaviour
│   ├── cards.ts             # PostableMessage / Card → Block Kit
│   ├── cards.test.ts
│   ├── crypto.ts            # AES-256-GCM bot token encryption helpers
│   ├── crypto.test.ts
│   ├── markdown.ts          # SlackFormatConverter (mdast ↔ mrkdwn)
│   ├── markdown.test.ts
│   ├── modals.ts            # Modal element conversion + view metadata
│   └── modals.test.ts
├── fixtures/               # webhook payloads for regression tests
├── package.json
├── tsconfig.json
├── tsup.config.ts           # ESM bundle config
├── vitest.config.ts
└── README.md                # user-facing quick start
```

## Build, test, typecheck

```bash
# from the package directory
pnpm build           # tsup ESM bundle → dist/
pnpm dev             # tsup --watch
pnpm test            # vitest run --coverage
pnpm test:watch      # vitest interactive
pnpm typecheck       # tsc --noEmit
pnpm clean           # rm -rf dist

# from the repo root
pnpm --filter @chat-adapter/slack build
pnpm --filter @chat-adapter/slack test
```

Tests in this package are pure unit tests (Vitest). Integration tests
that hit the real Slack API live in
`packages/integration-tests/src/slack.test.ts` and replay tests live in
`packages/integration-tests/src/replay-*.test.ts` — both run against
recorded fixtures, so they don't need workspace credentials.

## Public surface

The package's main exports (see `src/index.ts`):

- `createSlackAdapter(config?)` — primary factory. Auto-detects
  `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_APP_TOKEN`,
  `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_ENCRYPTION_KEY`. When
  any auth-related field is passed explicitly, env-fallback for the
  remaining auth fields is **disabled** to prevent accidental mode
  mixing.
- `SlackAdapter` class — implements the Chat SDK `Adapter<SlackThreadId,
  unknown>` interface. Public methods include `handleWebhook`,
  `postMessage`, `editMessage`, `deleteMessage`, `addReaction`,
  `removeReaction`, `startTyping`, `openModal`, `getInstallation`,
  `setInstallation`, `deleteInstallation`, `handleOAuthCallback`,
  `withBotToken`, `setSuggestedPrompts`, `setAssistantStatus`,
  `setSessionStatus`, `setAssistantTitle`, `publishHomeView`,
  `startSocketModeListener`.
- `SlackAdapterConfig`, `SlackBotToken`, `SlackInstallation`,
  `SlackThreadId`, `SlackEvent`, `SlackReactionEvent`,
  `SlackAdapterMode`, `SlackOAuthCallbackOptions` — configuration and
  event types.
- `cardToBlockKit`, `cardToFallbackText` — exposed for advanced users
  who need to render Block Kit outside the adapter.
- `decodeKey`, `EncryptedTokenData` — encryption helpers for callers
  that manage installations themselves.

## Thread ID format

```
slack:{channelId}:{threadTs}
```

`channelId` is the Slack channel (`C…` / `G…` / `D…`), `threadTs` is the
parent message timestamp with the dot intact (e.g.
`1234567890.123456`). The adapter exposes `encodeThreadId` /
`decodeThreadId` so other code can build IDs without string
concatenation.

For Slack Assistants API events, the parent message timestamp **is** the
assistant thread root — same encoding applies.

## Webhook flow

`SlackAdapter.handleWebhook(request, options)` is the single entry point
the chat instance routes Slack traffic through. It dispatches based on
the Slack event envelope:

1. **Verification** — verify the `X-Slack-Signature` HMAC against the
   raw body using `signingSecret`, or call the user-supplied
   `webhookVerifier` if configured. Both checks use a constant-time
   string comparison via `node:crypto.timingSafeEqual`.
2. **Body type** — JSON for events / view submissions / OAuth, URL-form
   for slash commands and interactive payloads.
3. **Routing**
   - `event_callback` → `handleSlackEvent` → `chat.handleIncomingMessage`
     (or one of the assistant-thread / reaction / channel-join handlers).
   - `view_submission`, `view_closed` → modal lifecycle.
   - `block_actions` → `chat.handleAction`.
   - `block_suggestion` → `chat.handleOptionsLoad` (3 s SLA, hard timeout
     at 2.5 s — see `OPTIONS_LOAD_TIMEOUT_MS`).
   - `slash_command` → `chat.handleSlashCommand`.
4. **`waitUntil`** — long-running side effects (unfurl polling, AI
   streaming, modal pushes after the response) are scheduled via the
   `waitUntil` provided by the host (`next/server` `after`,
   `@vercel/functions` `waitUntil`, or a custom shim).

## Authentication modes

### Single-workspace

Bot token (`xoxb-…`) + signing secret. The adapter uses the bot token
directly for every API call and does not touch the state adapter.

### Multi-workspace OAuth

Provide `clientId` + `clientSecret` and an OAuth redirect URL that
calls `adapter.handleOAuthCallback(request, { redirectUri })`. The
adapter:

- Exchanges the auth code via `oauth.v2.access`.
- Persists the resulting `SlackInstallation` (bot token, scopes, team
  metadata, optional enterprise metadata) in the configured state
  adapter under `{installationKeyPrefix}:{teamId}` (or
  `:{enterpriseId}` for org-wide installs).
- Encrypts the bot token with AES-256-GCM if `encryptionKey` is set.

### Token rotation

`botToken` accepts either a `string` or `() => string | Promise<string>`.
The function is invoked per API call, so it composes naturally with
Slack token rotation (12-hour TTL) or lazy fetches from a secret
manager. Cache inside the resolver if the lookup is expensive.

### `withBotToken`

`AsyncLocalStorage` is used to scope a bot token for a callback so
out-of-webhook code (cron jobs, queues) can post to a specific
workspace without mutating adapter state. Always wrap such code in
`adapter.withBotToken(install.botToken, async () => { … }, { installationId, botUserId: install.botUserId })`.
In multi-workspace mode, omitting `installationId` leaves per-user caches
unscoped, and omitting `botUserId` leaves `adapter.botUserId` undefined and
parses the bot's own messages with `author.isMe: false`. Neither option is
inherited from an outer `withBotToken` call.

### External installation provider

`installationProvider.getInstallation` is read-only and bypasses the
state adapter for token resolution. `setInstallation`,
`deleteInstallation`, and `handleOAuthCallback` continue to write to
the internal state adapter, so external providers must export those
writes themselves if they need to round-trip them.

## Format conversion

`SlackFormatConverter` (in `markdown.ts`) implements:

- `toAst(text)` — Slack mrkdwn → mdast. Handles `<@U…>`, `<#C…>`,
  `<!subteam^…>`, link/email syntax (`<url|label>`), bold (`*…*`),
  italic (`_…_`), strike (`~…~`), inline code, code fences, and
  blockquotes. Bare `<@U…>`, `<#C…>`, and `<!subteam^S…>` mentions resolve
  through `users.info`, `conversations.info`, and `usergroups.list`
  (`lookupMentionNames`), cached in the state adapter and scoped by
  installation. Users and channels are cached per ID for eight days.
  Slack has no single-group lookup, so `lookupUsergroups` lists groups and
  stores every handle in one directory entry per workspace
  (`usergroupDirectoryKey`), refreshed after 24 hours or dropped on
  `subteam_created` / `subteam_updated`. Concurrent lookups share one
  in-flight call. Unknown IDs and failed calls are retried at most every
  five minutes, and the token is left unlabeled. It needs the
  `usergroups:read` scope.
  A `*` or `~` inside a word (`2*3`) is text. CommonMark can pair one, so
  `toAst` swaps it for a placeholder while parsing. Don't escape it with a
  backslash instead: code and bare URLs would show the backslash.
- `fromAst(ast)` — mdast → mrkdwn. Lists, blockquotes, inline emphasis,
  links and code blocks all round-trip. Tables are flattened to fenced
  text because Slack mrkdwn has no table primitive.
- `renderPostable(message)` — `PostableMessage` → mrkdwn. Used for
  fallback text on Block Kit messages and for ephemeral messages.

When updating these converters, mirror changes in `cards.ts` so the
fallback text on Block Kit blocks stays accurate.

## Cards & rich content

`cardToBlockKit` (in `cards.ts`) translates the Chat SDK `Card` JSX
shape into Slack Block Kit:

- `<Section>` → `section` blocks; `<Header>` → `header` blocks.
- `<Field>` → side-by-side `mrkdwn` fields.
- `<Image>` → `image` blocks (max 5 MB or via `image_url`).
- `<Actions>` and `<Button>` → `actions` blocks with `button` elements.
- `<LinkButton>` becomes a `button` with `url` set (no callback).
- `<Select>` → `static_select`, `multi_static_select`, or
  `external_select` (when `loadOptions` is supplied).
- `<Divider>` → `divider`.
- `<Table>` is rendered as a fixed-width `mrkdwn` block — Slack has no
  native table primitive.

`cardToFallbackText` produces a plain-text rendering used as the message
`text` so notifications, search, and screen readers still get usable
content.

## Modals

`openModal`, `pushModal`, and `updateModal` accept either Chat SDK modal
JSX or pre-built Slack views. `modals.ts` handles the translation:

- `Modal.callbackId` → `view.callback_id`.
- `Modal.title` / `Modal.submitLabel` / `Modal.closeLabel` → matching
  view fields.
- `TextInput`, `Select`, `RadioSelect`, `Checkbox`, `DatePicker`,
  `TimePicker`, `UserSelect`, `ChannelSelect`, `ConversationSelect` are
  all mapped to the corresponding Block Kit element.
- Per-modal metadata (callback URL, custom params, AI plan id) is
  base64url-JSON-encoded into `view.private_metadata` and decoded on
  submission.

## Streaming

`stream()` consumes `AsyncIterable<string | StreamChunk>` and uses
Slack's native streaming API via the `@slack/web-api` `chatStream`
helper (`chat.startStream` → `chat.appendStream` → `chat.stopStream`).
Plain strings go through `StreamingMarkdownRenderer` so incremental
markdown stays valid (no half-formed tags); structured `task_update` /
`plan_update` chunks are passed through as native chunk payloads
(`task_display_mode: "plan"` groups them into a plan). `stopBlocks`
(the `StreamingPlan` `endWith` option) attach Block Kit to the final
message on `chat.stopStream`. `blocks` chunks go out in order with the text
(`sendBlocks`). Slack keeps 50 of them per message, rejects a single chunk
with more, and counts the text inside them toward the 12,000-character limit,
so a segment rotates before either limit. Each run of text counts as a block
too (`STREAM_SEGMENT_MAX_BLOCKS`), because the edit that repairs an expired
message is limited to 50 blocks in total. A block that reuses a `block_id`
replaces the earlier one in place and doesn't count again. The adapter budgets their JSON
length, which is never less than what Slack counts. Blocks that Slack
rejects as invalid or too long (`BLOCKS_REJECTED_ERRORS`) are skipped without
turning off task and plan chunks. Other failures propagate once native content
has rendered, and switch to post-and-edit before that.

With `agentView` enabled, `startTyping` and stream completion manage the
Agent Sessions lifecycle through `agents.sessions.setStatus`, and
`agent_session_stopped` aborts the active `Thread.signal`. Keep the legacy
`assistant.threads.*` path intact for `agentView: false` until Slack retires
`assistant_view` in February 2027.

Fallback to post-and-edit (`chat.update` deltas, throttled by
`updateIntervalMs`) happens at three levels:

- `stream()` returns `null` before consuming anything (no thread
  context, no recipient context, `nativeStreaming: false`, or a latched
  unsupported workspace) — the chat core runs its own post-and-edit.
- The first native call is rejected (e.g. GovSlack `unknown_method`,
  feature not enabled) — the adapter switches to internal post-and-edit
  mid-stream without losing consumed text, and latches native streaming
  off for permanent platform errors.
- A structured chunk is rejected (missing scope/feature) — the chunk is
  skipped and text streaming continues.

Failures after native content has rendered still propagate — mixing the
two surfaces would duplicate output. The one exception is Slack expiring
a stream (`message_not_in_streaming_state`): the adapter makes a
best-effort `chat.update` to rewrite the expired message with the text and
streamed blocks Slack had confirmed (Slack otherwise shows it as "Something
went wrong"), leaving task cards and plans out and skipping segments with
neither, then continues in a new message with the rest.

Slack rejects appends with `stopped_by_user` once the user presses Stop.
In a code channel turn the adapter reports that as the stop itself: the
stream throws an `AbortError`, further output in the channel is blocked,
and the turn counts as handled, even if `agent_session_stopped` has not
arrived yet.

Slack finalizes a native stream 10 minutes after it starts, and appending
does not extend that, so `stream()` works in segments: once a segment is
`streamSegmentMaxAgeMs` old (the clock starts at the first call Slack
accepts, not at construction), the next paragraph break (or, after a 30 s
grace, the next line break) finalizes it and a new `chatStream` continues
the reply. Slack also caps a stream's `markdown_text` at 12,000 characters
in total, so a segment rotates early at a paragraph or line break that fits
under `STREAM_SEGMENT_MAX_CHARS`. Slack renders only the first 100 rows of a
streamed table, header included, and drops the rest without an error, so a
segment also rotates before a table's 101st row
(`SLACK_STREAM_MAX_TABLE_ROWS`). Rotation closes
open task cards in the retired segment, replays them into the new segment,
closes and reopens an open code fence, repeats a table header, replays the
plan, and keeps `session_status: "processing"` with
`agentView`. Tests drive this with a mocked `Date.now()`; see the
"native stream rotation" describe block.

## Socket Mode

Socket Mode is opt-in via `mode: "socket"` and `appToken` (`xapp-…`).
On serverless, use `startSocketModeListener` from a cron route — the
listener accepts events for `durationMs`, then forwards each as an
HTTP request to your existing webhook URL (so all webhook handlers
keep working unchanged). Forwarded requests are signed with
`socketForwardingSecret` (defaults to `SLACK_SOCKET_FORWARDING_SECRET`,
falling back to `appToken`).

## Slack quirks worth remembering

- **3-second response SLAs.** Events, slash commands, view
  submissions, and block_suggestion all enforce them. Schedule any
  follow-up work via `waitUntil`.
- **`text` is required** alongside Block Kit blocks. The adapter sets
  it to `cardToFallbackText` automatically; if you bypass the adapter,
  set it yourself.
- **DM channels (`D…`) reuse the user ID for `user.id`** — never trust
  channel IDs as the only identity hint.
- **Slack truncates blocks** silently at 50 per message; the adapter
  splits oversize Block Kit payloads into multiple messages and links
  them with a "View more" actions row.
- **A mention can arrive under an ID the adapter does not know.** An
  Enterprise Grid workspace can name a `U…` bot by its `W…` ID, so only the
  `app_mention` delivery shows the message is a mention. In a code channel
  nobody has subscribed yet, that delivery bypasses message deduplication
  (`resolveAliasMention`), so the mention starts the session whichever
  delivery arrives first.
- **Code channel messages are routed one at a time per channel.** A message
  waits until the one before it is parsed and its turn has subscribed and
  bound, or its processing ended. The wait after parsing is capped at 250 ms
  so a debounced message still coalesces, and the whole wait at three
  seconds. Chat applies the configured concurrency strategy after that. The
  order holds within one process, not across serverless instances.
- **Reaction events** include both `reaction_added` and `reaction_removed`
  — keep `addReaction` / `removeReaction` symmetric.
- **A modal payload's `team` is not always the installed workspace.** A
  modal opened from a Slack Connect channel can be submitted from the other
  workspace, so `view_submission` and `view_closed` on a workspace install
  resolve `view.app_installed_team_id` first and fall back to `team.id`
  (`resolveInteractiveRequestContext`). Only a missing installation falls
  back; a lookup that throws drops the payload. Slack doesn't document the
  field, so the adapter only takes a `T…` workspace ID from it. Its value on
  org-wide installs is unconfirmed, so those still resolve by
  `enterprise.id`. `block_actions`, `block_suggestion`, and slash commands
  resolve by team.
- **Uninstalls arrive after token revocation.** `app_uninstalled` is
  dispatched to `onUninstalled` without resolving an installation token, so
  a missing installation can't drop it. `tokens_revoked` also skips token
  resolution, but it is not an uninstall signal: Slack sends it when a
  user token or the bot token is revoked while the app stays installed.
- **Token encryption-at-rest** is opt-in. `encryptionKey` must be a
  base64-encoded 32-byte key; rotate it by reading old installations,
  re-encrypting, and writing back.

## Testing approach

- **Unit tests (`*.test.ts`)** — colocated with each module. Test the
  parsers, format converter, card builder, and crypto helpers in
  isolation using `createMockState` from `packages/chat/src/mock-adapter.ts`.
- **Replay tests** — `packages/integration-tests/src/replay-*.test.ts`
  feed recorded fixtures through the full webhook flow.
- **Adapter contract tests** — exercise `Adapter` interface conformance
  via the shared test kit at `packages/tests`.

When you change mention detection, add a case with its expected results
to `fixtures/app-mentions.fixture.json`. `src/mention.test.ts` runs the parser cases.

## Coding conventions

- All exports are `export function`, `export const`, or `export class`
  — no default exports.
- Public types live in `src/types.ts` and are re-exported from
  `src/index.ts`. Internal-only types stay in their dedicated module
  (`crypto.ts`, `modals.ts`).
- The adapter never calls `process.env` outside the
  `createSlackAdapter` factory; runtime code receives explicit config.
- Webhook handlers must return `Response` synchronously; long work
  goes through `waitUntil`.
- Errors thrown to chat-sdk callers come from `@chat-adapter/shared`
  (`AuthenticationError`, `AdapterRateLimitError`, `NetworkError`,
  `ValidationError`) — don't invent new error classes.
- Top-level regex literals only. Several exist in `index.ts`
  (`SLACK_USER_ID_PATTERN`, `TRAILING_SLASH_PATTERN`, etc.); follow the
  same pattern.

## Releases

This package ships with the rest of the monorepo on a fixed Changesets
schedule. Behavioural changes need a changeset (`pnpm changeset`,
choose `@chat-adapter/slack`, plus `chat` if a public type exported from
`chat` changed).
Changes to tests, fixtures, or documentation alone need no changeset.

## Resources

- [How to build an AI agent for Slack with Chat SDK and AI SDK](https://vercel.com/kb/guide/how-to-build-an-ai-agent-for-slack-with-chat-sdk-and-ai-sdk) — Build a Slack AI agent using Chat SDK, AI SDK's ToolLoopAgent, and Vercel AI Gateway. Covers project setup, tool definitions, streaming responses, deployment to Vercel, and scaling tool selection with toolpick.
- [How to build a Slack bot that manages files in Vercel Blob](https://vercel.com/kb/guide/slack-bot-vercel-blob) — Build a Slack bot that lists, reads, uploads, and deletes files in Vercel Blob through tool calls. Uses Chat SDK, AI SDK's ToolLoopAgent, and Files SDK's `createFileTools` factory with approval-gated write tools and a read-only mode.
- [How to build a Slack bot with Next.js and Redis](https://vercel.com/kb/guide/how-to-build-a-slack-bot-with-next-js-and-redis) — Walks through building a Slack bot with Next.js, covering project setup, Slack app configuration, event handling, interactive features, and deployment.

See all guides and templates at [chat-sdk.dev/resources](https://chat-sdk.dev/resources).

## Where to look next

- User-facing docs: [`apps/docs/content/adapters/official/slack.mdx`](../../apps/docs/content/adapters/official/slack.mdx)
- README: [`packages/adapter-slack/README.md`](README.md)
- Shared error/utility helpers: [`packages/adapter-shared/src/index.ts`](../adapter-shared/src/index.ts)
- Core Adapter contract: [`packages/chat/src/types.ts`](../chat/src/types.ts)
- Webhook fixtures: [`fixtures/`](fixtures/)
