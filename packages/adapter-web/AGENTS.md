# AGENTS.md — `@chat-adapter/web`

Guidance for coding agents working inside the Web adapter package.
The top-level repository [AGENTS.md](../../AGENTS.md) covers
monorepo-wide build, lint, and release rules — read it first. This
file documents the adapter-specific surface, conventions, and pitfalls.

## Overview

`@chat-adapter/web` lets a Chat SDK bot serve a browser chat UI
alongside Slack, Teams, Discord, and the rest. The same handlers fire
for every platform. The Web adapter speaks one of two wire protocols,
chosen with the `protocol` config option:

- `"ai-sdk"` (default): the AI SDK UI message stream, for `useChat`
  from `@ai-sdk/react`, `@ai-sdk/vue`, and `@ai-sdk/svelte`.
- `"ag-ui"`: AG-UI events, for TanStack AI's `fetchServerSentEvents`
  connection and other AG-UI clients.

The server entry implements both protocols by hand and has no runtime
dependency on `ai` or any client SDK.

What it covers:

- HTTP endpoint at `/api/chat` (or wherever the adapter is mounted).
  Handles POST requests carrying the client's chat request body and
  responds over SSE with an AI SDK UI message stream (`"ai-sdk"`) or
  AG-UI events (`"ag-ui"`).
- Native streaming via the SSE protocol — no edit loop, no rate
  limiting, abort propagation through `request.signal` to the
  handler.
- DM-style routing — every browser session is treated as a DM thread
  scoped to the resolved user.
- Optional persisted message history through the configured state
  adapter (so handlers can use `thread.messages` across requests).
- Thin React wrapper at `@chat-adapter/web/react` that preconfigures
  `@ai-sdk/react`'s `useChat` with a `DefaultChatTransport`.

## Directory layout

```
packages/adapter-web/
├── src/
│   ├── index.ts             # createWebAdapter factory + public types
│   ├── adapter.ts           # WebAdapter class implementation
│   ├── als.ts               # AsyncLocalStorage scope for the active request
│   ├── client-action.ts     # sendWebAction helper for framework entries
│   ├── protocol.ts          # ai-sdk and ag-ui wire protocols + SSE response
│   ├── format-converter.ts  # WebFormatConverter (mdast ↔ markdown)
│   ├── ui-message.ts        # WebUIMessage type for framework entries
│   ├── index.test.ts
│   ├── types.ts             # WebUser, request shape, data-part & action types
│   ├── react/index.ts       # useChat + sendAction + sendWebAction for React
│   ├── vue/index.ts         # useChat + sendAction + sendWebAction for Vue
│   └── svelte/index.ts      # useChat + sendAction + sendWebAction for Svelte
├── package.json
├── tsconfig.json
├── tsup.config.ts           # builds four entry points (server + react/vue/svelte)
├── vitest.config.ts
└── README.md
```

The `react/`, `vue/`, and `svelte/` subentries are published as
`@chat-adapter/web/react` etc. Keep the server entry free of any `ai`,
`@ai-sdk/*`, or framework imports. Only the framework subentries may
import them.

## Build, test, typecheck

```bash
pnpm build
pnpm dev
pnpm test
pnpm test:watch
pnpm typecheck
pnpm clean

# from repo root
pnpm --filter @chat-adapter/web build
pnpm --filter @chat-adapter/web test
```

Tests are pure unit tests — there are no replay fixtures because the
Web adapter has no platform side. Integration coverage comes via
`examples/nextjs-chat`.

## Public surface

Server entry (`@chat-adapter/web` → `src/index.ts`):

- `createWebAdapter(config)` — primary factory. Required:
  `userName` (bot name) and `getUser(request)` resolver. Optional:
  `protocol`, `persistMessageHistory`, `threadIdFor`, `logger`.
