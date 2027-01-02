# @chat-adapter/messenger

## 4.50.0

### Patch Changes

- 75b6e94: Send text such as `snake_case` and `3 * 4` without extra backslashes in Twilio and Messenger messages. Hard breaks become newlines, and bare URLs, `www.` addresses, and email addresses appear without Markdown link syntax. Bold text and labeled links keep their Markdown formatting.
- 59d467f: Keep Messenger echoes in the recipient's thread when calling `parseMessage`, matching webhook delivery. The Page remains the message author.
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
- Updated dependencies [859d012]
- Updated dependencies [34d5336]
- Updated dependencies [566e586]
- Updated dependencies [4ff668d]
  - @chat-adapter/shared@4.46.0
  - chat@4.46.0

## 4.45.0

### Patch Changes

- 50c1116: Messenger, Instagram, and WhatsApp now verify webhooks with the same shared code. The `X-Hub-Signature-256` header must be `sha256=` followed by exactly 64 hex digits, and any other shape is rejected before the comparison. WhatsApp's log entry for a failed subscription check no longer includes `tokenMatch`. If computing the signature throws, WhatsApp now logs a warning and responds with 401, as Messenger and Instagram respond with 403.
  
  Messenger rate-limit errors now carry `retryAfter` from the `Retry-After` header, as Instagram's already did. Both adapters accept the header as whole seconds or as an HTTP date, and ignore any other value, such as `1.5` or `30abc`. When the Graph API returns an error status with a body that isn't JSON, Messenger and Instagram now map it by status, so a 429 becomes an `AdapterRateLimitError` where it used to be a `NetworkError` about parsing the response.
- Updated dependencies [7012331]
- Updated dependencies [50c1116]
- Updated dependencies [d0ff1dc]
  - chat@4.45.0
  - @chat-adapter/shared@4.45.0

## 4.44.0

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

### Patch Changes

- Updated dependencies [f485255]
- Updated dependencies [b7c9316]
- Updated dependencies [4a0b5c0]
  - chat@4.40.0
  - @chat-adapter/shared@4.40.0

## 4.39.0

### Patch Changes

- 153bd96: guard Messenger attachment downloads against SSRF and oversized responses

  `downloadAttachment` in `@chat-adapter/shared` accepts an optional `hosts` allowlist that restricts downloads, including redirect targets, to the given hosts and their subdomains. The Messenger adapter uses it to download attachment media only from Meta's `fbsbx.com` and `fbcdn.net` hosts, with the shared SSRF guard, 25 MB size cap, and 30 second timeout. External fallback and link-share URLs are rejected before any network request.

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

- 18d4a23: Add a shared thread API for marking messages as read across WhatsApp, Messenger, and XChat.

  Note for anyone calling `XchatAdapter.markAsRead()` directly: it now rejects when a receipt fails instead of logging a warning and resolving. Automatic read receipts are unaffected, since the adapter still catches and logs those internally. If you call the method yourself without awaiting it, add a `.catch()` so a failed receipt does not surface as an unhandled rejection.

### Patch Changes

- Updated dependencies [0f24cc3]
- Updated dependencies [bdeb2bf]
- Updated dependencies [a0cba02]
- Updated dependencies [83ede7e]
- Updated dependencies [18d4a23]
  - chat@4.38.0
  - @chat-adapter/shared@4.38.0

## 4.37.0

### Patch Changes

- Updated dependencies [2a2b2c5]
- Updated dependencies [4ac0455]
- Updated dependencies [0ec6a73]
- Updated dependencies [85e3d22]
  - chat@4.37.0
  - @chat-adapter/shared@4.37.0

## 4.36.0

### Patch Changes

- Updated dependencies [257a32d]
- Updated dependencies [c5d86b1]
- Updated dependencies [0153a39]
- Updated dependencies [b547f45]
- Updated dependencies [caa6325]
  - chat@4.36.0
  - @chat-adapter/shared@4.36.0

## 4.35.0

### Patch Changes

