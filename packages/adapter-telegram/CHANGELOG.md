# @chat-adapter/telegram

## 4.50.0

### Patch Changes

- c36403b: Keep the blank line between paragraphs, lists, and other blocks inside a block quote when the adapter sends MarkdownV2. Previously, two quoted paragraphs in a file caption, a card, or a message sent without rich message support looked the same as one paragraph with a line break.
- 8ca220d: The Telegram adapter reports `edited_message`, `edited_channel_post`, and `edited_business_message` updates to `onMessageUpdated`. It used to send edits through the new message path with the original message ID, so the Chat dedupe dropped an edit made within 10 minutes and handled a later one as a new message. Edits also started a typing indicator in private chats. Telegram sends only the new version, so `previousMessage` is `undefined`. Edits no longer start typing or run slash commands. The adapter reports caption edits immediately. If the album is still pending, the combined message includes the updated caption.
  
  The catalog lists Telegram message edit events as supported.
- 1ee9a20: Keep link and image URLs when Telegram rejects MarkdownV2 and the adapter retries in plain text. Posts, replies, edits, media captions, streaming drafts, and final messages now use the same `label (url)` format as Instagram.
- Updated dependencies [2325eac]
- Updated dependencies [532cc84]
- Updated dependencies [e93c0c1]
- Updated dependencies [9151865]
- Updated dependencies [5ce4466]
- Updated dependencies [7b28479]
- Updated dependencies [fb88ca2]
- Updated dependencies [ee7989b]
- Updated dependencies [5572557]
- Updated dependencies [156b779]
- Updated dependencies [b18d69d]
- Updated dependencies [8415b8c]
- Updated dependencies [9fe14f4]
- Updated dependencies [75b6e94]
- Updated dependencies [8ca220d]
- Updated dependencies [6149eaa]
- Updated dependencies [76d2cc3]
- Updated dependencies [08b2acb]
- Updated dependencies [daa1c85]
- Updated dependencies [ea3d488]
- Updated dependencies [ea38d0f]
- Updated dependencies [705931c]
- Updated dependencies [5aeae9b]
- Updated dependencies [762fe53]
- Updated dependencies [0833bde]
- Updated dependencies [326e6a3]
- Updated dependencies [af8d1fe]
- Updated dependencies [04aff08]
- Updated dependencies [2309f7f]
- Updated dependencies [35c1518]
- Updated dependencies [7204fb2]
- Updated dependencies [b47c9dd]
- Updated dependencies [6c2cdf9]
- Updated dependencies [cb22ddb]
- Updated dependencies [c30fdb1]
- Updated dependencies [1ee9a20]
- Updated dependencies [91613fe]
- Updated dependencies [44d1963]
  - chat@4.50.0
  - @chat-adapter/shared@4.50.0

## 4.49.0

### Patch Changes

- Updated dependencies [51f0cda]
- Updated dependencies [8f6eb23]
- Updated dependencies [ee67682]
- Updated dependencies [36541bc]
- Updated dependencies [852986d]
  - chat@4.49.0
  - @chat-adapter/shared@4.49.0

## 4.48.0

### Patch Changes

- Updated dependencies [2ad1904]
- Updated dependencies [4259613]
- Updated dependencies [b169dcc]
  - chat@4.48.0
  - @chat-adapter/shared@4.48.0

## 4.47.0

### Patch Changes

- Updated dependencies [6f9a7b5]
  - chat@4.47.0
  - @chat-adapter/shared@4.47.0

## 4.46.0

### Patch Changes