- `WebAdapter` class: implements `Adapter<WebThreadIdData, WebMessage>`.
  Public methods: `handleWebhook` (mounted at `/api/chat` etc.),
  `postMessage`, `editMessage`, `deleteMessage`, `addReaction`,
  `removeReaction`, `startTyping`, `fetchThread`, `fetchMessages`,
  `fetchSingleMessage`, `openDM`, `encodeThreadId`, `decodeThreadId`,
  `isDM`.
- Configuration and data/action types: `WebAdapterConfig` (alias
  `WebAdapterOptions`), `WebUser`, `WebThreadIdData`, `WebProtocolName`,
  `WebDataParts`, `WebCardData`, `WebTaskData`, `WebPlanData`,
  `WebActionInput`, `WebActionRequest`.
- Raw message type: `WebMessage` / `WebMessagePart` (`message.raw`).
  Part fields other than `type` are `unknown`. With `"ai-sdk"` the
  shape matches the AI SDK `UIMessage`, so handlers can cast with
  `message.raw as UIMessage`.
- `WebFormatConverter`.

Framework entries (`@chat-adapter/web/react`, `/vue`, `/svelte`):

- `useChat(options)` — wraps the framework's AI SDK `useChat` / `Chat`
  with a `DefaultChatTransport` pointed at `/api/chat` and adds
  `sendAction` and reactive `isActionPending` (returning
  `WebUseChatHelpers` in React and `WebChat` in Vue/Svelte). Serializes
  `sendAction` against `sendMessage` and `regenerate`.
- `sendWebAction`, `SendWebActionParams`, `WebSendActionOptions`,
  `WebActionInput`, `WebUIMessage`.

## Thread ID format

```
web:{user.id}:{conversationId}
```

`user.id` comes from `getUser(request)`. `conversationId` is the
`id` field AI SDK's useChat sends in its request body (`threadId` with
`"ag-ui"`) — when the client
supplies one (`useChat({ id: "support-chat" })`), it persists across
reloads; otherwise a fresh id is generated per request.

`threadIdFor` overrides the default if you want a different scheme
(e.g. one thread per user). Ids returned by `getUser` that contain
`:` are rejected with HTTP 400 — normalize them inside `getUser`
(base64-encode if your auth provider emits `provider:sub`-style ids).

`isDM(threadId)` always returns `true` — the Web adapter has no
group concept.

## Webhook flow

The adapter's `handleWebhook(request, options)` is mounted at the
chat route (typically `/api/chat`). It:

1. Calls `getUser(request)`. Returning `null` produces HTTP 401.
2. The protocol's `parseRequest` decodes the body to extract the
   conversation id and `messages[]`. Only the latest user message is
   consumed (the rest of the array is untrusted client state), and
   only allowlisted parts survive so a browser can't inject forged
   tool-call or approval state: text, file, and `data-*` for
   `"ai-sdk"`; text and media content parts for `"ag-ui"`. The last
   entry of `messages[]` must be a user message, so bodies ending in
   an assistant or tool message (client-side tool results, automatic
   resubmits) get HTTP 400. So does a conversation id (`id` or
   `threadId`) that is present but not a string.
3. Resolves the thread id via `threadIdFor` (default
   `web:{user.id}:{conversationId}`).
4. Routes to `chat.processMessage` with `deduplicate: false`, which
   persists the message into the configured state adapter when
   `persistMessageHistory: true`. Web requests are never redelivered,
   so a repeated message id is a regenerate or reload and runs the
   handler again. History keeps the earlier bot reply and stores the
   repeated user message twice.
5. Streams the handler's `thread.post` output back to the browser as
   SSE frames. The adapter writes protocol-neutral `text-start` /
   `text-delta` / `text-end` events and the protocol encodes them.

`request.signal` is plumbed through `als.ts` so calling `stop()` from
the React side aborts the handler's iterator.

## Authentication

`getUser` is the **security boundary**. Every request comes from a
browser with no Slack-style platform signature, so the adapter
delegates the identity check to the user-supplied function.

Patterns to support:

