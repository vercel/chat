# AGENTS.md — `@chat-adapter/telegram`

Guidance for coding agents working inside the Telegram adapter
package. The top-level repository [AGENTS.md](../../AGENTS.md) covers
monorepo-wide build, lint, and release rules — read it first. This
file documents the adapter-specific surface, conventions, and pitfalls.

## Overview

`@chat-adapter/telegram` connects a Chat SDK bot to a Telegram bot
account via the official Bot API. It covers:

- HTTP webhook endpoint at `/api/webhooks/telegram` (or polling for
  long-running processes), validated with the optional `secret_token`
  header.
- Inline keyboards for buttons (cards/actions are rendered as a text
  body plus an inline keyboard footer).
- Native message edits — Telegram supports per-message edits, which
  pairs nicely with streaming.
- Reactions, typing indicators, file uploads (photo, document,
  animation, video), and forwarded message handling.
- Group chats with optional topic threads (Forums) and direct
  messages.

## Directory layout

```
packages/adapter-telegram/
├── src/
│   ├── index.ts             # TelegramAdapter + createTelegramAdapter
│   ├── index.test.ts
│   ├── cards.ts             # Card → text + inline keyboard
│   ├── cards.test.ts
│   ├── markdown.ts          # TelegramFormatConverter (mdast ↔ MarkdownV2)
│   ├── markdown.test.ts
│   ├── split.ts             # Split long messages into parts that fit
│   ├── split.test.ts
│   ├── truncate.ts          # Plain-text truncation that doesn't split a URL
│   ├── truncate.test.ts
│   └── types.ts             # Bot API typings
├── sample-messages.md       # captured Telegram updates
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
pnpm --filter @chat-adapter/telegram build
pnpm --filter @chat-adapter/telegram test
```

Replay tests live in
`packages/integration-tests/src/replay-telegram-*.test.ts`.

## Public surface

Main exports from `src/index.ts`:

- `createTelegramAdapter(config?)` — primary factory. Auto-detects
  `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET_TOKEN`, and the optional
  `TELEGRAM_BOT_USERNAME` (used for mention detection in groups).
- `botToken` accepts a static string or async resolver and is resolved for each
  Telegram Bot API or file-download request. This supports outbound-only
  Vercel Connect authentication while native webhooks keep `secretToken`.
  Webhook deduplication is scoped with the stable bot ID returned by `getMe`,
  never the potentially rotating token. Failed startup identity lookups retry
  lazily on later verified webhooks.
- `TelegramAdapter` class — implements `Adapter<TelegramThreadId,
  unknown>`. Public methods: `handleWebhook`, `postMessage`, `reply`,
  `editMessage`, `deleteMessage`, `addReaction`, `removeReaction`,
  `startTyping`, `fetchThread`, `fetchMessages`, `fetchSingleMessage`,
  `fetchChannelInfo`, `postChannelMessage`, `openDM`, `setWebhook`,
  `deleteWebhook`, `getMe`.
- Configuration: `TelegramAdapterConfig`, `TelegramThreadId`.
- Helpers: `TelegramFormatConverter`, `escapeMarkdownV2`,
  `applyTelegramEntities`. `encodeThreadId`, `decodeThreadId`, and
  `isDM` are methods on `TelegramAdapter`. The card helpers in
  `cards.ts` are internal and not exported from the package.

## Thread ID format

