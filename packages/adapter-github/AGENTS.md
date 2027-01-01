# AGENTS.md — `@chat-adapter/github`

Guidance for coding agents working inside the GitHub adapter package.
The top-level repository [AGENTS.md](../../AGENTS.md) covers
monorepo-wide build, lint, and release rules — read it first. This
file documents the adapter-specific surface, conventions, and pitfalls.

## Overview

`@chat-adapter/github` connects a Chat SDK bot to issue and
pull-request comment threads on GitHub. It covers:

- HTTP webhook endpoint at `/api/webhooks/github` for `issues`,
  `issue_comment`, and `pull_request_review_comment` events,
  validated with HMAC-SHA256 against the webhook secret or with a
  custom `webhookVerifier`.
- Comment posting, editing, and deletion via the REST API. Issues
  and pull request conversations share the issue comment endpoints.
- Reactions on comments and on the opening message of an issue.
- Authentication with a personal access token, a GitHub App with
  installation-scoped tokens that auto-refresh, or a Vercel Connect
  installation token.
- Pull request artifacts, published through GitHub's preview REST API.

The adapter doesn't support DMs, file uploads, typing indicators, or
incoming reaction events. `startTyping` is a no-op.

## Directory layout

```
packages/adapter-github/
├── fixtures/                # Sanitized webhook payloads for tests
├── src/
│   ├── index.ts             # GitHubAdapter + createGitHubAdapter
│   ├── index.test.ts        # Main suite, alongside focused test files
│   ├── cards.ts             # PostableMessage / Card → markdown comment body
│   ├── cards.test.ts
│   ├── markdown.ts          # GitHubFormatConverter (mdast ↔ GFM)
│   ├── markdown.test.ts
│   └── types.ts             # Config, thread ID, and webhook event types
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
pnpm --filter @chat-adapter/github build
pnpm --filter @chat-adapter/github test
```

## Public surface

Main exports from `src/index.ts`:

- `createGitHubAdapter(config?)` — primary factory. Auto-detects
  `GITHUB_TOKEN` or `GITHUB_APP_ID` and `GITHUB_PRIVATE_KEY` (PEM),
  `GITHUB_WEBHOOK_SECRET`, and the optional `GITHUB_INSTALLATION_ID`
  for single-installation deployments. It also reads
  `GITHUB_BOT_USERNAME`, `GITHUB_BOT_USER_ID`, and `GITHUB_API_URL`.
- `GitHubAdapter` class — implements `Adapter<GitHubThreadId,
  GitHubRawMessage>`. Public methods: `handleWebhook`, `postMessage`,
  `editMessage`, `deleteMessage`, `stream`, `addReaction`,
  `removeReaction`, `fetchThread`, `listThreads`, `fetchMessages`,
  `fetchMessage`, `fetchChannelInfo`, `fetchSubject`, `getUser`,
  `getInstallationId`, `encodeThreadId`, `decodeThreadId`,
  `publishArtifact`, `listArtifacts`, `getArtifact`, and
  `deleteArtifact`. The `octokit` getter exposes the underlying
  Octokit client.
- Types: `GitHubAdapterConfig` and its per-mode variants,
  `GitHubThreadId`, `GitHubRawMessage`, `GitHubWebhookVerifier`,
  `GitHubArtifact`, and `GitHubArtifactInput`.

`renderGitHubComment` and `GitHubFormatConverter` are internal to the
package.

## Thread ID format

GitHub URLs use `{owner}/{repo}/issues/{number}` and
`{owner}/{repo}/pull/{number}`. The adapter encodes the same shape:

```
github:{owner}/{repo}:{prNumber}                    # PR conversation
github:{owner}/{repo}:{prNumber}:rc:{commentId}     # Review comment thread
github:{owner}/{repo}:issue:{issueNumber}           # Issue and its comments
```

`GitHubThreadId.prNumber` holds the number for both issues and pull
requests. `type` is `"pr"` by default or `"issue"`. In a review
thread, `reviewCommentId` is the ID of the root comment.
`encodeThreadId` / `decodeThreadId` are the only sanctioned
constructors.

The channel ID is `github:{owner}/{repo}`. `listThreads` lists only
open pull requests in that repository.

The opening message of an issue uses the thread ID as its message ID
because issue IDs and comment IDs can overlap. Its `raw` keeps the
`"issue_comment"` type for compatibility and carries the original
issue in `raw.issue`. `fetchMessage` and reactions accept that ID,
but `editMessage` and `deleteMessage` reject it. `fetchMessages`
returns only comments.

## Webhook flow

`GitHubAdapter.handleWebhook(request, options)` is the entry point.

1. **Signature verification** — every delivery includes
   `X-Hub-Signature-256` (HMAC-SHA256 over the raw body). The adapter
   verifies it against `webhookSecret` with a timing-safe compare. A
   configured `webhookVerifier` replaces this check.
2. **Installation handling.** With a fixed installation ID, the
   adapter rejects handled events from other installations with 404.
   Deliveries without an `installation` object still pass. In
   multi-tenant mode, it saves `installation.id` for the repository.
3. **Event routing**
   - `ping` → `pong`.
   - `issues` (`opened`) → `chat.processMessage`. The message text
     combines the issue title and body.
   - `issue_comment` → `chat.processMessage` for `created`,
     `chat.processMessageUpdated` for `edited`, and
     `chat.processMessageDeleted` for `deleted`. `issue.pull_request`
     marks a pull request conversation.
   - `pull_request_review_comment` → the same three calls, scoped to
     the review thread.
   - Other events and actions get a 200 response and are ignored.