- NextAuth — `getServerSession(authOptions)`.
- Clerk — `auth()` + `sessionClaims`.
- Custom JWT — verify the bearer token in `Authorization`.
- Cookies — read a session cookie and look it up against your
  store.

Returning `null` produces 401; returning a `WebUser` with `id` set
unlocks the rest of the request lifecycle.

## Streaming

`thread.post` accepts an `AsyncIterable<string | StreamChunk>` and
pumps deltas straight onto the SSE response. There's no edit loop
and no rate limiting because the protocol is duplex by design — the
browser is the only consumer.

This pairs neatly with `streamText` from the AI SDK:

```typescript
import { streamText } from "ai";

bot.onDirectMessage(async (thread, message) => {
  const result = streamText({ model, prompt: message.text });
  await thread.post(result.textStream);
});
```

The adapter honours `request.signal`, so the iterator is short-
circuited as soon as the browser disconnects.

`streamChunkToDataEvent` in `adapter.ts` maps `task_update` and
`plan_update` chunks to `data-task` and `data-plan` events; keep it in
sync with `WebDataParts` in `types.ts` and `WebStreamEvent` in
`protocol.ts`. It returns `null` for a chunk it can't map, such as
Slack `blocks`, and
`stream()` skips those. `reasoning` chunks stream as `reasoning-*`
events, which core only passes on because the adapter sets
`supportsReasoningChunks`. At most one text or reasoning part is open
at a time: text and reasoning close each other, and so does a data
event that is new to the response. A data event the client already
holds (same type and id, tracked per request in `als.ts`) is replaced
in place on the client, so it leaves the open part alone. The next
text part gets the id `{id}-{n}` (the first keeps the stream's message
id), and reasoning parts get `{id}-reasoning-{n}`. A stream that
writes nothing sends one empty text part.

`data-plan` events are keyed by the request's assistant message id.
`handleWebhook` generates it, the `ai-sdk` protocol sends it in the
`start` chunk, and `stream()` reads it from the request context, so
every stream in one response updates the same plan part. `stream()`
returns a `raw` message listing the parts it wrote. Core doesn't
persist `raw` for sent messages, so `thread.messages` holds only their
text.

`postMessage` and `editMessage` emit `data-card` events
(`WebCardData = CardElement`) when passed a `CardElement` or
`{ card, fallbackText }`, keyed by the posted `messageId` so in-request
`editMessage` replaces the card in place (`editMessage` rejects non-card
edits with `NotImplementedError`). Before emitting, `sanitizeCardForUser`
filters `visibleTo` buttons for the resolved `user.id`, drops empty
`Actions` rows left behind, and strips `visibleTo` and raw `callbackUrl`
fields. `persistCardControls` stores the card's enabled button actions,
select options, and input IDs in the state adapter under
`web:card-actions:{threadId}:{userId}:{messageId}` (7-day TTL, cleared
when an edited card has no controls).

`handleWebhook` also accepts `{ type: "action", conversationId,
messageId, actionId, value?, values?, runId? }` requests with
`Content-Type: application/json`, authenticated by `getUser` and verified
against the stored card controls before routing to `chat.processAction`
inside an SSE response. `als.ts` tracks `threadId`, `closed`, and
`closeOpenPart` so writes to mismatched threads or after request closure
throw, and cards posted mid-stream close any open text/reasoning part.

`"ai-sdk"` sends these events unchanged as UI message stream chunks.
`"ag-ui"` sends reasoning as `REASONING_*` events and data events as
`CUSTOM` events named `task`, `plan`, and `card` (with `{ id, card }` as
`value` for cards). `WebUIMessage` (`ui-message.ts`) and `sendWebAction`
(`client-action.ts`) need the `ai` types, so they live outside the server
entry and are exported only from the framework entries (`react`, `vue`,
`svelte`).

## Format conversion

`WebFormatConverter` (in `format-converter.ts`) maps mdast to plain
markdown — the browser renderer (typically `streamdown` or
`react-markdown`) handles the actual rendering.

