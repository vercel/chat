# Integration Tests

Integration tests for the Chat SDK that verify real-world webhook payloads are handled correctly.

## Test Categories

- **Unit tests** (`slack.test.ts`, `teams.test.ts`, `gchat.test.ts`) - Test adapter functionality with mock payloads
- **Replay tests** (`replay*.test.ts`) - Replay webhook fixtures
- **Emulator tests** (`src/emulator/<adapter>/*.test.ts`) - Drive the SDK against an in-process Emulate.dev server, one per supported adapter ([`@emulators/slack`](https://emulate.dev/docs/slack), [`@emulators/github`](https://emulate.dev/docs/github)). Assertions read the emulator's stateful store (messages, comments, reactions, installations) instead of mock call records. Each adapter is wired in via its `apiUrl` config. Inbound deliveries: the Slack flow re-signs `event_callback` payloads with `x-slack-signature` via a small in-test forwarder before handing them to `chat.webhooks.slack(...)`, while the GitHub flow is a near-passthrough because the emulator's `WebhookDispatcher` already signs with `X-Hub-Signature-256` exactly as the adapter expects. Helpers live in [`src/emulator/slack/utils.ts`](./src/emulator/slack/utils.ts) and [`src/emulator/github/utils.ts`](./src/emulator/github/utils.ts).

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

# Run with watch mode
pnpm --filter @chat-adapter/integration-tests test:watch
```

## End-to-end tests

Run `pnpm test:e2e` from the repository root after `pnpm install`. With Docker running, the command starts Redis 7 and PostgreSQL 16 on random loopback ports and removes the containers on exit. No Slack account is required.

- [Distributed delivery](./src/e2e/distributed.test.ts) sends signed Slack events to two Chat instances with independent clients. It checks duplicate deliveries, batching under contention, cancellation, and subscription and thread state after a restart. The cases run against Redis, ioredis, and PostgreSQL.
- [Next.js webhooks](./src/e2e/next.test.ts) builds and starts a production app with in-memory state. It sends HTTP requests to the route, holds the first reply until the response arrives, and checks both replies in the Slack emulator.

The `e2e` CI job runs the same command in parallel with `state-adapters` and starts its own Docker containers. To reuse local test servers, set **both** test URLs. Only use disposable databases: the tests create PostgreSQL tables and write test data under unique prefixes. They don't reset existing databases.

```bash
REDIS_TEST_URL=redis://127.0.0.1:6379 \
POSTGRES_TEST_URL=postgres://localhost/chat_test \
  pnpm test:e2e
```

## Teams emulator

The [Teams tests](./teams) send signed activities through `chat.webhooks.teams` and read the resulting messages through the adapter's Graph helpers. They cover channel replies, subscriptions, edits, deletion, pagination, direct messages, card actions, reactions, and authorization failures. You don't need a Microsoft tenant or Docker.

The `e2e` CI job builds [Emulate's Microsoft service](https://emulate.dev/docs/microsoft) separately because `@emulators/microsoft@0.15.0` doesn't include the Teams routes. The default integration suite doesn't require that checkout. To reproduce CI, use Node.js 24 and run these commands from the repository root after `pnpm install`:

```bash
git clone https://github.com/vercel-labs/emulate.git .emulate
git -C .emulate checkout --detach 0484e25c906014a9976aa9857d45be0c818fa110
(
  cd .emulate
  pnpm --filter . --filter '@emulators/microsoft...' install --frozen-lockfile
  pnpm -r --filter '@emulators/microsoft...' build
)
pnpm turbo build --filter=@chat-adapter/teams --filter=@chat-adapter/state-memory
pnpm --filter @chat-adapter/integration-tests test:teams
```

The [fixture](./teams/fixture.ts) verifies webhook signatures with the emulator's local keys through `webhookVerifier`. It wraps opaque Connector tokens for the Microsoft SDK and unwraps them on loopback. These tests don't exercise Microsoft's hosted key discovery or a live tenant.