- 859d012: Add `MessageStore` to `@chat-adapter/shared`, an in-memory message store that keeps the newest 100 messages of each thread and stays within a size budget of about 64 MB across all threads. The Telegram, Messenger, and Instagram adapters now use it for the messages `fetchMessages` returns, so the cache no longer grows with every message the process sees. Older messages beyond those limits are no longer returned.
- 3527c72: Pass `Button` and `LinkButton` `style` to Telegram inline keyboard buttons. `"primary"` and `"danger"` are sent as Telegram's `style` field and shown in blue and red. For `"default"`, no `style` is sent.
- 859d012: Polling mode now discards a message that the `drop` concurrency strategy rejects instead of saving it and retrying it. Messages for one chat that are fetched in the same `getUpdates` response count as arriving together, so one is handled and the rest are discarded; use the `queue` strategy to keep messages that arrive while a handler is running. Saved failed updates are now bounded: the adapter discards one after 10 failed attempts or one hour, keeps at most 1,000, and dispatches up to 100 per pass, with a retried update never sharing a pass with other saved work for its chat. The same limits apply to a checkpoint loaded when polling starts.
- Updated dependencies [859d012]
- Updated dependencies [34d5336]
- Updated dependencies [566e586]
- Updated dependencies [4ff668d]
  - @chat-adapter/shared@4.46.0
  - chat@4.46.0

## 4.45.0

### Minor Changes

- 2def4d3: Keep replies in a regular supergroup on the chat's thread. Outside forums, Telegram also sets `message_thread_id` on replies to identify the reply thread, and the adapter turned that into a separate `telegram:{chatId}:{messageThreadId}` thread. A bot subscribed to the chat never saw the reply. The adapter now uses `message_thread_id` as a thread only when `is_topic_message` is `true`, so forum topics keep their own threads.
  
  Upgrading: in a regular supergroup, replies now arrive on `telegram:{chatId}`. Anything your bot keyed on a `telegram:{chatId}:{n}` thread ID from such a group, such as subscriptions and `thread.setState` values, stops matching. Unless the bot is also subscribed to the chat itself, follow-ups in those reply threads reach `onNewMention` or `onNewMessage` instead of `onSubscribedMessage`. Calling `thread.subscribe()` from a reply now subscribes the bot to the whole chat, and `thread.post()` from a reply's handler no longer sends `message_thread_id`. Use `thread.reply()` to answer a specific message. Reply chains in the chat share one thread lock, so the `concurrency` strategy applies across them: with the default `drop`, a message that arrives while a handler is running for the same chat is discarded.
  
  Stop posting to stored `telegram:{chatId}:{n}` IDs from a regular supergroup. The adapter still sends `message_thread_id` for them and returns the message on the stored ID, while replies to it arrive on `telegram:{chatId}`.

### Patch Changes

- 08fff39: Give each polling `getUpdates` request a deadline of the long polling `timeout` plus 30 seconds. When a connection drops without a reset, for example after a network switch or a suspend and resume, the request used to wait until the operating system closed the socket, which can take 15 minutes or more, and the bot received no updates in that time. It now fails at the deadline, and the polling loop logs a `Telegram polling request failed` warning with `Telegram getUpdates request timed out` in its `error` field, backs off, and polls again on a new connection. The `getMe` and `deleteWebhook` requests have a 30 second deadline. Stopping polling and media group collection work as before.
- 7fd677e: Wrap an actions block with more than 8 buttons into evenly sized inline keyboard rows of at most 8. Telegram keeps only the first 8 buttons of a row and silently drops the rest, so cards with long button lists lost their last options.
- Updated dependencies [7012331]
- Updated dependencies [50c1116]
- Updated dependencies [d0ff1dc]
  - chat@4.45.0
  - @chat-adapter/shared@4.45.0

## 4.44.0

### Minor Changes

- 6300fe4: Add a `persistThreadHistory` option to the Telegram adapter. It defaults to `true`, so nothing changes unless you set it. With `false`, the Chat SDK stops saving Telegram messages in the state adapter, both incoming messages and the bot's own posts, for apps that keep their own transcript. `persistThreadHistory` is now typed `boolean`, so a subclass can also override it.
- 8494511: Add a `longMessages: "split"` option that sends text posts longer than Telegram's message limit as consecutive messages instead of truncating them. Parts are paced to Telegram's per-chat limits, split tables repeat their header row, and a rate-limited part after the first is sent again after Telegram's `retry_after` period. Ordered lists in MarkdownV2 messages now keep their start number.

### Patch Changes