- mdast → markdown — straightforward; emits CommonMark plus GFM
  extensions (tables, strikethrough, task lists).
- markdown → mdast — relies on `mdast-util-from-markdown` from the
  core `chat` package.

`renderPostable` is identical to the markdown emitter for this
adapter — there's no platform-specific rewriting.

## Persistence

`persistMessageHistory` defaults to `true`. The Web adapter has no
platform-side history API, so the only way for handlers to see prior
turns via `thread.messages` is through the state adapter's cache.
The request body's `messages[]` is not an alternative source: the
adapter deliberately ignores everything except the latest user
message because a browser controls the array. Setting the flag to
`false` leaves handlers with only the current message.

## React hook

`@chat-adapter/web/react`'s `useChat` is a thin wrapper around
`@ai-sdk/react`'s hook of the same name:

```tsx
import { useChat } from "@chat-adapter/web/react";

const { messages, sendMessage, status, stop, regenerate } = useChat({
  api: "/api/chat",
  threadId: "support-1",
});
```

Options:

- `api` — endpoint path (default `/api/chat`).
- `threadId` — Chat SDK thread id surfaced as the request body's
  `id`. Strongly recommended.
- `experimental_throttle` — throttle wait in ms.
- `resume` — resume an in-flight stream.
- `...rest` — passes through to `@ai-sdk/react`'s `useChat`.

For advanced configuration, use `@ai-sdk/react`'s `useChat` directly;
there's nothing magical in the wrapper.

## Web quirks worth remembering

- **No platform side.** Several adapter behaviors (reactions, delete,
  file uploads, modals) throw `NotImplementedError`, and `postMessage` /
  `editMessage` work only while an HTTP request to `handleWebhook` is
  active.
- **Aborts on unmount.** When the user navigates away, the browser
  closes the SSE connection. The adapter forwards that as
  `request.signal.abort()`; handlers must stop work promptly.
- **Per-request `AsyncLocalStorage`** scope is provided by `als.ts`.
  Use it instead of mutable adapter state for anything request-
  scoped.
- **No webhook signature**, no platform secret. `getUser` is
  everything.
- **Cards as `data-card`.** Cards stream as `data-card` parts carrying
  the `CardElement` (`CUSTOM` `"card"` events on `"ag-ui"`), and
  framework helpers expose `sendAction` to route button clicks and
  input values back to `bot.onAction`. Modals and reactions remain
  unsupported.

## Testing approach

- **Unit tests** in `index.test.ts` exercise the request decoder,
  thread-id derivation, persistence path, and SSE output.
- The integration story is the `examples/nextjs-chat` app — run it
  locally to validate manual flows.

## Coding conventions

- Use named exports throughout. No default exports.
- Keep server code free of `ai`, `@ai-sdk/*`, and framework imports.
  Only the framework subentries (`src/react`, `src/vue`, `src/svelte`)
  may import them. New wire formats go in `protocol.ts`.
- Errors map to `@chat-adapter/shared` (`AuthenticationError`,
  `ValidationError`). The Web adapter has no rate-limit or network
  errors of its own.
- Top-level regex literals only.
- Avoid mutable adapter state — use `AsyncLocalStorage` via
  `als.ts` for request-scoped values.

## Releases

Behavioural changes need a changeset (`pnpm changeset`, choose
`@chat-adapter/web` plus `chat` if a public type changed). React
hook changes belong in the same package since they share the
version with the server entry.

## Where to look next

- User-facing docs: [`apps/docs/content/adapters/official/web.mdx`](../../apps/docs/content/adapters/official/web.mdx)
- README: [`packages/adapter-web/README.md`](README.md)
- Shared error/utility helpers: [`packages/adapter-shared/src/index.ts`](../adapter-shared/src/index.ts)
- Core Adapter contract: [`packages/chat/src/types.ts`](../chat/src/types.ts)
- Example app: [`examples/nextjs-chat`](../../examples/nextjs-chat)