Telegram chats are identified by numeric `chat_id`. Forum threads
(Telegram's term for topic threads) carry a `message_thread_id`. The
adapter encodes both:

```
telegram:{chatId}                       # plain chat / DM
telegram:{chatId}:{messageThreadId}     # topic (forum group or private chat)
telegram:biz:{connectionId}:{chatId}    # Connected Business Bot chat
```

Only a message with `is_topic_message: true` gets the topic form. In a
regular supergroup Telegram also sets `message_thread_id` on a reply. It
identifies the reply thread by the message that started it, so for a reply
to a reply it is the thread's root, not the direct parent. That is a reply
chain, not a topic, so `getTopicThreadId` drops it and the reply stays on
`telegram:{chatId}`.

Build every thread ID for a Telegram `Message` with `threadIdForMessage`,
never from raw `message_thread_id`. For a sent message, pass the thread it
was posted to: the result keeps that thread's topic when the Bot API response
has no `is_topic_message`. Reaction updates carry no `is_topic_message`, so
they always resolve to `telegram:{chatId}`.

`isDM(threadId)` returns `true` when `chat.type === "private"`.

Business threads are their own channel: `channelIdFromThreadId` returns
the full `telegram:biz:...` ID, never the bare `telegram:{chatId}`, so
they do not share lock or history keys with the customer's direct bot
chat. Note that sharders keyed on the first two segments group every
business thread under `telegram:biz`.

## Webhook flow

`TelegramAdapter.handleWebhook(request, options)` is the entry point.

1. **Secret token verification** — when `webhookSecret` is configured,
   the adapter checks the `X-Telegram-Bot-Api-Secret-Token` header
   with a timing-safe comparison.
2. **Update routing**
   - `message` → `chat.handleIncomingMessage`. Mentions are detected
     by walking `entities[].type === "mention"` and matching the bot's
     `@username`.
   - `edited_message` → optional `onMessageEdit` hook.
   - `callback_query` → `chat.handleAction` (inline keyboard
     callbacks).
   - `inline_query` / `chosen_inline_result` → optional inline-mode
     hooks.
   - `message_reaction` → `chat.handleReaction`.
   - `my_chat_member` / `chat_member` → membership change hooks.
   - `business_connection` → cached in the state adapter (before the
     `allowedUserIds` gate, since it carries no customer id).
   - `business_message` / `edited_business_message` → resolve the
     connection from state (falling back to `getBusinessConnection`),
     drop owner-typed and `sender_business_bot` echoes, then route
     slash commands, media groups, and messages like `message`.
3. **`waitUntil`** — outbound API calls (`sendMessage`,
   `editMessageText`, etc.) run inside `waitUntil` so the webhook
   response lands quickly.

## Format conversion

Telegram supports two markup modes: `MarkdownV2` (strict, with many
escapes required) and `HTML`. `TelegramFormatConverter` (in
`markdown.ts`) targets `MarkdownV2`:

- mdast → MarkdownV2 — escapes the 18 reserved characters
  (`_*[]()~\`>#+-=|{}.!`) inside text nodes, preserves emphasis
  (`*bold*`, `_italic_`, `__underline__`, `~strike~`, `||spoiler||`),
  inline code (single backtick), code fences, blockquotes (`>`),
  links via `[label](url)`, and mentions via `[name](tg://user?id=…)`.
- MarkdownV2 → mdast — round-trips the same constructs. Custom emoji
  arrive as separate `entities[].type: "custom_emoji"`; the converter
  embeds them inline with their fallback text.
- Tables flatten to fixed-width code blocks (no native table support).
- mdast → plain text: when Telegram rejects a MarkdownV2 body with
  "can't parse entities", the adapter resends it with no `parse_mode`.
  `astToTelegramPlainText` builds that text and writes links and images
  as `label (url)`, because core `toPlainText` keeps only the label.

`renderPostable` builds the text body for outbound messages. When the
target chat type is `channel` and the bot is the channel owner, the
adapter falls back to `HTML` mode for richer rendering — a quirk
worth knowing when debugging.

## Cards (text + inline keyboard)

Telegram has no card primitive — instead, cards are rendered as a
text body with an inline keyboard footer. The body comes from the
shared `cardToFallbackText` and the keyboard from
`cardToTelegramInlineKeyboard` in `cards.ts`. Together they emit:

- Header / section text → MarkdownV2 paragraphs in the message body.
- Image → not rendered. `cardToFallbackText` skips `Image` children
  and the card's `imageUrl`, so send a picture as a message
  attachment instead (that path uses `sendPhoto`).
- Fields → bulleted MarkdownV2 lines.
- Buttons → `reply_markup.inline_keyboard[][]` rows. Each button has
  either `callback_data` (callback id) or `url` (`<LinkButton>`).
  An `Actions` block with more than 8 buttons wraps into evenly sized
  rows of at most 8 (11 → 6 + 5): Telegram keeps only the first 8
  buttons of a row and drops the rest.
- Button styles → `toButtonStyle` copies `primary` (blue) and `danger`
  (red) to the button's `style` field, for both `<Button>` and
  `<LinkButton>`. `default` and unset send no `style`. The field needs
  Bot API 9.4; an older self-hosted server reads button fields by name
  and ignores it, so there is no fallback request.
- Disabled buttons → rendered as normal buttons. Inline keyboards have
  no disabled state and `toInlineKeyboardRow` does not read `disabled`,
  so the tap still arrives as a `callback_query`.
- LinkButton → `url` button.
- Select / RadioSelect → not rendered. Telegram has no native select
  widget, so `toInlineKeyboardRow` skips them and they add no buttons.
  Offer the options as buttons instead.

Tables flatten as in markdown.

## Streaming

Telegram supports per-message edits cleanly, so streaming maps onto
the post-then-edit pattern. The adapter posts a placeholder, then
edits with `editMessageText` as deltas arrive. Min edit interval
defaults to 800 ms to stay under the per-bot rate limit.

## File uploads

`postMessage` accepts `FileUpload` objects (`{ filename, content,
contentType }`). The adapter picks the appropriate Bot API method:

- `image/*` → `sendPhoto`.
- `video/*` → `sendVideo`.
- `audio/*` → `sendAudio` or `sendVoice` depending on the codec.
- `image/gif` → `sendAnimation`.
- Everything else → `sendDocument`.

A single message can carry one attachment plus a caption. Multiple
`files` or compatible `attachments` are sent with `sendMediaGroup`.

## Telegram quirks worth remembering

- **MarkdownV2 escapes are mandatory.** Forgetting to escape a `.` in
  user-provided text 400s the request. The converter handles this,
  but raw API users must too.
- **Privacy mode** — group bots only see messages addressed to them
  unless privacy mode is disabled via `@BotFather`. The adapter
  surfaces this gotcha in `getMe()` output.
- **Reaction set is restricted** to a small list of emoji per chat
  unless the chat is a paid premium channel. The Bot API rejects
  unsupported reactions with 400.
- **Forum topics behave like channels.** The `message_thread_id`
  needs to be passed back on every reply; otherwise the bot posts at
  the chat root.
- **`message_id` is per-chat, not global.** Persist it together with
  the `chat_id`.
- **`secret_token`** is the only line of defence for HTTP webhooks
  — do not skip configuring it in production.

## Polling checkpoint and message cache

- Polling saves only real failures. `processPollingUpdates` treats
  a core `LockError` (the `drop` concurrency strategy) as a dropped
  update and never writes it to the checkpoint. Any other rejection
  is saved and retried with backoff.
- The checkpoint is bounded. `prunePollingEntries` discards an
  entry after `TELEGRAM_POLLING_MAX_ATTEMPTS` or
  `TELEGRAM_POLLING_MAX_ENTRY_AGE_MS`, and keeps at most
  `TELEGRAM_POLLING_MAX_PENDING` entries. It runs before every pass
  and on every save, and it keeps or discards an album's parts
  together.
- Drain passes are bounded. `selectPollingDrain` dispatches at
  most `TELEGRAM_POLLING_DRAIN_BATCH` saved groups per pass, oldest
  first. A group that has failed before never shares a pass with
  another group for its chat, so a retry never loses the thread
  lock to other saved work. Albums awaiting their first delivery
  may share a pass, as same-chat updates in a fresh batch do.
- The message cache is a `MessageStore` from
  `@chat-adapter/shared`: the newest 100 messages per thread, within
  a size budget across all threads. A message is not guaranteed to
  be readable after `cacheMessage`, so do not depend on
  `findCachedMessage` returning one that was just cached.

## Testing approach

- **Unit tests** colocated with each module (`*.test.ts`). The
  MarkdownV2 escape tests are extensive — extend them whenever you
  touch the converter.
- **Replay tests** in
  `packages/integration-tests/src/replay-telegram-*.test.ts` consume
  recorded `Update` payloads.
- **Bot API client** is mocked at the `fetch` boundary. Never hit
  `api.telegram.org` from unit tests.

When you add support for a new update type, capture a fresh fixture
in `sample-messages.md`.

## Coding conventions

- Use named exports throughout. No default exports.
- The Bot API typings live in `types.ts` — extend them in place
  rather than pulling a third-party dependency.
- Errors map to `@chat-adapter/shared` (`AuthenticationError`,
  `AdapterRateLimitError`, `NetworkError`, `ValidationError`).
- Top-level regex literals only — Telegram has many of them
  (`MARKDOWN_V2_ESCAPES`, `MENTION_REGEX`, etc.).
- Always escape user-provided text before concatenation. Format
  helpers (`escapeMarkdownV2`) live in `markdown.ts`.

## Releases

Behavioural changes need a changeset (`pnpm changeset`, choose
`@chat-adapter/telegram` plus `chat` if a public type changed). Sample
fixtures and AGENTS.md edits don't.

## Where to look next

- User-facing docs: [`apps/docs/content/adapters/official/telegram.mdx`](../../apps/docs/content/adapters/official/telegram.mdx)
- README: [`packages/adapter-telegram/README.md`](README.md)
- Shared error/utility helpers: [`packages/adapter-shared/src/index.ts`](../adapter-shared/src/index.ts)
- Core Adapter contract: [`packages/chat/src/types.ts`](../chat/src/types.ts)
- Sample webhook payloads: [`packages/adapter-telegram/sample-messages.md`](sample-messages.md)