- d3dc15a: `parseIncoming()` now skips markdown parsing for more kinds of input that are slow to parse, not just long text. Some messages under the 16,384-character limit took seconds to parse, threw a stack overflow, or produced trees too deep to serialize. Examples include unmatched `*`, `_`, or `~` in one paragraph, runs of `]` or `<`, `www.` repeated within one word, and lines that open hundreds of nested quotes or lists. Before parsing, `parseIncoming()` now also checks for more than 2,048 `*`, `_`, and `~` characters (`maxIncomingEmphasisMarkers`), more than 128 `]` characters (`maxIncomingClosingBrackets`), more than 512 `<` characters (`maxIncomingAngleBrackets`), more than 8 `www.` links in one word (`maxIncomingWwwAutolinks`), and lines nested more than 32 deep (`maxIncomingContainerMarkers`). These checks run in linear time and ignore characters inside fenced code blocks. After parsing, it checks for trees deeper than 128 levels (`maxIncomingAstDepth`), and it also falls back when `toAst()` throws a `RangeError`. When any limit is hit, the text is kept verbatim in a single text node. Converters can override `incomingFallbackText()` to clean up that text, and `exceedsIncomingBudget()` to check text they rewrite before parsing.
  
  The Discord gateway, Instagram, Linear, Messenger, Notion, Slack, Teams history, Telegram, Twilio, Web, WhatsApp, and XChat adapters now build incoming and fetched messages with `parseIncoming()` instead of parsing them without limits, and so does GitHub `listThreads` for pull request titles. These adapters didn't limit inbound length before, so messages over 16,384 characters now also lose markdown structure in `formatted`, while keeping their content in `text`. Deeply nested quotes no longer make these adapters drop the message, return a server error, or fail a whole page of history.
  
  Slack checks the limits once across a message's text, blocks, attachments, and table cells, checks the markdown it converts mrkdwn into, and on fallback decodes entities and renders mentions, channels, and links as parsed messages do. Discord, Google Chat, and WhatsApp check the markdown they convert platform text into. Teams checks the limits on decoded text, renders mentions and entities as plain text on fallback, and no longer backtracks for seconds on malformed links in incoming HTML.
- Updated dependencies [b8b6f0f]
- Updated dependencies [49e6833]
- Updated dependencies [d3dc15a]
- Updated dependencies [6c4457e]
- Updated dependencies [17f6005]
  - chat@4.44.0
  - @chat-adapter/shared@4.44.0

## 4.43.0

### Patch Changes

- Updated dependencies [115cd39]
- Updated dependencies [36325f3]
- Updated dependencies [a32470e]
- Updated dependencies [228b30d]
  - chat@4.43.0
  - @chat-adapter/shared@4.43.0

## 4.42.0

### Patch Changes

- 7d496a7: Count a reply to the bot as a mention (with `mentionOnReply`) in regular supergroups. The forum-topic exclusion for replies to the topic's creation message now applies only to topic messages (`is_topic_message`), so ordinary replies, which carry `message_thread_id` equal to the replied-to message's id, are no longer dropped.
- Updated dependencies [2f1cfa2]
- Updated dependencies [daaa0ac]
- Updated dependencies [fd291b8]
- Updated dependencies [19c7aa2]
- Updated dependencies [08081fa]
- Updated dependencies [19c7aa2]
- Updated dependencies [80e7bae]
- Updated dependencies [08081fa]
- Updated dependencies [7b7d73c]
- Updated dependencies [f8527b2]
- Updated dependencies [9a83b22]
- Updated dependencies [8178fdb]
- Updated dependencies [f635dbe]
  - chat@4.42.0
  - @chat-adapter/shared@4.42.0

## 4.41.1

### Patch Changes

- Updated dependencies [6f17495]
  - chat@4.41.1
  - @chat-adapter/shared@4.41.1

## 4.41.0

### Patch Changes

- f893470: Stop cutting Telegram MarkdownV2 messages and captions at a backtick inside a link destination. Messages that fit the length limit now ship exactly as rendered, and a length cut that lands inside a link, code span, or underline now removes the incomplete entity before the ellipsis.
- 91683e5: Wait for Telegram polling handlers to settle before advancing update offsets.
- Updated dependencies [f233ffe]
- Updated dependencies [6adca36]
- Updated dependencies [ad90432]
- Updated dependencies [683eadc]
- Updated dependencies [dc2a777]
- Updated dependencies [139d337]
- Updated dependencies [2e2426d]
- Updated dependencies [8421953]
- Updated dependencies [91683e5]
- Updated dependencies [056d883]
- Updated dependencies [c21ccbc]
- Updated dependencies [fcdc1c9]
  - chat@4.41.0
  - @chat-adapter/shared@4.41.0

