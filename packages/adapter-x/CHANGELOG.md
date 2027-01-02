# @chat-adapter/x

## 4.50.0

### Patch Changes

- 9375477: Limit the X adapter's in-memory history to the newest 100 messages per thread and about 64 MB overall. The adapter remembers reply targets for the 1,000 most recently active conversations and removes cached posts and DMs when X confirms deletion.
- 9151865: Add optional stack, columns, and carousel layout hints to sections, including JSX and React conversion. Slack, Teams, and Google Chat render eligible groups natively; unsupported groups retain the existing vertical rendering. Preserve nested controls and callback data in native layouts and fallbacks.
  
  Render nested inline links once in XChat fallback text. Export a shared section-layout test fixture from the adapter test kit.
- 0833bde: Fix how cards and incoming links render across adapters:
  
  - On GitHub, GitLab, and Linear, a `Divider` in a card `Section` no longer turns the text before it into a heading, and text after a `Table` or `Chart` no longer becomes a table row.
  - Card tables sent as Markdown to GitHub, GitLab, Linear, and Discord include the column alignment set with `align`.
  - Slack fallback text converts emoji placeholders in tables and charts.
  - Links parsed from X and Twitch messages leave out trailing sentence punctuation, so `https://example.com.` links to `https://example.com`.
- b8bfb22: Normalize the emoji on XChat reactions so handlers filtered by name run. Previously, `onReaction(["thumbs_up"], handler)` never matched a 👍 because `event.emoji.name` held the Unicode character. Filters that use the Unicode character still match. To compare against that character in a handler, use `event.rawEmoji`.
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

- 6f9a7b5: Keep the paragraphs of a Markdown block quote apart in the X and Twitch converters. Neither converter handled block quotes, so the base fallback joined the quoted blocks with nothing between them and `> First.\n>\n> Second.` came out as `First.Second.`. Now X separates the quoted blocks with a blank line, the same as unquoted paragraphs, and Twitch separates them with a space. A footnote definition with several paragraphs is separated the same way. Quote children that render to nothing are skipped, and a quote built from inline nodes still renders on one line. Images now render as their alt text and URL, the way links do, instead of being dropped. An image inside a link renders as its alt text followed by the link's URL. X also skips a top-level block that renders to nothing, such as an empty quote, and drops blank lines from the start and end of a code block, so neither leaves extra blank lines in a post. Inside a list item, X now indents every line of a multi-line block, such as a line break, a quote with several paragraphs, a code block or a table, to the item's content column instead of only the first line.
- Updated dependencies [6f9a7b5]
  - chat@4.47.0
  - @chat-adapter/shared@4.47.0

## 4.46.0

### Patch Changes

- Updated dependencies [859d012]
- Updated dependencies [34d5336]
- Updated dependencies [566e586]
- Updated dependencies [4ff668d]
  - @chat-adapter/shared@4.46.0
  - chat@4.46.0

## 4.45.0

### Patch Changes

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

- fcdc1c9: Honor an adapter's definitive `isMention: false` instead of re-detecting mentions from the message text.
  
  An adapter that reads structured platform content reports `true` or `false`, and the SDK falls back to matching `@username` in the text only when the adapter reports nothing. A definitive `false` now wins, so an adapter can suppress a mention that exists only in text its platform renders literally, such as a code sample. Adapters that previously returned `false` to mean "not detected" should return `undefined` instead. Direct messages are unchanged: with no `onDirectMessage` handler registered they still route to `onNewMention`.
  
  Adapter changes that follow from the new contract:
  
  - Linear: ordinary comments are left undetermined, so SDK text detection still applies to them.
  - Notion: `keyword` mode leaves comments without a keyword match undetermined instead of reporting `false`, so `@userName` in the text still counts.
  - X: posts rebuilt from raw or fetched by id are left undetermined instead of reporting `false`. Only `post.mention.create` events report `true`.
  - Discord: a real ping, role mention, `@everyone`, or allowlisted channel reports `true`; anything else is left undetermined instead of `false`, so a literal `@botname` typed in the text still counts as before.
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

