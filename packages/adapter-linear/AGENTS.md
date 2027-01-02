# AGENTS.md — `@chat-adapter/linear`

Guidance for coding agents working inside the Linear adapter package.
The top-level repository [AGENTS.md](../../AGENTS.md) covers
monorepo-wide build, lint, and release rules — read it first. This
file documents the adapter-specific surface, conventions, and pitfalls.

## Overview

`@chat-adapter/linear` connects a Chat SDK bot to issue and project
comment threads inside Linear. It covers:

- HTTP webhook endpoint at `/api/webhooks/linear` for
  `Issue.create / update / remove`, `Comment.create / update / remove`,
  `IssueLabel`, and `Reaction` events, validated via the Linear
  webhook signing secret.
- Comment posting and editing via Linear's GraphQL API.
- OAuth-based authentication with installation tokens stored per
  workspace, plus a personal-API-key fallback for single-tenant bots.
- Reactions (Linear has its own emoji set + custom emoji per
  workspace).
- Issue thread routing: each top-level comment starts a thread, and
  replies attach to it via `parentId`.

## Directory layout

```
packages/adapter-linear/
├── src/
│   ├── index.ts             # LinearAdapter + createLinearAdapter
│   ├── index.test.ts
│   ├── cards.test.ts
│   ├── emoji.ts             # SDK emoji ↔ Linear reaction names
│   ├── emoji.test.ts
│   ├── files.ts             # Upload outgoing files, find incoming ones
│   ├── files.test.ts
│   ├── reactions.test.ts
│   ├── markdown.ts          # LinearFormatConverter (mdast ↔ Linear MD)
│   ├── markdown.test.ts
│   ├── threads.ts           # Order an issue's comment threads by activity
│   ├── threads.test.ts
│   ├── utils.ts             # Comment rendering, GraphQL helpers, identifier parsing
│   ├── utils.test.ts
│   └── types.ts             # Linear webhook + GraphQL typings
├── package.json
├── tsconfig.json
├── tsup.config.ts
├── vitest.config.ts
└── README.md
```

## Build, test, typecheck

```bash
pnpm build
pnpm dev
pnpm test
pnpm test:watch
pnpm typecheck
pnpm clean

# from repo root
pnpm --filter @chat-adapter/linear build
pnpm --filter @chat-adapter/linear test
```

## Public surface

Main exports from `src/index.ts`:

- `createLinearAdapter(config?)` — primary factory. Auto-detects
  `LINEAR_API_KEY` (personal token), `LINEAR_OAUTH_CLIENT_ID`,
  `LINEAR_OAUTH_CLIENT_SECRET`, and `LINEAR_WEBHOOK_SECRET`.
- `LinearAdapter` class — implements `Adapter<LinearThreadId,
  unknown>`. Public methods: `handleWebhook`, `postMessage`,
  `editMessage`, `deleteMessage`, `addReaction`, `removeReaction`,
  `fetchThread`, `listThreads`, `fetchMessages`, `fetchSingleMessage`,
  `fetchChannelInfo`, `openDM`,
  `getInstallation`, `setInstallation`, `handleOAuthCallback`.
- Configuration: `LinearAdapterConfig`, `LinearThreadId`,
  `LinearInstallation`.
- Helpers: `cardToMarkdown`, `cardToFallbackText`,
  `LinearFormatConverter`, `decodeThreadId`, `encodeThreadId`,
  `isDM`.

## Thread ID format

The channel is an issue, and each root comment starts a thread:

```
linear:{issueId}                                   # issue channel
linear:{issueId}:c:{commentId}                     # comment thread
linear:{issueId}:s:{agentSessionId}                # agent session on an issue
linear:{issueId}:c:{commentId}:s:{agentSessionId}  # agent session on a comment thread
```

`{commentId}` is the root comment's ID. Callers can pass an issue key such as
`ENG-123` as `{issueId}`, but webhooks and `listThreads` use the issue's UUID.
Posting to `linear:{issueId}` starts a thread and returns that same ID. Build
the new thread's ID from the returned comment ID.

`encodeThreadId` and `decodeThreadId` are `LinearAdapter` methods in
`index.ts`. Linear has no DMs, so channel and thread info always have
`isDM: false`.

`listThreads` uses `threads.ts`, which reads an issue's comments and replies
newest first and lists a root when it or a reply first appears. One call usually reads
at most 250 comments, so a page can be short or empty and still have a cursor.

## Webhook flow

`LinearAdapter.handleWebhook(request, options)` is the entry point.

1. **Signature verification** — Linear signs the body with HMAC-SHA256
   and includes the timestamp in `Linear-Delivery`. The adapter
   verifies both with timing-safe comparison, rejecting payloads more
   than 5 minutes old.
2. **Event routing**
   - `Comment` (`create`, `update`, `remove`) →
     `chat.handleIncomingMessage` (or edit / delete hooks).
   - `Issue` (`create`, `update`, `remove`) → optional issue lifecycle
     hooks; `create` events with the bot @mentioned in the description
     also fire `chat.handleIncomingMessage`.
   - `IssueLabel` → optional label hooks.
   - `Reaction` (`create`, `remove`) → `chat.processReaction`.
3. **Token resolution** — every outbound GraphQL call uses
   `withInstallationToken(workspaceId, …)` for OAuth-installed
   workspaces, or the personal API key when configured.

## Authentication

Two modes:

- **Personal API key** (`apiKey`) — single-workspace bots.
  Authenticates as the user who issued the key. Use the **app user**
  token for clean attribution; standard user tokens still work but
  attribute comments to the human.
- **OAuth** (`clientId` + `clientSecret`) — multi-workspace.
  `handleOAuthCallback` exchanges the auth code, persists the
  resulting access token in state under
  `{installationKeyPrefix}:{workspaceId}`, and refreshes ahead of
  expiry.