## 4.40.0

### Minor Changes

- 043386b: Add Telegram Business mode support. Opt in via `businessMode: true`.
  
  The adapter handles `business_connection`, `business_message`, and `edited_business_message` updates, encodes business threads as `telegram:biz:{connectionId}:{chatId}`, and passes `business_connection_id` on outbound sends, edits, typing, file uploads, and inline-keyboard callbacks. Business threads are their own channel, slash commands route through `onSlashCommand`, deletes use `deleteBusinessMessages`, and connection state is cached in the state adapter so a revoked connection is honoured by every instance. Reactions on business threads throw a `NotImplementedError`, since the Bot API has no business variant of `setMessageReaction`.

### Patch Changes

- 43dba3d: Skip unused plain-text conversion for rich and Markdown native draft updates. Plain-text fallback and final delivery keep their existing behavior.
- Updated dependencies [f485255]
- Updated dependencies [b7c9316]
- Updated dependencies [4a0b5c0]
  - chat@4.40.0
  - @chat-adapter/shared@4.40.0

## 4.39.0

### Minor Changes

- c4a359e: require webhook verification by default with an explicit unverified opt-in
- 26a06ca: Add `mentionOnReply`: when enabled, a reply to one of the bot's own messages reports `isMention`, so a bot in a group keeps the conversation going without the handle being repeated. Off by default, so existing mention-only bots are unaffected, and readable from `TELEGRAM_MENTION_ON_REPLY`. Implicit forum-topic replies and the bot's own echoed messages never count, and polling mode now retries the startup `getMe` lazily so a transient outage cannot leave mention detection disabled.
- d5ebec1: Implement `reply` in the Telegram adapter so `Thread.reply()` threads the answer to its target instead of throwing `NotImplementedError`. The reference travels as Bot API `reply_parameters` and covers text, rich messages, documents, attachments and media groups; `allow_sending_without_reply` keeps delivery working when the target has been deleted. Malformed reply target ids are rejected before anything is sent, and a rich-message gateway that rejects `reply_parameters` falls back to a regular threaded send.
- a18e792: Describe the message kinds Telegram sends with no text and no file. A shared location, venue, contact, poll, dice, game, invoice or story used to arrive as an empty message: the payload carried the content, but a handler reading `text` saw nothing. Each now gets a short literal description (`📍 55.75, 37.61`, `👤 Ada Lovelace +1555…`, `📊 Lunch or dinner?`), and the structured payload stays on the raw message for anyone who needs the numbers.
- a0ba986: Parse stickers and animations. A sticker used to arrive as an empty message, since it carries no text, and an animation (Telegram GIF) was dropped entirely. A sticker now reports the emoji it stands for as its text (falling back to the sticker set name, then to "sticker") plus an attachment matching its real format: an image for a still WebP sticker, a video for a WebM one, a file for a Lottie (TGS) one. An animation arrives as a single video attachment; the redundant `document` field Telegram sets alongside it for backward compatibility is no longer reported as a second attachment.

### Patch Changes

- eddcd7e: Return Telegram file downloads as portable ArrayBuffer data while preserving Buffer support in the shared attachment contract.
- b6fa24c: guard attachment downloads across the remaining adapters

  Slack, Discord, and WhatsApp attachment downloads now go through the shared guarded downloader: private and internal addresses are refused (as URL literals, through DNS resolution, and after redirects), responses are capped at 25 MB, and downloads time out after 30 seconds. Slack sends the bot token only on hops to trusted Slack origins, and WhatsApp keeps its access token on Meta's media hosts and the configured Graph origin. Telegram enforces the same size cap and timeout with the Web Fetch API so downloads keep working in runtimes like Cloudflare Workers.

  `downloadAttachment` in `@chat-adapter/shared` now resolves `headers` per hop (pass a function to control what each redirect target receives), forwards the resolved headers to custom transports, and accepts an `onResponse` hook to reject unexpected final responses before the body is read.

