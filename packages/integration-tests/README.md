# Integration Tests

Integration tests for the Chat SDK that verify real-world webhook payloads are handled correctly.

## Test Categories

- **Unit tests** (`slack.test.ts`, `teams.test.ts`, `gchat.test.ts`) - Test adapter functionality with mock payloads
- **Replay tests** (`replay*.test.ts`) - Replay webhook fixtures
- **Emulator tests** (`src/emulator/<adapter>/*.test.ts`) - Drive the SDK against an in-process Emulate.dev server, one per supported adapter ([`@emulators/slack`](https://emulate.dev/docs/slack), [`@emulators/github`](https://emulate.dev/docs/github), [`@emulators/linear`](https://emulate.dev/docs/linear)). Assertions read the emulator's stateful store (messages, comments, reactions, installations) instead of mock call records. Each adapter is wired in via its `apiUrl` config. Inbound deliveries: the Slack flow re-signs `event_callback` payloads with `x-slack-signature` via a small in-test forwarder before handing them to `chat.webhooks.slack(...)`, while the GitHub flow is a near-passthrough because the emulator's `WebhookDispatcher` already signs with `X-Hub-Signature-256` exactly as the adapter expects. Helpers live in [`src/emulator/slack/utils.ts`](./src/emulator/slack/utils.ts) and [`src/emulator/github/utils.ts`](./src/emulator/github/utils.ts).
- **Teams authentication** ([tests](./src/emulator/teams/auth.test.ts)) - Run the Teams token and Graph helpers against the npm release of `@emulators/microsoft` in memory. These tests check client credentials, token scopes, revocation, and directory lookups. The package doesn't serve Teams messages or Bot Connector activities. The replay suite still covers those flows.

The [Linear agent session tests](./src/emulator/linear/agent-sessions.test.ts) send signed webhooks directly to `chat.webhooks.linear` and read replies from the emulator. They start with a saved installation because Emulate 0.15 doesn't expose `viewer.organization`. This tests delegation, comment mentions, and follow-up prompts without contacting Linear. It doesn't test OAuth setup or ordinary comment threads.

### AI Gateway tests

The [Slack and AI Gateway tests](./src/emulator/slack/ai-gateway.test.ts) route the AI SDK's `fetch` requests to [Emulate AI](https://emulate.dev/docs/ai) in memory. Each test supplies its own rules. Unmatched requests fail instead of returning a default response. You don't need a Gateway key or a separate server.

The tests check the tool results the model receives and the messages and subscriptions that Chat creates. The Slack emulator doesn't support native streaming, so the successful tool loop collects `fromFullStream` output before posting a text reply. The disconnect test passes the stream directly to `thread.post()`.

Run the tests from the repository root after building the workspace packages:

```bash
pnpm --filter @chat-adapter/integration-tests exec vitest run ai-gateway.test.ts
```

## Replay Tests

Replay tests use recorded webhook payloads from production to verify the SDK handles real interactions correctly.

**See [fixtures/replay/README.md](./fixtures/replay/README.md) for:**
- How to add fixtures
- Fixture format documentation
- Platform-specific webhook formats

## Running Tests

```bash
# Run the default integration suite without Docker
pnpm --filter @chat-adapter/integration-tests test

# Build dependencies and run only Linear agent sessions
pnpm turbo build --filter='@chat-adapter/integration-tests...'
pnpm --filter @chat-adapter/integration-tests exec vitest run src/emulator/linear

# Run with watch mode
pnpm --filter @chat-adapter/integration-tests test:watch
```

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## End-to-end tests

Run `pnpm test:e2e` from the repository root after `pnpm install`. With Docker running, the command starts Redis 7 and PostgreSQL 16 on random loopback ports and removes the containers on exit. No Slack account is required.

- [Distributed delivery](./src/e2e/distributed.test.ts) sends signed Slack events to two Chat instances with independent clients. It checks duplicate deliveries, batching under contention, cancellation, and subscription and thread state after a restart. The cases run against Redis, ioredis, and PostgreSQL.
- [Astro webhooks](./src/e2e/astro.test.ts) scaffolds a bot with `create-chat-sdk` and sends form-encoded Slack commands and button clicks through the Astro development server. It checks that the Slack adapter verifies signatures and Astro rejects cross-origin forms.
- [Next.js webhooks](./src/e2e/next.test.ts) builds and starts a production app with in-memory state. It sends HTTP requests to the route, holds the first reply until the response arrives, and checks both replies in the Slack emulator.

The `e2e` CI job runs the same command in parallel with `state-adapters` and starts its own Docker containers. To reuse local test servers, set **both** test URLs. Only use disposable databases: the tests create PostgreSQL tables and write test data under unique prefixes. They don't reset existing databases.

```bash
REDIS_TEST_URL=redis://127.0.0.1:6379 \
POSTGRES_TEST_URL=postgres://localhost/chat_test \
  pnpm test:e2e
```