- Updated dependencies [80def3a]
- Updated dependencies [4cb7e5d]
- Updated dependencies [46681f5]
- Updated dependencies [93a58af]
- Updated dependencies [25f3099]
  - chat@4.35.0
  - @chat-adapter/shared@4.35.0

## 4.34.0

### Patch Changes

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

- Updated dependencies [eccc6b9]
- Updated dependencies [438f551]
- Updated dependencies [d034b8b]
- Updated dependencies [06af3e1]
- Updated dependencies [2e47351]
- Updated dependencies [efa9610]
  - chat@4.32.0
  - @chat-adapter/shared@4.32.0

## 4.31.0

### Patch Changes

- Updated dependencies [778ae69]
- Updated dependencies [171657a]
  - chat@4.31.0
  - @chat-adapter/shared@4.31.0

## 4.30.0

### Patch Changes

- 9b8d8c4: expand npm `keywords` for adapter and state packages to improve discoverability (adds `chat-sdk`, `chatbot`, `ai-agent`, `ai-sdk`, `vercel`, plus platform-specific terms)
- Updated dependencies [5461ea9]
  - chat@4.30.0
  - @chat-adapter/shared@4.30.0

## 4.29.0

### Minor Changes

- 2ffed48: Adapter internals are now `protected` rather than `private`, so consumers can subclass an adapter to override or extend its behavior (e.g. handling additional Telegram update types by overriding `processUpdate`).

### Patch Changes

- e60bc8c: chore: set supported Node versions in engines
- 06fb8e5: Align package shapes with the new `konsistent` conventions. All changes are
  backwards-compatible — previous type names are kept as deprecated aliases.

  - `@chat-adapter/gchat`, `@chat-adapter/slack`: moved `*AdapterConfig` (and
    related sub-types) into a `./types` module; the public re-exports from
    `index.ts` are unchanged.
  - `@chat-adapter/slack`: `createSlackAdapter` now accepts `SlackAdapterConfig`
    directly instead of `Partial<SlackAdapterConfig>`. Every field on the config
    was already optional, so no call sites need to change.
  - `@chat-adapter/messenger`: `MessengerAdapterConfig` fields are now optional
    (the factory still falls back to `FACEBOOK_*` env vars), and `logger` /
    `userName` live on `MessengerAdapterConfig` directly. The factory signature
    is now `createMessengerAdapter(config?: MessengerAdapterConfig)`.
  - `@chat-adapter/web`: renamed `WebAdapterOptions` to `WebAdapterConfig`; the
    old name is exported as a deprecated alias.
  - `@chat-adapter/whatsapp`: every field on `WhatsAppAdapterConfig` is optional
    (the factory still falls back to `WHATSAPP_*` env vars). `createWhatsAppAdapter`
    is now typed `(config?: WhatsAppAdapterConfig) => WhatsAppAdapter`.
  - `@chat-adapter/state-memory`: added an empty `MemoryStateAdapterOptions`
    type so the package matches every other state adapter; `createMemoryState`
    now accepts an optional argument of that type.
  - `@chat-adapter/state-ioredis`, `@chat-adapter/state-redis`,
    `@chat-adapter/state-pg`: the URL- and client-based option shapes were split
    into named interfaces (`*StateAdapterUrlOptions` /
    `*StateAdapterClientOptions`) and unified under `*StateAdapterOptions`. The
    factories now take the union type directly. Old names — `RedisStateClientOptions`,
    `CreateRedisStateOptions`, `PostgresStateClientOptions`,
    `CreatePostgresStateOptions`, `IoRedisStateClientOptions` — are kept as
    deprecated aliases.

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

### Minor Changes

- 68025ca: Add Messenger adapter with support for messages, reactions, postbacks, typing indicators, and webhook verification

### Patch Changes

- Updated dependencies [eb5f94a]
- Updated dependencies [c1cd9b5]
- Updated dependencies [9824d33]
- Updated dependencies [46d183b]
- Updated dependencies [46d183b]
- Updated dependencies [3490a8c]
  - chat@4.28.0
  - @chat-adapter/shared@4.28.0