- Updated dependencies [2ce2be0]
- Updated dependencies [153bd96]
- Updated dependencies [16ea171]
- Updated dependencies [169788b]
- Updated dependencies [eddcd7e]
- Updated dependencies [bb92688]
- Updated dependencies [5b538f6]
- Updated dependencies [e71bfea]
- Updated dependencies [929878b]
- Updated dependencies [500b7e6]
- Updated dependencies [b6fa24c]
  - chat@4.39.0
  - @chat-adapter/shared@4.39.0

## 4.38.1

### Patch Changes

- Updated dependencies [6cb933e]
- Updated dependencies [764e475]
  - chat@4.38.1
  - @chat-adapter/shared@4.38.1

## 4.38.0

### Minor Changes

- 0f24cc3: Preserve normalized replied-to message context and populate it from Telegram replies.
- 7a1150c: Add outbound-only Vercel Connect authentication for Telegram while retaining native webhook verification or polling.
- 3bbf3ff: Use post-and-edit streaming by default and make native Telegram drafts opt-in. Streams now render the same way in every chat type; set the new `nativeStreaming: true` config option to restore draft previews in private chats.

  The adapter now owns the post-and-edit loop so edits stay under Telegram's per-chat rate limit. Edits are throttled to a 1100ms floor, configurable with the new `streamingEditIntervalMs` option, and a rate-limited final edit is retried once instead of failing the post.

### Patch Changes

- 1d2b78d: Deduplicate repeated Telegram webhook updates by their update ID using the configured state adapter.
- 745fdf5: respect Telegram streaming rate limits and target XChat read receipts exactly
- Updated dependencies [0f24cc3]
- Updated dependencies [bdeb2bf]
- Updated dependencies [a0cba02]
- Updated dependencies [83ede7e]
- Updated dependencies [18d4a23]
  - chat@4.38.0
  - @chat-adapter/shared@4.38.0

## 4.37.0

### Patch Changes

- 629e655: Combine incoming Telegram media groups into one message with ordered attachments and the shared caption.
- Updated dependencies [2a2b2c5]
- Updated dependencies [4ac0455]
- Updated dependencies [0ec6a73]
- Updated dependencies [85e3d22]
  - chat@4.37.0
  - @chat-adapter/shared@4.37.0

## 4.36.0

### Patch Changes

- 53bf73d: Preserve Telegram stable media identifiers in normalized attachment metadata and report photo attachments as JPEG.
- Updated dependencies [257a32d]
- Updated dependencies [c5d86b1]
- Updated dependencies [0153a39]
- Updated dependencies [b547f45]
- Updated dependencies [caa6325]
  - chat@4.36.0
  - @chat-adapter/shared@4.36.0

## 4.35.0

### Minor Changes

- 54eea71: Add an optional Telegram user allowlist via `allowedUserIds` or the comma-separated `TELEGRAM_ALLOWED_USER_IDS` environment variable.

### Patch Changes

- 0701679: Cache the compiled bot-mention regex in `isBotMentioned` instead of recompiling it per message, and make the protected `sleep` helper accept an optional `AbortSignal` so `stopPolling()` interrupts the polling backoff delay immediately.
- Updated dependencies [80def3a]
- Updated dependencies [4cb7e5d]
- Updated dependencies [46681f5]
- Updated dependencies [93a58af]
- Updated dependencies [25f3099]
  - chat@4.35.0
  - @chat-adapter/shared@4.35.0

## 4.34.0

### Minor Changes

- 8d7ccdb: Add Telegram media group uploads for multiple files and attachments.

### Patch Changes