4. **Token resolution** — outbound API calls for a repository go
   through `getOctokitForThread(owner, repo)`, which reads the saved
   installation ID in multi-tenant mode. `getOctokit` caches one
   Octokit client per installation, and `@octokit/auth-app` mints and
   refreshes its token.

The adapter drops events whose `sender.id` matches the bot user ID.
It sets `isMention` with `markdownMentionsUser` from
`@chat-adapter/shared`, which matches `@{userName}` or `@{botUserId}`
outside code, block quotes, and raw HTML.

## Authentication (GitHub App)

Three pieces are required: the App ID, the App private key, and a
webhook secret. For multi-installation apps, the adapter:

- Reads the installation ID from the webhook payload
  (`installation.id`).
- Stores it in the state adapter under
  `github:install:{owner}/{repo}`. Installation tokens stay in
  Octokit's in-memory cache.
- Exposes the current delivery's client through `octokit` inside
  webhook handlers. Outside a handler, that getter throws.

For single-installation deployments, set `GITHUB_INSTALLATION_ID`
explicitly and skip the lookup.

When no auth fields are passed in config, `GITHUB_TOKEN` takes
precedence over the App environment variables. Vercel Connect mode
takes an `installationToken` and a `webhookVerifier` instead.

## Format conversion

`GitHubFormatConverter` (in `markdown.ts`) delegates to
`parseMarkdown` and `stringifyMarkdown` from `chat`:

- mdast → GitHub Flavored Markdown — straightforward; GFM is a
  superset of mdast. Tables, fenced code with language hints,
  task lists, footnotes, and strikethrough all round-trip cleanly.
- GFM → mdast — same. The tricky bits are GFM tables, autolinks
  (`https://…` becomes a link automatically), and
  `@mentions` / `#issues` / `commit-sha` references which the
  converter preserves as text by default.

`renderGitHubComment` returns the body of a comment. Strings and
`{ raw }` pass through unchanged, `{ markdown }` and `{ ast }` go
through the converter, and emoji placeholders become Unicode. Cards
are rendered as a markdown body — GitHub has no card primitive.

## Cards (markdown comments)

`renderGitHubComment` calls `cardToMarkdown` from
`@chat-adapter/shared` with an escape function for link and image
URLs:

- Title → bold text, followed by the subtitle.
- Section → its children in source order.
- Field → `**label:** value` on its own line.
- Image → markdown image (`![alt](url)`).
- Link / LinkButton → markdown links. GitHub doesn't support
  interactive buttons inside comments, so other actions render as
  `**[label]**`.
- Divider → `---`.
- Table → GFM table.

## GitHub quirks worth remembering

- **Bot accounts append `[bot]`** to their login. `detectBotUserId`
  looks up `{slug}[bot]` to find the bot user ID for a GitHub App.
- **Reaction set is fixed** (`+1`, `-1`, `laugh`, `hooray`, `confused`,
  `heart`, `rocket`, `eyes`). `emojiToGitHubReaction` maps unknown
  emoji to `+1`.
- **Review comments vs issue comments** are different endpoints. The
  adapter chooses based on `reviewCommentId` in the decoded thread
  id; never mix them.
- **Streaming is buffered.** `stream` collects the text and posts one
  comment, because GitHub rejects an empty placeholder and rapid
  edits risk secondary rate limits.
- **Webhook redeliveries.** GitHub doesn't retry failed deliveries
  automatically, but they can be redelivered. `Chat` deduplicates new
  messages by message ID for a limited time, so keep handlers
  idempotent.
- **`X-GitHub-Delivery`** identifies a delivery. The adapter doesn't
  read it. Persist it for replay protection if the bot performs side
  effects.

## Testing approach

- **Unit tests** colocated with each module (`*.test.ts`). Most mock
  Octokit. `cards.test.ts` parses rendered cards back into mdast
  because malformed markdown can still look plausible.
- **Emulator tests** live in
  `packages/integration-tests/src/emulator/github/`.
- Use a test key for JWT signing. Never commit a GitHub App private key.

When you add a new event type, use a sanitized fixture in a regression test.

## Coding conventions

- Use named exports throughout. No default exports.
- Webhook event types live in `types.ts` — extend rather than
  importing from `@octokit/webhooks-types` to keep the bundle small.
- The adapter throws `ValidationError` and `AuthenticationError` from
  `@chat-adapter/shared`. Octokit errors aren't mapped to shared
  error types.
- `subclass.test-d.ts` checks that selected protected members stay
  accessible to subclasses.
- Top-level regex literals (`COMMENT_ID_PATTERN`,
  `PR_THREAD_PATTERN`, etc.).
- The App private key is sensitive — never log it, never round-trip
  it through structured logging or error messages.

## Releases

Behavioural changes need a changeset (`pnpm changeset`, choose
`@chat-adapter/github` plus `chat` if a public type changed). Sample
fixtures and AGENTS.md edits don't.

## Resources

- [Ship a GitHub code review bot with Hono and Redis](https://vercel.com/kb/guide/ship-a-github-code-review-bot-with-hono-and-redis) — Walks through building a GitHub bot that reviews pull requests on demand. When a user @mentions the bot on a PR, Chat SDK picks up the mention, spins up a Vercel Sandbox with the repo cloned, and uses AI SDK to analyze the diff.

See all guides and templates at [chat-sdk.dev/resources](https://chat-sdk.dev/resources).

## Where to look next

- User-facing docs: [`apps/docs/content/adapters/official/github.mdx`](../../apps/docs/content/adapters/official/github.mdx)
- README: [`packages/adapter-github/README.md`](README.md)
- Shared error/utility helpers: [`packages/adapter-shared/src/index.ts`](../adapter-shared/src/index.ts)
- Core Adapter contract: [`packages/chat/src/types.ts`](../chat/src/types.ts)