The personal API key path bypasses the state adapter for token
resolution; OAuth always reads/writes installations.

## Format conversion

`LinearFormatConverter` (in `markdown.ts`) maps:

- mdast → Linear Markdown — Linear renders a near-CommonMark subset
  with extensions: `[ ]` checkboxes (in lists), `:emoji:` shortcodes,
  inline code, fenced code with language hints, and `@mentions` via
  `@user-name`.
- Linear Markdown → mdast — round-trips the same constructs. Mentions
  become `link` nodes pointing at `@user-name`. The converter keeps
  emoji shortcodes intact rather than expanding to Unicode so the UI
  can render the workspace's custom emoji.
- Tables — Linear supports GFM tables; the converter passes them
  through unchanged.

## Cards (markdown comments)

`cardToMarkdown` walks a Chat SDK `Card` JSX tree:

- Header / Section → markdown headings and paragraphs.
- Field → bulleted `**label:** value` lines.
- Image → markdown image with the card's URL.
- Buttons / LinkButtons → markdown links to a deep-link URL. Linear
  doesn't render interactive buttons inside comments.
- Divider → `---`.
- Table → GFM table.

`cardToFallbackText` is identical to `cardToMarkdown` for this
adapter.

## Files

Linear has no list of files on a comment: uploads are images and links to
`https://uploads.linear.app` in its Markdown. `files.ts` uploads outgoing files
and finds incoming ones. `postMessage` uploads everything before it writes, and
the bot's credentials go only to Linear, never to the storage upload URL.

`fetchMetadata` holds the organization ID, not a token, so
`rehydrateAttachment` can look up credentials later. A message drained from a
queue runs in the request context of the webhook that started the queue, so its
downloads and writes use that webhook's credentials. `editMessage` keeps
a comment's uploads unless the caller passes `files` or the new text contains
uploads of its own. The edits
made while streaming a comment don't.

## Streaming

Linear comments cannot be edited indefinitely (the GraphQL mutation
returns 403 after the comment is more than 24h old in some
workspaces). The adapter follows the post-then-edit pattern with a
3-second min interval and stops editing once the stream completes or
the comment ages out.

## Reactions

Linear stores a reaction as a short name, such as `+1` for 👍. `emoji.ts`
converts SDK names, Unicode, and `:shortcodes:` to that name, and converts
inbound names to SDK emoji. Names it doesn't know, including custom
emoji, pass through unchanged.

`addReaction` and `removeReaction` check that the comment belongs to the
thread before writing. `removeReaction` finds the reaction ID in the
comment's `reactions`, filtered to the bot's user ID. Nothing is cached, so
it works across restarts and workers. Linear's "already exists" and "could
not find" errors count as success. Other failures throw.

`handleReaction` fetches the comment to find its issue and root comment. In
`agent-sessions` mode, it also checks whether the comment or its parent
belongs to this app's session. Lookup failures throw so that Linear retries
the delivery. Deleted comments are ignored, a session that can't be found
falls back to the comment thread, and if the author can't be read, the event
has no `message`. The delivery is marked as handled right before
handlers run, so Linear can retry a failure before that point. After it,
handlers run at most once.

## Linear quirks worth remembering

- **Three identity flavours.** Personal user tokens, OAuth user
  tokens, and OAuth app-user tokens. Comment attribution differs;
  always prefer the app-user token for bot-style attribution.
- **Webhook delivery latency.** Linear can deliver events out of
  order during high-traffic windows. Handlers must be idempotent.
- **Comment edit window.** Older comments cannot be edited; surface
  this gracefully when streaming aborts.
- **Workspace-scoped emoji.** Reactions accept standard emoji plus
  the workspace's custom emoji set. There is no global emoji namespace.
- **GraphQL pagination.** `fetchMessages` / `fetchChannelMessages`
  use cursor pagination via `pageInfo.endCursor` — keep cursors
  out of public types.
- **Issue identifiers vs IDs.** `ENG-123` is the human identifier
  shown in URLs. Linear accepts it in place of the UUID when reading an
  issue or creating a comment, but webhooks send the UUID. Compare or
  store IDs by UUID.

## Testing approach

- **Unit tests** colocated with each module (`*.test.ts`). The
  GraphQL request shape tests in `utils.test.ts` are the most
  comprehensive — extend them when adding new mutations or queries.
- **GraphQL transport** is mocked at the `fetch` boundary; never hit
  `api.linear.app` from unit tests.

When you add a new event type or mutation, use a sanitized fixture in a regression test.

## Coding conventions

- Use named exports throughout. No default exports.
- GraphQL helpers belong in `utils.ts` — keep `index.ts` focused on
  the adapter contract.
- Errors map to `@chat-adapter/shared` (`AuthenticationError`,
  `AdapterRateLimitError`, `NetworkError`, `ValidationError`).
- Top-level regex literals (`IDENTIFIER_REGEX`, `MENTION_REGEX`,
  etc.).
- Always pass tokens through `withInstallationToken` instead of
  reading them ad-hoc from state.

## Releases

Behavioural changes need a changeset (`pnpm changeset`, choose
`@chat-adapter/linear` plus `chat` if a public type changed). Sample
fixtures and AGENTS.md edits don't.

## Where to look next

- User-facing docs: [`apps/docs/content/adapters/official/linear.mdx`](../../apps/docs/content/adapters/official/linear.mdx)
- README: [`packages/adapter-linear/README.md`](README.md)
- Shared error/utility helpers: [`packages/adapter-shared/src/index.ts`](../adapter-shared/src/index.ts)
- Core Adapter contract: [`packages/chat/src/types.ts`](../chat/src/types.ts)