- 7609d8f: Validate external request targets before sending credentials, message content, or attachment requests.
- Updated dependencies [f485255]
- Updated dependencies [b7c9316]
- Updated dependencies [4a0b5c0]
  - chat@4.40.0
  - @chat-adapter/shared@4.40.0

## 4.39.0

### Patch Changes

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

- b674923: Restrict the X CRC challenge to the opaque token shape X sends before signing it. The endpoint previously returned an HMAC over any `crc_token`, which let a caller have an arbitrary webhook body signed and replay that as `x-twitter-webhooks-signature` on a forged POST. A webhook body is JSON and can no longer pass the token check, so a CRC response can't double as a POST event signature.
- Updated dependencies [2a2b2c5]
- Updated dependencies [4ac0455]
- Updated dependencies [0ec6a73]
- Updated dependencies [85e3d22]
  - chat@4.37.0
  - @chat-adapter/shared@4.37.0

## 4.36.0

### Minor Changes

- caa6325: Add XChat support to `@chat-adapter/x`, shipped from the new `@chat-adapter/x/chat` subpath so it sits alongside the existing X adapter. The XChat crypto stack (`@xdevplatform/chat-xdk`, `@xdevplatform/xdk`, `juicebox-sdk`) is an optional peer dependency, so existing `@chat-adapter/x` users are unaffected. All cryptography is handled inside the adapter via `@xdevplatform/chat-xdk` (wasm) and all REST goes through the typed `@xdevplatform/xdk` client. Only a bot token and a Juicebox PIN are required: the bot's identity (user id and @handle) is resolved from `GET /2/users/me` at startup.

  - Encrypted send/receive in DMs and groups (webhook push + polling), signature verification on by default; undecryptable or unverified events are dropped
  - Webhook POSTs must carry a valid `x-twitter-webhooks-signature`, which X sends on every delivery. Set `consumerSecret` (or `X_CONSUMER_SECRET`) to receive webhooks, or `disableWebhookVerification` when an upstream layer already verifies them. Polling deployments are unaffected
  - Mention detection from structured mention entities, swipe-replies to the bot, and a plain-text `@handle` fallback; group replies sent as quoted replies
  - `openDM(userId)` starts (or reuses) an encrypted 1:1, running a full key exchange when needed so the bot can message first
  - Media both ways: inbound attachments with lazy download+decrypt, outbound encrypted uploads
  - Edit and delete of the bot's own messages; the first edit of a fresh message is age-gated by `editSafetyDelayMs` (default 5000ms) so receiving clients have stored the original
  - Reactions in and out, read receipts (`sendReadReceipts`, default on), typing keep-alive, configurable group welcome message
  - Cards degrade to text with tappable URL/mention entities plus a URL preview attachment
  - Requests carry a `chat-sdk-xchat/<version>` User-Agent product token so Chat SDK traffic is identifiable in X API request logs (a User-Agent set via `apiHeaders` takes precedence)
  - Registered in the `chat/adapters` catalog and the `create-chat-sdk` CLI scaffold, with a new optional `importPath` catalog field for adapters that ship on a subpath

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

### Minor Changes

- 4bca64f: add image upload support to X posts and DMs via the chunked media upload endpoints

### Patch Changes

- Updated dependencies [5c926f1]
- Updated dependencies [2531a42]
- Updated dependencies [1721fa0]
- Updated dependencies [4717a38]
- Updated dependencies [6714efc]
  - chat@4.34.0
  - @chat-adapter/shared@4.34.0

## 4.33.0

### Minor Changes

- ef2542c: add X (Twitter) adapter: reply to public mentions, send and receive direct messages, post and edit from the bot account, and like posts, using the X API v2 with OAuth 2.0 and managed token refresh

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