- 2531a42: Fix `detectMention` (and the Telegram adapter's `isBotMentioned`) falsely matching `@bot` when `@bot-dev` is mentioned. `\b` (word boundary) matches between a word character and a hyphen, so `/@bot\b/` incorrectly matches `@bot-dev`. Replaced with `(?![\w-])` to exclude hyphens.
- Updated dependencies [5c926f1]
- Updated dependencies [2531a42]
- Updated dependencies [1721fa0]
- Updated dependencies [4717a38]
- Updated dependencies [6714efc]
  - chat@4.34.0
  - @chat-adapter/shared@4.34.0

## 4.33.0

### Patch Changes

- Updated dependencies [3abdc69]
- Updated dependencies [0b63791]
- Updated dependencies [0c761f1]
- Updated dependencies [ef2542c]
- Updated dependencies [24a04d5]
- Updated dependencies [d4c52ca]
- Updated dependencies [076fe5d]
  - chat@4.33.0
  - @chat-adapter/shared@4.33.0

## 4.32.0

### Patch Changes

- 937cac9: fix(telegram): stop `trimToMarkdownV2SafeBoundary` from truncating valid messages at entity-marker characters (`_`, `*`, `~`) inside link URLs. Per the MarkdownV2 spec, only `)` and `\` are special inside the `(...)` part of an inline link, so URLs with raw underscores in query parameters (e.g. `?a_b=1&c_d=2&e_f=3`) are now left intact instead of being sliced mid-URL and degraded to plain text. Hard truncation that cuts inside a link URL now trims back to before the link's `[`.
- 4ee187a: Send Telegram typing actions immediately when private message updates arrive.
- Updated dependencies [eccc6b9]
- Updated dependencies [438f551]
- Updated dependencies [d034b8b]
- Updated dependencies [06af3e1]
- Updated dependencies [2e47351]
- Updated dependencies [efa9610]
  - chat@4.32.0
  - @chat-adapter/shared@4.32.0

## 4.31.0

### Minor Changes

- 4662309: add native rich message formatting and streaming for Telegram Bot API 10.1
- 9c936f8: Add support for routing Telegram bot commands to Chat SDK slash command handlers

### Patch Changes

- Updated dependencies [778ae69]
- Updated dependencies [171657a]
  - chat@4.31.0
  - @chat-adapter/shared@4.31.0

## 4.30.0

### Minor Changes

- 5461ea9: Add native Telegram private chat draft streaming with fallback streaming elsewhere.

### Patch Changes

- 9b8d8c4: expand npm `keywords` for adapter and state packages to improve discoverability (adds `chat-sdk`, `chatbot`, `ai-agent`, `ai-sdk`, `vercel`, plus platform-specific terms)
- Updated dependencies [5461ea9]
  - chat@4.30.0
  - @chat-adapter/shared@4.30.0

## 4.29.0

### Minor Changes

- add2730: support typed Telegram attachment uploads
- 2ffed48: Adapter internals are now `protected` rather than `private`, so consumers can subclass an adapter to override or extend its behavior (e.g. handling additional Telegram update types by overriding `processUpdate`).

### Patch Changes

- e60bc8c: chore: set supported Node versions in engines
- 711babe: Handle `video_note` (round video messages) in `extractAttachments`. Previously these messages were silently dropped; now they are returned as `video` attachments with `width`/`height` set to the clip's `length`.
- Updated dependencies [ac8a207]
- Updated dependencies [e60bc8c]
- Updated dependencies [add2730]
- Updated dependencies [b75eedb]
  - chat@4.29.0
  - @chat-adapter/shared@4.29.0

## 4.28.1

### Patch Changes

- Updated dependencies [0cc3d06]
  - chat@4.28.1
  - @chat-adapter/shared@4.28.1

## 4.28.0

### Patch Changes

- f46a6fb: fix(telegram): apply MarkdownV2 entity safety trim to streaming chunks
- 46d183b: Rename `messageHistory` → `threadHistory` (with backwards compatibility).

  The per-thread history cache was previously named `messageHistory`, which collides conceptually with the new cross-platform per-user Transcripts API. Renamed to `threadHistory` to make the distinction clear.

  **Renamed:**

  - `ChatConfig.messageHistory` → `ChatConfig.threadHistory`
  - `Adapter.persistMessageHistory` → `Adapter.persistThreadHistory`
  - `MessageHistoryCache` → `ThreadHistoryCache`
  - `MessageHistoryConfig` → `ThreadHistoryConfig`
  - File `message-history.ts` → `thread-history.ts`

  **Backwards compatibility:**

  - The old `ChatConfig.messageHistory` field is still read; `threadHistory` takes precedence when both are set.
  - The old `Adapter.persistMessageHistory` flag is still read; either flag being `true` enables persistence.
  - `MessageHistoryCache` and `MessageHistoryConfig` are re-exported as deprecated aliases of the new names.
  - The state-adapter storage key prefix (`msg-history:`) is **unchanged** — renaming it would silently orphan existing data.

  The `@chat-adapter/telegram` and `@chat-adapter/whatsapp` adapters now use `persistThreadHistory`. Custom adapters built against `persistMessageHistory` continue to work unchanged.

- Updated dependencies [eb5f94a]
- Updated dependencies [c1cd9b5]
- Updated dependencies [9824d33]
- Updated dependencies [46d183b]
- Updated dependencies [46d183b]
- Updated dependencies [3490a8c]
  - chat@4.28.0
  - @chat-adapter/shared@4.28.0

## 4.27.0

### Minor Changes

- 6b17c60: Add `apiUrl` config option for custom API endpoint configuration (e.g. GovSlack, GitHub Enterprise, GCC-High Teams)
- a520797: Add `chat.getUser()` method and `UserInfo` type for cross-platform user lookups. Implement `getUser` on Slack, Discord, Google Chat, GitHub, Linear, and Telegram adapters.

### Patch Changes

- 1e7c551: restore attachment fetchData after queue/debounce serialization
- b9a1961: Switch Telegram adapter's outbound `parse_mode` from legacy `Markdown` to `MarkdownV2`, and replace the standard-markdown passthrough renderer with a proper AST → MarkdownV2 renderer. Standard markdown (`**bold**`) and legacy `Markdown` (`*bold*`) use different syntaxes and have no shared escape rules, so any message containing `.`, `!`, `(`, `)`, `-`, `_` in regular text — which is virtually every LLM-generated message — was being rejected with `can't parse entities`. The new renderer walks the mdast tree and emits MarkdownV2 with context-aware escaping (normal text vs. code blocks vs. link URLs), uniformly applies MarkdownV2 `parse_mode` to every format-converter output (including AST messages, which previously shipped without `parse_mode` and rendered asterisks literally), and escapes card fallback text.

  Also fix silent message truncation that the MarkdownV2 migration widened from a rare bug into a reliable 400. The previous truncator sliced messages at 4096/1024 chars and appended literal `...`, but in MarkdownV2 `.` is a reserved character that must be escaped, the slice can leave an orphan trailing `\`, and it can cut through a paired entity (`*bold*`, `` `code` ``) leaving it unclosed — all of which cause `can't parse entities`. The two truncate methods are unified into `truncateForTelegram(text, limit, parseMode)`, which appends an escaped `\.\.\.` for MarkdownV2 and walks back past unbalanced entity delimiters or orphan backslashes before appending. Plain-text messages keep literal `...`.

  Internal typing hardening: `renderMarkdownV2` is now typed exhaustively on mdast's `Nodes` union with a `never` assertion, so new mdast node types fail the build rather than silently falling through. Introduce `TelegramParseMode = "MarkdownV2" | "plain"` replacing the previous `string | undefined` at call sites, with `toBotApiParseMode` mapping to the Bot API wire format at the boundary. The `chat` package gains a re-export of mdast's `Nodes` union so adapters can build exhaustively typed renderers without importing mdast directly.

- Updated dependencies [8a0c7b3]
- Updated dependencies [1e7c551]
- Updated dependencies [b0ab804]
- Updated dependencies [d630e6c]
- Updated dependencies [b9a1961]
- Updated dependencies [a520797]
- Updated dependencies [70281dc]
- Updated dependencies [9093292]
- Updated dependencies [7e90d9c]
- Updated dependencies [bca4792]
- Updated dependencies [37dbb4a]
- Updated dependencies [608d5f0]
- Updated dependencies [a179b29]
- Updated dependencies [a8f2aab]
  - chat@4.27.0
  - @chat-adapter/shared@4.27.0

## 4.26.0

### Patch Changes

- Updated dependencies [2235c16]
- Updated dependencies [ddb084b]
  - chat@4.26.0
  - @chat-adapter/shared@4.26.0

## 4.25.0

### Patch Changes

- Updated dependencies [2700ce8]
  - chat@4.25.0
  - @chat-adapter/shared@4.25.0

## 4.24.0

### Patch Changes

- 8d89274: fix: disable source maps in published packages
- Updated dependencies [8d89274]
- Updated dependencies [4f5d200]
- Updated dependencies [27b34e1]
  - @chat-adapter/shared@4.24.0
  - chat@4.24.0

## 4.23.0

### Patch Changes

- Updated dependencies [4166e09]
  - chat@4.23.0
  - @chat-adapter/shared@4.23.0

## 4.22.0

### Patch Changes

- Updated dependencies [f2d8957]
  - chat@4.22.0
  - @chat-adapter/shared@4.22.0

## 4.21.0

### Minor Changes

- d778f72: Switch adapters from optional dep to full dep on chat

### Patch Changes

- 1d36004: Set `parse_mode` to `"Markdown"` when posting messages with a `markdown` field, not only for card messages
- 85a1d7f: Convert Telegram message entities to markdown in parsed messages
- Updated dependencies [e45a67f]
- Updated dependencies [13ba1c7]
- Updated dependencies [95fd8ce]
  - chat@4.21.0
  - @chat-adapter/shared@4.21.0

## 4.20.2

### Patch Changes

- chat@4.20.2
- @chat-adapter/shared@4.20.2

## 4.20.1

### Patch Changes

- Updated dependencies [e206371]
- Updated dependencies [8d88b8c]
  - chat@4.20.1
  - @chat-adapter/shared@4.20.1

## 4.20.0

### Patch Changes

- ee1c025: Fix DM replies failing with "chat not found" due to double-prefixed channel ID in postChannelMessage
  - chat@4.20.0
  - @chat-adapter/shared@4.20.0

## 4.19.0

### Patch Changes

- Updated dependencies [eb49b2a]
- Updated dependencies [5b41f08]
- Updated dependencies [c4b0e69]
  - chat@4.19.0
  - @chat-adapter/shared@4.19.0

## 4.18.0

### Patch Changes

- Updated dependencies [a3cfc1a]
  - chat@4.18.0
  - @chat-adapter/shared@4.18.0

## 4.17.0

### Patch Changes

- Updated dependencies [cc65dc3]
  - chat@4.17.0
  - @chat-adapter/shared@4.17.0

## 4.16.1

### Patch Changes

- Updated dependencies [130e780]
- Updated dependencies [ff954f9]
- Updated dependencies [f27c89b]
  - chat@4.16.1
  - @chat-adapter/shared@4.16.1

## 4.16.0

### Minor Changes

- 02e7ef6: Implements table markdown rendering, and fully streaming markdown rendering including for Slack which has native streaming. Overhauls adapters to have better fallback-render behavior

### Patch Changes

- 24532a7: Add Telegram adapter runtime modes (`auto`, `webhook`, `polling`) with safer auto fallback behavior, expose `adapter.resetWebhook(...)` and `adapter.runtimeMode`, switch polling config to `longPolling`, and fix initialization when the chat username is missing.
- Updated dependencies [02e7ef6]
- Updated dependencies [9522b04]
- Updated dependencies [f5a75c9]
- Updated dependencies [f0c7050]
- Updated dependencies [73de82d]
  - @chat-adapter/shared@4.16.0
  - chat@4.16.0

## 4.15.0

### Minor Changes

- 0c688a0: Add a new Telegram adapter package with webhook handling, message send/edit/delete, reactions, typing indicators, DM support, and cached fetch APIs.

### Patch Changes

- Updated dependencies [0f85031]
- Updated dependencies [5b3090a]
  - chat@4.15.0
  - @chat-adapter/shared@4.15.0

## 4.13.4

### Minor Changes

- Initial Telegram adapter release.

### Patch Changes

- chat@4.13.4
- @chat-adapter/shared@4.13.4
