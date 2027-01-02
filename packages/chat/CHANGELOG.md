# chat

## 4.50.0

### Minor Changes

- e93c0c1: Import the `StringifyOptions` type from `chat` to type the options you pass to `stringifyMarkdown`, including custom `handlers`.
  
  `ChartComponent`, `ChartProps`, and `TableProps` are now exported from `chat` too, so you can type wrappers around the `Chart` and `Table` card components.
- 9151865: Add optional stack, columns, and carousel layout hints to sections, including JSX and React conversion. Slack, Teams, and Google Chat render eligible groups natively; unsupported groups retain the existing vertical rendering. Preserve nested controls and callback data in native layouts and fallbacks.
  
  Render nested inline links once in XChat fallback text. Export a shared section-layout test fixture from the adapter test kit.
- 5ce4466: Use `bot.getWebhook(platform)` to look up a webhook handler from a route parameter. It returns `undefined` for unregistered keys. New Next.js, Nuxt, and TanStack Start projects use this lookup in their webhook routes.
  
  Use `await attachmentToFile(attachment)` to send an incoming attachment through `files`. It uses the available bytes or calls `fetchData()` without fetching the URL directly.
- 5572557: Use `listChatTools` from `chat/ai` or `chat/ai/tanstack` to preview tool names and approval defaults without creating a `Chat` instance.
  
  The `reader` and `moderator` presets now include `isThreadSubscribed`. It checks whether the bot follows a thread without changing the subscription. You can also import the standalone tool factory from `chat/ai`.
- 8415b8c: Send and receive files in Linear comments and agent sessions. Pass `files` to `thread.post()` to upload them, and read uploads from `message.attachments` with `fetchData()`, including after a message waits in a queue.
  
  Editing a comment's text keeps its files, unless the new text contains Linear upload links of its own. Pass `files` to replace them, or `files: []` to remove them.
  
  Adapters can return `attachments` from `postMessage()` and `editMessage()` so the sent message includes the files the platform stored.
- 9fe14f4: Handle reactions on Linear issue comments with `onReaction`, and remove the bot's own reactions with `removeReaction`. To receive reactions, enable **Emoji reactions** in your Linear webhook settings.
  
  `addReaction` now succeeds if the bot already added the reaction, and accepts SDK names, Unicode emoji, and Linear names in colons, such as `:tada:`.
  
  Adapters can pass `claim` to `chat.processReaction()` to check for duplicate deliveries right before handlers run.
- 6149eaa: Use `bot.onSubscribedMessage({ filter: mentionsBot }, handler)` to catch mentions in the latest message or any message in `context.skipped`. Call `message.toMarkdown()` to render the message's formatted content as Markdown.
  
  Import the `WebhookHandler` type from `chat` to type a webhook wrapper, or use `POSTABLE_OBJECT` as the `$$typeof` value of a custom `PostableObject`.
- ea3d488: Filter individual message handlers with a synchronous or asynchronous predicate. Use `decide` from `chat/ai` to ask a yes/no question or choose `decide.shouldRespond()`, `decide.shouldSubscribe()`, or `decide.shouldUnsubscribe()`. The presets use Gemini Decision 2 by default and leave replies and subscription changes to your handler.
  
  Decision filters share a bounded history read within a turn. Set `history: false` for the current message only, or supply a callback to choose the earlier messages. Gmail defaults to the current message only. GitHub, Notion, Slack, and Teams support bounded thread reads with `singleNativePage`, and Teams recognizes the bot's own messages and mentions in Graph history even when the app ID differs in case or carries a `28:` prefix.
- 5aeae9b: Use `include` and `exclude` with `createChatTools` or `createTanStackTools` to filter tools by name. `include` narrows the selected presets, and `exclude` removes tools even when they appear in `include`.
  
  Pass `includeAttachments: false` to `toAiMessages` or `toTanStackMessages` to keep text and links without downloading attachments.
- af8d1fe: Set `accessibilityLabel` on `Button` and `LinkButton` to give screen reader users more context on Slack without changing the visible button text.
- 7204fb2: Add a `footer` option to `createSlackAdapter` for static text, a custom formatter, or `aiUsage()`. The helper shows the model and reported cost from AI SDK and TanStack AI streams. You can also show input tokens, output tokens, and elapsed time.
- b47c9dd: Stream Slack Block Kit blocks between text with a `blocks` chunk in `thread.post()`. The Slack adapter continues the reply in a new message before Slack's limits of 50 blocks and 12,000 characters, skips blocks Slack rejects, and keeps blocks when it repairs an expired stream. Other adapters ignore the chunk.
- c30fdb1: Add Microsoft Teams link unfurling (`composeExtension/queryLink`) support via `createTeamsAdapter({ onLinkUnfurl })` and `link_unfurl` payload parsing in `@chat-adapter/teams/webhook`.
  
  Use `runInHandlerWithoutConversation` to dispatch adapter callbacks like `onLinkUnfurl` without inheriting a conversation. Thread and channel tools in these callbacks require an explicit scope.

### Patch Changes

- 2325eac: Fix a race in `queue`, `burst`, and `debounce` that could leave a message unprocessed until the next webhook. The SDK now checks for messages queued during lock release and continues draining pending messages when a handler throws.
- 532cc84: Fix `thread.isSubscribed()` returning `true` after `await thread.unsubscribe()` in a subscribed handler. On adapters that persist history in the SDK, `chat.channel(id)` now shares cached reads and posts with `thread.channel`, and `history.thread.list()` returns no cached messages for `limit: 0`.
- 7b28479: Google Chat's `parseMessage()` now returns the same thread ID as `onDirectMessage`. Pub/Sub events and message history also use that ID when the adapter can identify the DM, so you can look up the conversation's state by thread ID.
- ee7989b: Subscribe your GitHub webhook to **Issues** to receive newly opened issues as messages in the same thread as their comments. The opening message includes the original issue in `message.raw.issue`. Use the thread ID to fetch or react to the opening message.
- 156b779: Keep a code block intact when it directly follows a table in `StreamingMarkdownRenderer.getCommittableText()`. Previously, the renderer missed the opening fence of the code block, so a table inside it got a second pair of fences and the block closed early.
- b18d69d: Fix overlapping Web requests that sent both replies to the first request and left the second response empty. Web now uses `concurrent` when you configure `queue`, `debounce`, or `burst`. Other adapters keep their configured strategy.
- 8ca220d: Message edit debug logs now omit sender names, account IDs, thread IDs, and message IDs. The message passed to `onMessageUpdated` still includes the author.
- 76d2cc3: Apply the status and keep the existing task output when `plan.updateTask()` receives `{ status }` or `{ id, status }` without `output`. These updates used to leave the status unchanged and replace the output, which removed it from the Slack plan block.
- daa1c85: Preserve the original send time and report the latest edit time on messages returned by `edit()`. Ignore empty AI SDK and AG-UI text deltas when separating streamed paragraphs. Stop automatic pagination after an adapter returns the same cursor it received.
- ea38d0f: Retry failed adapters on the next webhook or `initialize()` call without restarting adapters that already initialized. You no longer need to call `shutdown()` or restart the process after a temporary adapter failure.
- 705931c: Keep button callbacks valid for seven days after a card's scheduled post time. Skip storing callbacks when the adapter doesn't support scheduling.
- 326e6a3: Ship the `chat-sdk` agent skill with `chat`, `@chat-adapter/shared`, and `@chat-adapter/tests` so pnpm can discover it in direct dependencies. The skill now includes guidance on building and testing platform adapters.
- 2309f7f: Distinguish Slack-hosted files from remote files when downloading attachments, including after restoring a saved message. For messages queued before the update, the adapter uses the original Slack file metadata when available.
- 35c1518: Preserve explicit `LinkButton` IDs in React cards. Slack date picker actions and parsed form fields now expose the selected date in `value`. The standalone Slack API client now reports the method and HTTP status in `SlackApiError` even when the error body isn't JSON.
- 6c2cdf9: Fix skipped threads when paging through Slack channel history. `channel.threads()` now follows advancing cursors even when a page has no threads.
  
  Retrying a Slack reaction now succeeds if the bot already added it or has no matching reaction to remove.
- cb22ddb: Keep overlapping Teams DM replies on their own streams and report `isDM` in `fetchThread()` without changing channel IDs. In a personal chat, `postEphemeral()` now returns `null` when `fallbackToDM` is `false`. When fallback is allowed, it sends to the requested user's DM instead of assuming the current chat belongs to that user. Chat binds button callbacks to the destination DM.
- 91613fe: Skip the queue depth check on busy threads unless the queue or burst strategy uses `drop-newest`. The Redis state adapter now returns the depth from the push and trims the queue only when it exceeds the limit.
- 44d1963: Abort `thread.signal` when the server aborts a Web message request. Pass the signal to your model to stop generation without interrupting other turns in the same conversation. Chat SDK no longer saves partial replies from aborted streams in the thread cache.
- Updated dependencies [413d49f]
- Updated dependencies [4b1d343]
- Updated dependencies [782c66c]
- Updated dependencies [bd5a036]
- Updated dependencies [ee7989b]
- Updated dependencies [fe22473]
- Updated dependencies [e16ccfc]
- Updated dependencies [8c1466e]
- Updated dependencies [a095422]
- Updated dependencies [8415b8c]
- Updated dependencies [abffe0b]
- Updated dependencies [9fe14f4]
- Updated dependencies [87b7bd0]
- Updated dependencies [c3d68d9]
- Updated dependencies [1433a73]
- Updated dependencies [c490961]
- Updated dependencies [c1408fc]
- Updated dependencies [f173779]
- Updated dependencies [8ca220d]
- Updated dependencies [3124d0c]
  - @chat-adapter/catalog@4.50.0

## 4.49.0

### Minor Changes

- 51f0cda: feat(cards): add a semantic text color
  
  `CardText` takes an optional `color`: `"default"`, `"accent"`, `"good"`, `"warning"`, or `"attention"`. These are Adaptive Cards color names, and all five are also `Table` `gridStyle` values. Teams renders it as the `TextBlock` color, next to the `weight` or `isSubtle` that `style` sets, on cards and in dialogs. The `@chat-adapter/teams/cards` and `@chat-adapter/teams/modals` subpaths emit the same element. Other adapters ignore it: Slack Block Kit has no text color, and the other adapters don't emit one. The option survives `CardText()`, the JSX runtime, and `fromReactElement`. `TextColor` and `TextOptions` are exported next to `TextStyle`, and `TextProps` now extends `TextOptions`. Every field is optional, so no existing call site changes.
- 8f6eb23: Add opt-in traces and metrics for webhooks, handlers, message processing, and outgoing posts. Install `@opentelemetry/api` and pass `telemetry: new OpenTelemetry()` from `chat/otel` to use your app's tracer and meter providers. Counters and histograms, including queue depth, work independently of trace sampling. You can also implement `ChatTelemetry` to use a different provider.
- ee67682: Adapters can register a running turn with `addCancellationScope` and stop related turns across conversations with `abortScope`. Handlers keep using `thread.signal`. A delayed stop leaves turns that started after the event running. State adapters gain an optional atomic `setMax` method for monotonic numeric updates.
- 36541bc: Enable `code: true` on the Slack adapter to create a dedicated code channel from a message or continue a session started in Slack. Use `slack.code.create()` and `slack.code.from()` in message handlers, or `slack.code.openFromAction()` in a button handler. Follow-ups share thread state and subscriptions, and the channel's Stop button cancels the active work through `thread.signal`.
  
  Adapters can use `runMessageTurn` to bind session context and cancellation scopes to the turn that runs a message handler, including queued turns. `createTurnThread` builds a thread for a session the turn continues in, and `thread.signal.reason` records whether `abortTurn` or `abortScope` stopped the turn.
- 852986d: Add `MultiSelect` and `Checkboxes` to Slack modals. Read selected option values as arrays in `event.multiValues` on submission or when `dispatchAction` is enabled. Single-value fields keep using `event.values`.

### Patch Changes

- Updated dependencies [dcc6517]
  - @chat-adapter/catalog@4.49.0

## 4.48.0

### Minor Changes

- 2ad1904: Add `visibleTo` support to `@chat-adapter/slack/blocks`, enforce Slack's 10-user `visible_to_user_ids` limit fail-closed in Slack converters, and wire `requestApproval()` `approvers` to `visibleTo` on Approve and Deny buttons.
  
  - `@chat-adapter/slack/blocks` (`SlackButtonElement`, `SlackLinkButtonElement`, `cardToSlackBlocks`) now accepts `visibleTo?: string[]` and emits Slack's `visible_to_user_ids`, matching `@chat-adapter/slack`'s main card converter.
  - Both `@chat-adapter/slack` card converters (`cardToBlockKit` and `cardToSlackBlocks`) deduplicate `visibleTo` user IDs and throw a `ValidationError` / `SlackBlockError` when more than 10 unique IDs are given, matching Slack's 10-item `visible_to_user_ids` cap fail-closed rather than silently showing restricted buttons to everyone.
  - `buildApprovalCard()` (via `BuildApprovalCardOptions` / `CustomBuildApprovalCardOptions`) and `requestApproval()` in `chat/workflow` set deduplicated `visibleTo` on Approve and Deny buttons for both standard and custom cards when 1 to 10 unique `approvers` are provided (preserving any explicit `visibleTo` on custom buttons, and omitting `visibleTo` above 10 so Slack still posts the card while `requestApproval()` enforces the full allowlist server-side). `requestApproval()` also snapshots `approvers` at request start so button visibility and click authorization cannot diverge.
- b169dcc: Allow `requestApproval()` in `chat/workflow` to take a custom `CardElement`, persist verified `value` and `values` on callback receipts, and extract Slack `block_actions` `state.values` into `ActionEvent.values`.
  
  - `requestApproval()`, `buildApprovalCard()`, and `buildResolvedCard()` now accept `CustomApprovalCardOptions` / `CustomRequestApprovalOptions` (`{ card: CardElement | ChatElement }`) while preserving the existing `ApprovalCardOptions` and `RequestApprovalOptions` interfaces unchanged.
  - If `card` already contains `Button` elements with `id: "approve"` or `id: "deny"`, `buildApprovalCard()` wires their `callbackUrl` to the workflow webhook in place without mutating the input card (rejecting `actionType: "modal"` and duplicate approve/deny IDs in the same `Actions` row); otherwise it adds the default Approve and Deny buttons (merging into a trailing input-only `Actions` row so Teams does not inject an extra Submit button). `buildResolvedCard()` preserves display blocks and `LinkButton` elements while stripping buttons, selects, radio selects, text inputs, and empty sections before appending the outcome line.
  - `CallbackReceipt` now stores the clicked button's original `value` and verified card input `values`, and `ApprovalResult` exposes `value?: string` and `values?: Record<string, string>` read exclusively from that server-side receipt.
  - `SlackAdapter.handleBlockActions()` now flattens populated `payload.state.values` (`static_select`, `radio_buttons`, `plain_text_input`, `datepicker`) into `ActionEvent.values`, omitting unset controls and ambiguous `action_id`s duplicated across blocks, and `parseSlackWebhookBody()` exposes `values` on `block_actions` payloads.

### Patch Changes

- 4259613: Stream posted and edited Chat SDK cards as `data-card` parts in `@chat-adapter/web` and add verified same-request interactive card actions.
  
  - `WebAdapter.postMessage()` and `WebAdapter.editMessage()` now emit `data-card` events (`WebCardData = CardElement`) keyed by message ID when passed a `CardElement` or `{ card, fallbackText }`. With `protocol: "ag-ui"`, cards arrive as `CUSTOM` events named `"card"` with `value: { id, card }`. Note: `{ card, fallbackText }` now streams as a `data-card` part instead of a plain text part (`fallbackText` still populates `SentMessage.text` and persisted thread history).
  - `WebAdapter.editMessage()` supports replacing cards during the active request for the matching thread; non-card edits continue to throw `NotImplementedError`, and writes to a different thread or after the request closes throw an error.
  - `WebDataParts` gains `card: WebCardData`, so `useChat<WebUIMessage>()` narrows `part.type === "data-card"` to `CardElement`.
  - Before emitting a card, the adapter filters `visibleTo` buttons for the resolved user ID, removes empty `Actions` rows left by that filter, strips `visibleTo` and raw `callbackUrl` fields, and stores the card's enabled button actions, select options, and input IDs in the state adapter for 7 days.
  - `WebAdapter.handleWebhook()` now accepts `application/json` `{ type: "action", conversationId, messageId, actionId, value?, values?, runId? }` requests authenticated by `getUser` and verified against the stored card controls (including `Select` and `RadioSelect` option values in `values`, rejecting unknown, forged, disabled, or hidden controls with HTTP 403 and non-JSON MIME types with HTTP 415). Verified actions dispatch to `chat.processAction()` inside an SSE stream so `onAction` handlers can edit the card in place and post follow-up replies, and tokenized `callbackUrl` buttons fire their server-side callback POST during the request.
  - `@chat-adapter/web/react`, `@chat-adapter/web/vue`, and `@chat-adapter/web/svelte` expose `sendAction` (serialized against `sendMessage` and `regenerate`), reactive `isActionPending`, and `sendWebAction` to post card actions and apply in-place `data-card` updates and streamed replies onto `messages`.
  - `Chat.handleActionEvent()` debug logs now record `userId` instead of `userName` to avoid logging display names on incoming actions.
  - Update `@chat-adapter/catalog` capabilities for `@chat-adapter/web` to reflect client-rendered `data-card` support and card-only in-request `editMessage`.
- Updated dependencies [4259613]
  - @chat-adapter/catalog@4.48.0

## 4.47.0

### Patch Changes

- 6f9a7b5: `renderList` no longer indents an empty first line of a later block in a list item. A block whose text starts with a line break used to leave a line holding only spaces.
- @chat-adapter/catalog@4.47.0

## 4.46.0

### Minor Changes

- 566e586: Add an optional `feedbackButtons` field to `PostableRaw`, `PostableMarkdown`, `PostableAst`, `PostableCard`, `StreamingPlanOptions`, and `StreamOptions`. When it's `true`, adapters that support native feedback buttons per message show them. The Teams adapter shows Teams' thumbs up and thumbs down buttons on new, edited, channel, targeted, and streamed messages, and on raw Adaptive Cards. An edit must set the flag again to keep the buttons. Clicks dispatch through `bot.onAction("message_feedback")` with the value `"positive"` or `"negative"`, the same as the Slack adapter's feedback buttons, and any comment the user typed is in `event.values.feedback`.
  
  With post+edit streaming, the buttons are added once the stream finishes, so a partial answer can't be rated. `channel.post()` now consumes a `StreamingPlan` and posts its text as one message with the plan's `aiGenerated` and `feedbackButtons` flags. Before, it posted an empty message and never read the stream.
  
  In the Teams adapter, handlers for actions, feedback clicks, reactions, dialogs, installs, and member joins no longer write into the native stream of a DM reply that is still in progress. They post a separate message. `parseTeamsWebhookBody` from `@chat-adapter/teams/webhook` returns the new `message_feedback` kind for feedback clicks.
- 4ff668d: Thread history now stores each message's `formatted` tree without the parser's `position` data, which cuts the stored size of a formatted message by about three to four times. Messages read back from thread history no longer have `position` on their nodes. Add `history.thread.storeFormatted`: set it to `false` to store a single text node holding the message's `text` in place of the tree. Entries stored before this change still load as they were stored.

### Patch Changes

- 34d5336: Close the source stream passed to `thread.post()` once the post settles. The stream wrappers given to an adapter's `stream()` and to the post and edit fallback had `next()` but no `return()`, so leaving the loop early (a `break`, a thrown error, or a failed post while streaming) never reached the cleanup in the abort handling, and the source generator stayed open with its model request still running. Both wrappers are now async generators, which pass `return()` through to the source. A source that was never read at all (the adapter's `stream()` throws or returns before reading, the placeholder post fails, or the thread is already aborted) is now closed too, so an AI SDK `ReadableStream` is cancelled instead of left running. A read still pending when the thread is aborted can delay that close, so pass the abort signal to the model call as well.
- Updated dependencies [66f2672]
- Updated dependencies [82b401c]
- Updated dependencies [a7e2745]
- Updated dependencies [e490e84]
- Updated dependencies [9faccfa]
- Updated dependencies [66f2672]
  - @chat-adapter/catalog@4.46.0

## 4.45.0

### Minor Changes

- d0ff1dc: feat: stream model reasoning with `reasoning` chunks
  
  `StreamChunk` has a new `reasoning` type, `{ type: "reasoning", text }`, for deltas of the model's reasoning. Like `task_update` and `plan_update`, `reasoning` chunks don't count toward the posted message's text.
  
  The Web adapter streams them to `useChat` as reasoning parts, or as AG-UI `REASONING_*` events with `protocol: "ag-ui"`. Consecutive `reasoning` chunks fill one part, and text, a new task, or the first plan chunk closes it. A `reasoning` chunk also closes the current text part, so `message.parts` keeps reasoning and text in the order the handler yielded them.
  
  `thread.post()` passes `reasoning` chunks only to adapters that set the new optional `supportsReasoningChunks` property on `Adapter` to `true`, which the Web adapter does. For every other adapter it removes them from the stream, so reasoning is never posted to a chat platform. The Slack adapter's `stream()` also skips them when called directly instead of forwarding them to Slack's streaming API, which has no reasoning chunk type. A rejected chunk would also turn off task and plan chunks for the rest of the stream.
  
  Reasoning events in an AI SDK `fullStream` or a TanStack AI stream are still skipped. Only `reasoning` chunks you yield are streamed.

### Patch Changes

- 7012331: Quote every line of a Markdown block quote in the Discord, Slack, and Google Chat converters. Each converter added the `> ` prefix only to the first line of each block inside a quote, so later lines, list items, and code block lines fell out of the quote, and quoted paragraphs ran together. Slack hit this only on `response_url` replies. Now every line gets the prefix, and a quoted blank line separates the blocks. On Discord, which only quotes a line that starts with `> `, blank quoted lines keep the trailing space.
  
  The rendering now lives in a new `renderBlockquote` method on `BaseFormatConverter`, which the Teams converter also uses. It skips a quote child that renders to nothing, such as a link definition, so a quote no longer starts or ends with a blank quoted line.
- Updated dependencies [09cb11e]
- Updated dependencies [50c1116]
- Updated dependencies [0801548]
- Updated dependencies [e5e5206]
- Updated dependencies [a6ec788]
- Updated dependencies [6e0bba3]
- Updated dependencies [0471806]
  - @chat-adapter/catalog@4.45.0

## 4.44.0

### Minor Changes

- 49e6833: Add `BaseFormatConverter.parseIncoming()`, which returns a message's `text` and `formatted` AST from a single markdown parse. Very long text can be slow to parse, so text longer than `maxIncomingParseLength` (default `DEFAULT_MAX_INCOMING_PARSE_LENGTH`, 16,384 characters) skips parsing: `text` holds the raw input and `formatted` holds it as a single text node. Subclasses can override `maxIncomingParseLength`.
  
  The Discord, Google Chat, GitHub, GitLab, and Teams adapters now use `parseIncoming()` for incoming messages, so they parse each message once instead of twice. Messages over the limit keep their content but lose markdown structure in `formatted`. In Teams, `text` for such a message also keeps the raw HTML tags, and in GitLab a mention inside a code block or quote in such a note counts as a mention.
  
  Upstream releases fix slow parsing of long lists in `mdast-util-from-markdown` 2.1.0 and of large tables in `micromark-extension-gfm-table` 2.1.2. Both are within the ranges Chat SDK's dependencies already accept, so update them in your lockfile to pick up the fixes. Keep `micromark` at 4.0.2, since 4.0.3 slows down parsing of block quotes, nested lists, and setext headings.

### Patch Changes

- b8b6f0f: `requestApproval()` from `chat/workflow` now verifies each click server-side instead of reading the decision and user from the webhook request. When a button with a `callbackUrl` is clicked, Chat SDK now stores a receipt in the state adapter with the verified action ID, user, thread, and message, and adds its identifier to the callback payload as `receipt`. `requestApproval()` takes the decision and user only from that receipt, accepts each receipt once, and ignores requests without a valid one. If the receipt can't be stored, Chat SDK skips the callback POST and restores the button's callback token so the user can click again. When someone outside `approvers` clicks, `requestApproval()` now also refreshes the card's buttons, because each button's callback works only once and that click previously left the button unusable for approvers.
  
  The `Chat` instance that handles the click and the one running the workflow must share a state adapter, and `requestApproval()` now throws when passed a `Thread` that wasn't created by Chat SDK. Errors logged when a callback URL POST fails now include only the URL's origin, under `callbackOrigin` instead of `callbackUrl`.
- d3dc15a: `parseIncoming()` now skips markdown parsing for more kinds of input that are slow to parse, not just long text. Some messages under the 16,384-character limit took seconds to parse, threw a stack overflow, or produced trees too deep to serialize. Examples include unmatched `*`, `_`, or `~` in one paragraph, runs of `]` or `<`, `www.` repeated within one word, and lines that open hundreds of nested quotes or lists. Before parsing, `parseIncoming()` now also checks for more than 2,048 `*`, `_`, and `~` characters (`maxIncomingEmphasisMarkers`), more than 128 `]` characters (`maxIncomingClosingBrackets`), more than 512 `<` characters (`maxIncomingAngleBrackets`), more than 8 `www.` links in one word (`maxIncomingWwwAutolinks`), and lines nested more than 32 deep (`maxIncomingContainerMarkers`). These checks run in linear time and ignore characters inside fenced code blocks. After parsing, it checks for trees deeper than 128 levels (`maxIncomingAstDepth`), and it also falls back when `toAst()` throws a `RangeError`. When any limit is hit, the text is kept verbatim in a single text node. Converters can override `incomingFallbackText()` to clean up that text, and `exceedsIncomingBudget()` to check text they rewrite before parsing.
  
  The Discord gateway, Instagram, Linear, Messenger, Notion, Slack, Teams history, Telegram, Twilio, Web, WhatsApp, and XChat adapters now build incoming and fetched messages with `parseIncoming()` instead of parsing them without limits, and so does GitHub `listThreads` for pull request titles. These adapters didn't limit inbound length before, so messages over 16,384 characters now also lose markdown structure in `formatted`, while keeping their content in `text`. Deeply nested quotes no longer make these adapters drop the message, return a server error, or fail a whole page of history.
  
  Slack checks the limits once across a message's text, blocks, attachments, and table cells, checks the markdown it converts mrkdwn into, and on fallback decodes entities and renders mentions, channels, and links as parsed messages do. Discord, Google Chat, and WhatsApp check the markdown they convert platform text into. Teams checks the limits on decoded text, renders mentions and entities as plain text on fallback, and no longer backtracks for seconds on malformed links in incoming HTML.
- 6c4457e: `BaseFormatConverter.renderList` keeps list items together in more cases. A list nested under an ordered item now starts at the item's content column. It used to get two spaces, which is too few under `1. `, so the nested items became siblings of their parent. Two blocks in one item, such as two paragraphs, now have a blank line between them instead of merging. A nested ordered list that doesn't start at 1, or a nested list after HTML, also keeps a blank line before it, because it can't follow the block above directly. Converters can also set the new `indentListContinuationLines` property to indent every line of a multi-line block in an item, such as a code block or a block quote. The Teams converter turns it on, so a code block in a list item no longer falls out of the item.
- Updated dependencies [6300fe4]
  - @chat-adapter/catalog@4.44.0

## 4.43.0

### Minor Changes

- 115cd39: Add `@chat-adapter/gitlab` for merge request and issue comment threads on GitLab.com, GitLab Self-Managed, and GitLab Dedicated. It verifies webhooks with a signing token or secret token, replies inside each comment's discussion, handles emoji reactions, uploads files, and resolves `message.subject` to the parent merge request or issue. Registers the adapter in `@chat-adapter/catalog` and the `create-chat-sdk` CLI scaffold, and adds GitLab emoji platform support.
- a32470e: Keep literal tildes, asterisks, underscores, and backslashes as written in outgoing WhatsApp messages. A backslash escape is kept only where the text would otherwise turn into WhatsApp formatting, such as `\_word\_` or a line starting with `\>`. Render bold, italic, and strikethrough from their AST nodes so formatting markers inside inline and fenced code stay unchanged, and send hard breaks as plain newlines. Add a `handlers` option to `stringifyMarkdown` for platform-specific serialization.
- 228b30d: Pass the current message ID to `Adapter.startTyping` as `TypingOptions.messageId`.

### Patch Changes

- Updated dependencies [115cd39]
- Updated dependencies [9ff2537]
- Updated dependencies [228b30d]
- Updated dependencies [2e7e0ef]
  - @chat-adapter/catalog@4.43.0

## 4.42.0

### Minor Changes

- daaa0ac: Add `@chat-adapter/catalog`, a zero-dependency catalog of every adapter on chat-sdk.dev. It lists official, vendor-official, and community adapters with their npm package, maintainer, README, and capability support, plus the factory export, peer dependencies, and environment variables for official and vendor-official adapters. New helpers include `listAdapters()`, `getCatalogEntry()`, and `getFeatureSupport()`.
  
  The `chat/adapters` subpath is now deprecated. It re-exports the original API from `@chat-adapter/catalog`, so existing imports keep working. Its `ADAPTERS` keeps alphabetical key order, and its `CatalogAdapter` type accepts objects without the new `features` and `readme` fields. In `@chat-adapter/catalog`, `ADAPTERS` follows chat-sdk.dev listing order and `CatalogAdapter` requires both fields. `create-chat-sdk` reads adapter metadata from `@chat-adapter/catalog`.
  
  `getAdapter()` and `listEnvVars()` now return `undefined` and `[]` for inherited object keys such as `"toString"`, instead of returning `Object.prototype` members.
- fd291b8: feat(teams): let a card carry a text input
  
  `TextInput`, which modals already use, is now also a `CardChild`, so a user can type a reply on the card instead of opening a dialog. Teams renders it as an Adaptive Card `Input.Text` with the same mapping the modal converter uses, and the `@chat-adapter/teams/cards` subpath emits the same element. Slack, Google Chat, Discord, GitHub, and Linear show its label as text. WhatsApp, Messenger, Twilio, and X omit it, so don't make an input the only content on a card that reaches them.
  
  `ActionEvent` gains `values?: Record<string, string>`, the card's own input values keyed by input ID. It has the same shape as `ModalSubmitEvent.values`. The Teams adapter fills it from the `Action.Submit` payload, and it is absent on platforms with no card inputs. A button's `callbackUrl` POST now carries `values` too, so a webhook-driven flow with no `onAction` handler still receives what was typed.
  
  An input is required unless `optional` is set, and Teams validates every input on the card before it lets a button through, so mark it `optional` unless the buttons beside it should be blocked until it is filled. That validation is client-side, so treat `values` as user input and validate it in the handler. A Teams button with `actionType: "modal"` now renders with `associatedInputs: "none"`, so it opens its dialog without waiting on the card's inputs and doesn't send them.
  
  Teams merges card inputs into the button's own submit data, so a card `TextInput` with the ID `actionId`, `value`, or `msteams` throws a `ValidationError` when the card is rendered, and the `@chat-adapter/teams/cards` subpath throws an `Error`. Modal inputs can still use `actionId` and `value`.
  
  `CardChild` gained a member, so an adapter outside this repo that exhausts the union with a `never` check needs a `text_input` case. Every in-repo converter reaches it through a `default:` branch instead, so none needed changing.
- 19c7aa2: Add a handler-only `onNewMessage(handler)` overload for messages that reach pattern routing, including attachment-only messages without text. Invalid `onNewMessage` arguments now throw a `ChatError` at registration.
- 08081fa: Reject AI tool calls that have no conversation scope when they run inside a handler with no conversation, such as an action in App Home or inside a modal, an options-load handler, or a modal opened outside a thread or channel. Pass an explicit `scope`, or `scope: false` for intentionally workspace-wide access. Calls outside any handler, such as in a cron job or script, still run workspace-wide and log a warning. An empty `scope` id now throws when the tools are created.
  
  The standalone tool factories exported from `chat/ai`, such as `fetchMessages` and `postMessage`, now accept `scope` and `strictScope` and follow the same rules as `createChatTools`. Inside a handler they inherit the conversation being handled, so a call that targets another channel is now rejected. Outside a handler they log the same unscoped warning once per tool. Passing a guard function still works but is deprecated in favor of `scope`.
- 7b7d73c: Add a `visibleTo` option to `Button` and `LinkButton` that lists the user IDs allowed to see the button. The Slack adapter renders it as `visible_to_user_ids`. Other adapters ignore it and show the button to everyone. It only hides the button, so action handlers still need to check who clicked.
- f8527b2: Add an optional `aiGenerated` field to `PostableRaw`, `PostableMarkdown`, `PostableAst`, `PostableCard`, `StreamingPlanOptions`, and `StreamOptions`. When it's `true`, adapters with a native AI label show it. The Teams adapter shows Teams' "AI generated" label on new, edited, channel, targeted, and streamed messages. An edit must set the flag again to keep the label. The built-in AI tools now set `aiGenerated: true` on the `markdown` and `raw` messages they post or edit.
- 9a83b22: Isolate Slack message concurrency and turn cancellation by installation to prevent cross-workspace bot token reuse. Adapters can now namespace dedupe, lock, queue, and turn keys with the optional `Adapter.getConcurrencyScope()` hook. In multi-workspace mode, messages queued under the old keys aren't migrated, and old and new workers don't exclude each other, so upgrade `chat` and `@chat-adapter/slack` together and restart all workers.
- f635dbe: Add a Twitch adapter. It reads channel chat through EventSub webhooks, replies with the Helix Chat API as a bot account, deletes messages as a moderator, and sends and receives whispers. The `chat/adapters` catalog and `create-chat-sdk` now include Twitch.

### Patch Changes

- 2f1cfa2: Allow `SlackAdapter` and `TelegramAdapter` to be assigned to `Adapter` when `exactOptionalPropertyTypes` is enabled.
- 19c7aa2: Fix `onNewMessage` patterns with the global or sticky flag so they match on every message instead of skipping alternate ones.
- 80e7bae: Stop describing the ioredis state adapter as supporting Redis Cluster. Its `client` option accepts an ioredis `Redis` instance, which a `Cluster` doesn't satisfy; Sentinel is still supported.
- 08081fa: Keep modal context until the modal closes, so `relatedThread` and `relatedChannel` are still available when a user resubmits after a submit handler returns validation errors, or after an `update` or `push` response.
- 8178fdb: Fix Workflow DevKit workflows failing to start with `ReferenceError: AbortController is not defined`. The default thread signal is now created on first use, and threads revived inside the workflow VM get an inert signal that never aborts.
- Updated dependencies [daaa0ac]
  - @chat-adapter/catalog@4.42.0

## 4.41.1

### Patch Changes

- 6f17495: preserve streaming settings and runtime ownership when restoring threads and channels

## 4.41.0

### Minor Changes

- ad90432: Add opt-in selection change events for Select and RadioSelect inputs in Slack modals
- dc2a777: Add TanStack AI support. `thread.post()`, `thread.reply()`, and `channel.post()` accept the stream returned by TanStack's `chat()`, and the new `chat/ai/tanstack` subpath provides `toTanStackMessages` for thread history and `createTanStackTools` for the Chat SDK toolset. Neither adds a runtime dependency on `@tanstack/ai`; the tools require zod 4.2 or newer.
- 139d337: Support Vercel Connect in the Teams adapter with lazy app identity resolution and custom webhook verification. Ensure custom Bot Framework and Graph token factories take precedence over client-secret environment variables.
  
  Add Teams to `create-chat-sdk --connect` and interactive Connect scaffolding, including the helper, connector environment variable, and setup documentation.
- 2e2426d: Add `onInstalled` and `onUninstalled` handlers for installation lifecycle events. The Teams adapter emits them for `installationUpdate` activities, including the `add-upgrade` and `remove-upgrade` actions, with a persistable `channelId` for later proactive messages.
  
  The Teams adapter now sends, edits, deletes, reacts, and types against the service URL encoded in the thread ID instead of the app-wide default, so conversations hosted on regional or sovereign Bot Framework endpoints are reached correctly. An explicit `apiUrl` still pins every call to that endpoint.
- 8421953: feat(teams): render tables as the Adaptive Card 1.5 Table element
  
  The Teams adapter now renders `Table` as the native Adaptive Cards `Table` element instead of a `Container` of `ColumnSet`s. Teams draws grid lines between cells, sizes columns by relative weight and marks the header row for accessibility. The `@chat-adapter/teams/cards` subpath emits the same element.
  
  `Table` gains optional rendering options that only Teams reads: `widths` (positive integer column weights), `verticalAlign` (vertical alignment of cell content), `gridLines` (default `true`) and `gridStyle`. Other adapters ignore them. Pass `gridLines: false` to keep a borderless table.
  
  The chat JSX runtime now forwards `align` on `<Table>`, matching `fromReactElement`.
- 056d883: Allow `history.user.maxPerUser` and legacy `transcripts.maxPerUser` to be `false` to disable count-based history eviction. The default remains 200 entries per user.
- fcdc1c9: Honor an adapter's definitive `isMention: false` instead of re-detecting mentions from the message text.
  
  An adapter that reads structured platform content reports `true` or `false`, and the SDK falls back to matching `@username` in the text only when the adapter reports nothing. A definitive `false` now wins, so an adapter can suppress a mention that exists only in text its platform renders literally, such as a code sample. Adapters that previously returned `false` to mean "not detected" should return `undefined` instead. Direct messages are unchanged: with no `onDirectMessage` handler registered they still route to `onNewMention`.
  
  Adapter changes that follow from the new contract:
  
  - Linear: ordinary comments are left undetermined, so SDK text detection still applies to them.
  - Notion: `keyword` mode leaves comments without a keyword match undetermined instead of reporting `false`, so `@userName` in the text still counts.
  - X: posts rebuilt from raw or fetched by id are left undetermined instead of reporting `false`. Only `post.mention.create` events report `true`.
  - Discord: a real ping, role mention, `@everyone`, or allowlisted channel reports `true`; anything else is left undetermined instead of `false`, so a literal `@botname` typed in the text still counts as before.

### Patch Changes

- f233ffe: Retry initialization after a failed state connection. Once the state adapter (for example Redis) recovers, the next `initialize()` call or webhook tries again instead of rejecting with the original connection error. Concurrent callers still share one attempt. Adapter initialization failures remain cached until `shutdown()` so retries cannot restart adapters that are already running or still starting.
- 91683e5: Wait for Telegram polling handlers to settle before advancing update offsets.
- c21ccbc: Add an opt-in webhook option to propagate message, action, and slash command handler errors through `waitUntil` while preserving default behavior.

## 4.40.0

### Minor Changes

- 4a0b5c0: Add `tooltip` to `Button` and `LinkButton`, and a `width` hint to `Card`. The Teams adapter and the `@chat-adapter/teams/cards` subpath render them as the Adaptive Card action `tooltip` and the `msteams` full-width card property; other adapters ignore them. Emitted Adaptive Cards now declare schema version 1.5, which is the version that introduced action tooltips. Buttons with a `callbackUrl` keep their `tooltip` and other fields when the URL is swapped for a callback token.

### Patch Changes

- f485255: Harden webhook tenant isolation, require explicit Google Chat bot identity for reliable mention handling, use native Google Chat pagination, isolate Slack caches, and bound recording storage.
- b7c9316: Tighten AI tool and queued-message scoping, isolate direct-message conversations, preserve ephemeral follow-ups, consume callback tokens once, and mark external link metadata as untrusted.

## 4.39.0

### Minor Changes

- 2ce2be0: Add Slack Agent Sessions lifecycle support, native stop cancellation through `thread.signal`, automatic session titles, and session stop/title-change events while preserving the legacy `assistant_view` compatibility path.
- 169788b: Introduce the unified History API (`bot.history`) with user, thread, and channel scopes.

  `bot.history.user` replaces `bot.transcripts` for cross-platform per-user message persistence. The API surface is identical — migrate by changing the `transcripts` config key to `history.user` and updating call sites from `bot.transcripts.*` to `bot.history.user.*`. `bot.transcripts` remains available as a deprecated alias.

  `bot.history.thread` and `bot.history.channel` expose promise-based helpers for per-thread and per-channel message access, aligned with the existing `thread.messages` and `channel.threads()` iterators. Reads delegate to the adapter; adapters that persist history in the SDK-side store (`persistThreadHistory: true`) are served from that cache. An unregistered adapter prefix or an unsupported capability throws instead of returning an empty result.

  The new `toPromptEntries` helper converts `history.user.list()` entries into `{ role, content }` messages ready for LLM prompts.

  The `TranscriptEntry` type is deprecated in favour of `HistoryEntry`. Both are exported from `chat`.

- 5b538f6: Keep thread locks alive while message handlers run so queue, burst, and debounce strategies remain serialized beyond the lock TTL. Renewal is capped by the new `concurrency.maxLockLifetimeMs` option (default 10 minutes) so a hung handler cannot block a thread forever. When the heartbeat detects that lock ownership was lost, the queue drain and debounce loops stop instead of competing with the new lock holder, and the debounce loop now keeps draining messages that arrive while a handler is running instead of stranding them until the next webhook.

### Patch Changes

- 16ea171: preserve adapter-returned thread ids when editing channel messages
- eddcd7e: Return Telegram file downloads as portable ArrayBuffer data while preserving Buffer support in the shared attachment contract.
- 929878b: Allow JSX link buttons to include an explicit action ID.
- 500b7e6: enforce the conversation scope on write tools and stop trusting client-supplied message history in the web adapter

  `createChatTools` now runs the same scope guard on write tools that read tools already used, so a thread or channel id the model supplies that resolves outside the scoped conversation is rejected before the write executes. `sendDirectMessage` targets a user id rather than a conversation and stays gated by approval alone.

  The web adapter no longer treats the request body's `messages` array as a source of conversation state. Only the latest user message is consumed, and tool parts are stripped from it so a browser cannot inject forged tool-call or approval state. Text, file, and custom data parts pass through unchanged; a message left with no parts after stripping is rejected with HTTP 400. Prior turns come from the state adapter when `persistMessageHistory` is enabled.

## 4.38.1

### Patch Changes

- 6cb933e: isolate queued and debounced messages by thread when using channel-scoped locks
- 764e475: `toPlainText` keeps empty table cells so tab-separated columns stay aligned, and drops table rows with no content (such as placeholder header rows)

## 4.38.0

### Minor Changes

- 0f24cc3: Preserve normalized replied-to message context and populate it from Telegram replies.
- bdeb2bf: Add a workflow-safe `chat/serialization` entrypoint and isolate automatic Chat class serializers from Node-only runtime dependencies.
- a0cba02: Add Vercel Connect credential resolvers and custom webhook verification to the Discord adapter, with `create-chat-sdk --connect` scaffolding for Discord bots.
- 83ede7e: add native message replies with WhatsApp contextual reply support
- 18d4a23: Add a shared thread API for marking messages as read across WhatsApp, Messenger, and XChat.

  Note for anyone calling `XchatAdapter.markAsRead()` directly: it now rejects when a receipt fails instead of logging a warning and resolving. Automatic read receipts are unaffected, since the adapter still catches and logs those internally. If you call the method yourself without awaiting it, add a `.catch()` so a failed receipt does not surface as an unhandled rejection.

## 4.37.0

### Minor Changes

- 2a2b2c5: Add a native Instagram Direct Messages adapter with signed webhooks, media, quick replies, story context, reactions, and typed Meta API errors.
- 4ac0455: Add message update and delete lifecycle callbacks, with Slack message_changed and message_deleted dispatch support.
- 0ec6a73: Add `@chat-adapter/notion` for Notion page and block comment discussions: webhook HMAC verification, Post+Edit streaming, conversation history, `message.subject` page metadata, plain-text `@userName`/`@botUserId` mention detection, and File Uploads (up to 3 native attachments). Registers the adapter in the `chat/adapters` catalog and `create-chat-sdk` CLI scaffold, and adds Notion emoji platform support.
- 85e3d22: Close residual gaps in agent read-tool scoping. `createChatTools`'s read guard now wraps modal, assistant-thread, assistant-context, app-home, app-context, and member-joined dispatch so tools built in those handlers inherit the active conversation, and it logs a warning (instead of failing open silently) when a read runs with no resolvable scope. Scoping stays channel-level by default, so a thread scope still permits sibling threads in its channel. Pass the new `strictScope: true` to confine a thread scope to that thread alone, rejecting both sibling threads and the parent channel, which matters on platforms where a channel is the widest read available (a GitHub channel is an entire repo).

  Note that reads inside those newly wrapped handlers were previously unscoped. An agent built in an `onModalSubmit`, `onAppHomeOpened`, or `onMemberJoinedChannel` handler that reads another channel will now be rejected. Pass an explicit `scope`, or `scope: false` for intentionally workspace-wide reads.

## 4.36.0

### Minor Changes

- c5d86b1: confine built-in agent read tools to the conversation being handled, with an optional scope override
- 0153a39: Add `DateInput` and `NumberInput` modal children. The Slack adapter renders them as a `datepicker` and a `number_input`, the Teams adapter as `Input.Date` and `Input.Number`, and both submitted values arrive in `event.values` as strings.

  Teams submit values that arrive as JSON numbers are now stringified into `event.values` instead of being dropped. This fixes `Input.Number`, but applies to any numeric value a Teams dialog submits — a key that was previously absent from `event.values` will now be present as a string.

### Patch Changes

- 257a32d: Route Teams personal and group conversations using their explicit conversation type so group chats use buffered fallback even when their IDs resemble direct messages.
- b547f45: Stop treating email addresses as bot mentions. A message containing `jane@acme.com` no longer triggers a bot named `acme`, because the `@` in `detectMention` must not follow a word character. Real mentions are unaffected, including at the start of a message, after punctuation, and suffixed names such as GitHub's `mybot[bot]`.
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

## 4.35.0

### Minor Changes

- 4cb7e5d: Add a `chat/workflow` subpath with `requestApproval()`: durable human-in-the-loop approvals built on Workflow SDK. It posts an approval card with Approve/Deny buttons, suspends the workflow until a user decides (or an optional timeout elapses), validates approvers, finalizes the card with the outcome, and returns `{ approved, timedOut, user }`. Also exports the `buildApprovalCard` and `buildResolvedCard` builders. Requires the new optional `workflow` peer dependency.
- 46681f5: Expose Microsoft Graph email addresses on normalized incoming Teams message authors. Resolved user profiles are cached in the state adapter (1 hour, failed lookups 5 minutes) so the lookup doesn't add a Graph call per message.

### Patch Changes

- 80def3a: Add optional `isSystem` field to the normalized message `Author` type to distinguish platform-generated messages from humans and bots. The Slack adapter now sets `isSystem: true` for messages authored by Slack's reserved `USLACK` user (e.g. "@user archived the channel" notifications in DMs), so consumers no longer need to hard-code Slack-specific user IDs.
- 93a58af: Show explicitly configured progress as a native Teams DM status while preserving native streaming.
- 25f3099: `toAiMessages` no longer drops messages that have no text. A message with an empty text body is now kept when it has links or attachments the converter can include: images and text files (`text/*`, JSON, XML, YAML, etc.) with a working `fetchData()`. Messages whose only attachments are unsupported (video, audio, other file types, or attachments without `fetchData()`) are still skipped, and `onUnsupportedAttachment` now fires for video/audio attachments on these previously filtered messages.

  Note: multipart `content` no longer always starts with a text part. When a kept message had no text, its `content` array contains only attachment parts.

## 4.34.0

### Minor Changes

- 1721fa0: Add support for Slack's Agent messaging experience (`agent_view`).

  - New core event `onAppContextChanged` with a normalized `AppContextEntity[]` describing the user's active view (channel / canvas / list / message / unknown).
  - `AppHomeOpenedEvent` now carries the folded active-view context as `entities` and the opened `tab` (Slack: `"home"` / `"messages"`), so handlers can tell a Home-tab open from the DM-open signal under `agent_view`.
  - Slack adapter: new `agentView` config flag (under `agent_view`, `app_home_opened` is the DM-open signal regardless of tab and folded context is surfaced), routing for the `app_context_changed` event, and a `getAppContext(message)` helper to read the folded context on DM messages.
  - `setSuggestedPrompts` now accepts an optional thread reference (agent_view lets prompts sit at the top of the agent conversation).
  - Under `agentView`, DM (Messages-tab) messages are threaded per new Slack's model — each user message is a thread root (`thread_ts ?? ts`). Conversation-scoped threads returned by `openDM()` keep working: when that thread is subscribed, incoming top-level DM messages route to it.
  - `createSlackAdapter` env auth fallback (`SLACK_BOT_TOKEN` / `SLACK_CLIENT_ID` / `SLACK_CLIENT_SECRET`) is now disabled only when an auth or verification field (`botToken`, `clientId`, `clientSecret`, `installationProvider`, `signingSecret`, `webhookVerifier`) is passed explicitly, instead of by any config object — so `createSlackAdapter({ agentView: true })` still picks up env credentials, while explicit-secret configs stay immune to ambient env vars.
  - Bumped `@slack/web-api` to `^7.18.0` (adds the optional `thread_ts` typing for `setSuggestedPrompts`).

- 4717a38: Add chart support and richer table rendering, with native Slack data table and data visualization blocks.

  - New core `ChartElement` and `Chart()` builder (JSX supported) with pie, bar, area, and line charts, mirroring Slack's data visualization model: pie charts take `segments`, series charts take named `series` plotted against shared `categories` with optional `xLabel`/`yLabel`.
  - `TableElement` / `Table()` gain optional `caption` (accessible table description) and `pageSize` (rows per page) fields.
  - Charts degrade gracefully on platforms without native chart support: the underlying data renders as a text table via the shared card fallback (new `chartElementToFallbackText` helper).
  - Slack adapter: card tables now render as [data table blocks](https://docs.slack.dev/reference/block-kit/blocks/data-table-block) by default — paginated and sortable — instead of plain table blocks. Header-only tables keep the plain table block; tables exceeding Slack limits (100 data rows, 20 columns, 10,000 characters) fall back to ASCII as before.
  - Slack adapter: card charts render as [data visualization blocks](https://docs.slack.dev/reference/block-kit/blocks/data-visualization-block). Charts violating Slack constraints (50-character title, 12 segments/series, 20 categories, 20-character labels, one data point per category, max 2 charts per message) fall back to a text rendering instead of being rejected by the API.
  - The `@chat-adapter/slack/blocks` subpath gets the same treatment: `SlackChartElement` types, `chart` card children, data table rendering, and matching limits.
  - `postMessage` now surfaces Slack's per-block validation details when the API rejects blocks (`invalid_blocks`), instead of the bare "An API error occurred" message.

- 6714efc: Support AI SDK v7 as a peer dependency.

  - `chat` now accepts `ai@^6.0.182 || ^7.0.0` (`chat/ai` tools work with both majors).
  - `@chat-adapter/web` now accepts `ai@^6 || ^7`, `@ai-sdk/react@^3 || ^4`, `@ai-sdk/svelte@^4 || ^5`, and `@ai-sdk/vue@^3 || ^4`.
  - The `chat/ai` tool factories now declare explicit `Tool<Input, Output>` return types instead of relying on inference, so the published declarations no longer depend on `ai` internals that changed in v7. The public type surface is unchanged.

### Patch Changes

- 5c926f1: Preserve markdown structural whitespace when extracting normalized message text.
- 2531a42: Fix `detectMention` (and the Telegram adapter's `isBotMentioned`) falsely matching `@bot` when `@bot-dev` is mentioned. `\b` (word boundary) matches between a word character and a hyphen, so `/@bot\b/` incorrectly matches `@bot-dev`. Replaced with `(?![\w-])` to exclude hyphens.

## 4.33.0

### Minor Changes

- ef2542c: add X (Twitter) adapter: reply to public mentions, send and receive direct messages, post and edit from the bot account, and like posts, using the X API v2 with OAuth 2.0 and managed token refresh

### Patch Changes

- 3abdc69: docs(adapters): add Cloudflare Agents as a vendor-official state adapter (`agents/chat-sdk`) to the catalog and docs listing. It is hidden from the create-chat-sdk CLI (Worker/Durable Objects runtime), and the interactive state picker now filters out CLI-incompatible state adapters.
- 0b63791: Raise the default message dedupe TTL from 5 to 10 minutes so it outlives the longest platform redelivery window. Slack's Events API retries up to ~5 minutes after the original delivery — exactly at the old TTL boundary, where a retried event could miss the expired dedupe entry from its first processing and be handled twice. Configurable behavior is unchanged (`dedupeTtlMs` still overrides).
- 0c761f1: docs(adapters): add Dial as a vendor-official adapter (`@getdial/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec
- 24a04d5: docs(adapters): add Photon as a vendor-official adapter (`@photon-ai/chat-adapter-imessage`) to the catalog, docs listing, and CLI scaffold spec
- 076fe5d: preserve skipped mention routing for debounce and message patterns

## 4.32.0

### Minor Changes

- 2e47351: Add `autoCompletePrevious` option to `Plan.addTask()`. Defaults to `true` so sequential workflows keep auto-completing existing in-progress tasks; pass `false` to keep multiple tasks in progress for parallel execution.

### Patch Changes

- eccc6b9: detect bot mentions in skipped queue and burst messages
- 438f551: Fix lightweight thread handles so streaming posts without an incoming message context no longer crash.
- d034b8b: docs(adapters): add Linq as a vendor-official adapter (`@linqapp/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec
- 06af3e1: docs(adapters): add Novu as a vendor-official adapter (`@novu/chat-sdk-adapter`) to the catalog, docs listing, and CLI scaffold spec
- efa9610: Sync bundled KB resources from Edge Config: add four new guides (Vercel Connect, the Slack Vercel Connect bot, AI Gateway + AI SDK, and the daily digest bot), refresh existing guide bodies, and regenerate `resources/templates.json`. The `sync-resources` script now fetches and validates all guides before writing (so a failed fetch leaves the tree untouched), validates the source config shape, rejects duplicate slugs, retries transient fetches, and mirrors `SKILL.md` to all four committed copies.

## 4.31.0

### Minor Changes

- 778ae69: Add a zero-dependency `chat/adapters` catalog subpath for official and vendor-official adapter metadata, environment specs, and setup helpers.
- 171657a: Adding support for stable IDs to link button action handlers

## 4.30.0

### Minor Changes

- 5461ea9: Add native Telegram private chat draft streaming with fallback streaming elsewhere.

## 4.29.0

### Minor Changes

- ac8a207: Add `chat/ai` subpath as the home for AI utilities, including `createChatTools` for the Vercel AI SDK and `toAiMessages` for converting chat history into AI SDK prompts.

  `createChatTools` exposes Chat SDK operations as ready-to-use AI SDK tools so an agent can read messages, post replies, send DMs, react, edit, delete, and manage thread subscriptions across every adapter the supplied `Chat` instance has registered. Write operations require user approval by default and can be toggled globally or per-tool via `requireApproval`. Three presets (`reader`, `messenger`, `moderator`) scope the toolset, and tools can also be cherry-picked from the same subpath.

  `toAiMessages` (and the `AiMessage` / `AiMessagePart` / `ToAiMessagesOptions` types) now ship from `chat/ai` alongside the tools — keeping the optional `ai` and `zod` peer dependencies out of bundles that don't use them. The previous `chat` re-exports continue to work, but are marked `@deprecated` so editors surface a hint pointing at `chat/ai`; existing code keeps compiling, and migrating is a single import-path change.

- b75eedb: add burst concurrency strategy

### Patch Changes

- e60bc8c: chore: set supported Node versions in engines

## 4.28.1

### Patch Changes

- 0cc3d06: fix StreamEvent type from step-finish to finish-step

## 4.28.0

### Minor Changes

- eb5f94a: add message.subject for resolving parent issues and PRs from webhook messages, expose typed platform client via adapter.client
- c1cd9b5: Add `callbackUrl` to `Button` and `Modal`. When a button is clicked or a modal is submitted, the SDK POSTs the action payload to `callbackUrl` in addition to firing any registered `onAction` / `onModalSubmit` handler. This pairs naturally with webhook-based workflow engines for awaitable button/modal flows.

  Supported platforms: Slack, Teams, Google Chat, WhatsApp, Telegram, and Discord.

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

- 46d183b: Add Transcripts API for cross-platform per-user message persistence.

  `bot.transcripts` (when configured via `ChatConfig.transcripts` + `ChatConfig.identity`) provides `append` / `list` / `count` / `delete` keyed by a stable cross-platform user key. Backed by the existing `StateAdapter.appendToList` primitive, so every built-in state adapter (`memory`, `redis`, `ioredis`, `pg`) supports it with no changes.

  - `IdentityResolver` runs once per inbound message during dispatch; the result is cached on the `Message` instance as `message.userKey`.
  - Distinct from the existing per-thread `threadHistory` config (which backfills thread context for adapters that lack server-side history).
  - `delete` wipes every stored entry under a user key. Single-entry and time-range deletes are not part of this API — the underlying `appendToList` primitive can't support them safely under concurrent writes.

- 3490a8c: Add **`@chat-adapter/web`** — a new platform adapter that lets a chat-sdk bot serve a browser chat UI alongside Slack/Teams/Discord, without writing any client-side glue.

  The adapter speaks the [AI SDK UI message stream protocol](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol), so [`@ai-sdk/react`](https://www.npmjs.com/package/@ai-sdk/react)'s `useChat` and the [`ai-elements`](https://elements.ai-sdk.dev/) component library work out of the box. The same `bot.onDirectMessage(...)` handler fires for both web and other platforms — including stream-based replies via `thread.post(stream)`.

  Two subpath exports:

  - `@chat-adapter/web` — server-side `createWebAdapter({ userName, getUser })` that produces an `Adapter` for the `Chat` constructor.
  - `@chat-adapter/web/react` — thin client wrapper exposing `useChat()` preconfigured with `DefaultChatTransport`. Re-exports `UIMessage` and `UseChatHelpers` types.

  ```ts
  // server
  const bot = new Chat({
    userName: "mybot",
    adapters: {
      web: createWebAdapter({
        userName: "mybot",
        getUser: (req) => ({ id: getUserIdFromCookie(req) }),
      }),
    },
    state: createMemoryState(),
  });
  export const POST = bot.webhooks.web;
  ```

  ```tsx
  // client
  import { useChat } from "@chat-adapter/web/react";
  const { messages, sendMessage, status } = useChat();
  ```

  v1 covers text + markdown, native streaming, DM-style routing (`isDM: true`), persisted message history (`persistMessageHistory: true` by default — required for `channel.messages` since web has no platform history API), and abort propagation via `request.signal`. Out of scope for v1: cards/JSX rendering, reactions, modals, file uploads, edit/delete, and multi-tab proactive push.

### Patch Changes

- 9824d33: Security fixes for HIGH-severity findings:

  - **adapter-slack**: Replace timing-unsafe `!==` with `crypto.timingSafeEqual` when validating the `x-slack-socket-token` header on forwarded socket-mode events.
  - **adapter-github**: In multi-tenant App mode, eagerly auto-detect the bot user ID on the first installation client / first webhook so `isMe` checks work and self-reply loops are prevented. Falls back to `apps.getAuthenticated` + `users.getByUsername` when `users.getAuthenticated` is unavailable for installation tokens.
  - **adapter-linear**: Add optional `encryptionKey` config (or `LINEAR_ENCRYPTION_KEY` env var) that AES-256-GCM-encrypts `accessToken` and `refreshToken` at rest in the state store. Tolerates plaintext records for zero-downtime rollout.
  - **adapter-gchat**: Fail-closed by default — the constructor now throws `ValidationError` if neither `googleChatProjectNumber` nor `pubsubAudience` is configured. To accept unverified webhooks (development only), set the new `disableSignatureVerification: true` flag (or `GOOGLE_CHAT_DISABLE_SIGNATURE_VERIFICATION=true`). Mirrors the Slack adapter's signing-secret requirement.
  - **adapter-shared**: New `decodeKey` / `encryptToken` / `decryptToken` / `isEncryptedTokenData` utilities (AES-256-GCM, hex or base64 32-byte keys), shared by Slack and Linear.

## 4.27.0

### Minor Changes

- 1e7c551: restore attachment fetchData after queue/debounce serialization
- b0ab804: Bundle guide markdown and a templates manifest with the package so AI agents can discover Chat SDK resources without fetching at runtime. Guides are written to `resources/guides/*.md` and templates to `resources/templates.json` by the root-level `pnpm sync-resources` script.
- b9a1961: Switch Telegram adapter's outbound `parse_mode` from legacy `Markdown` to `MarkdownV2`, and replace the standard-markdown passthrough renderer with a proper AST → MarkdownV2 renderer. Standard markdown (`**bold**`) and legacy `Markdown` (`*bold*`) use different syntaxes and have no shared escape rules, so any message containing `.`, `!`, `(`, `)`, `-`, `_` in regular text — which is virtually every LLM-generated message — was being rejected with `can't parse entities`. The new renderer walks the mdast tree and emits MarkdownV2 with context-aware escaping (normal text vs. code blocks vs. link URLs), uniformly applies MarkdownV2 `parse_mode` to every format-converter output (including AST messages, which previously shipped without `parse_mode` and rendered asterisks literally), and escapes card fallback text.

  Also fix silent message truncation that the MarkdownV2 migration widened from a rare bug into a reliable 400. The previous truncator sliced messages at 4096/1024 chars and appended literal `...`, but in MarkdownV2 `.` is a reserved character that must be escaped, the slice can leave an orphan trailing `\`, and it can cut through a paired entity (`*bold*`, `` `code` ``) leaving it unclosed — all of which cause `can't parse entities`. The two truncate methods are unified into `truncateForTelegram(text, limit, parseMode)`, which appends an escaped `\.\.\.` for MarkdownV2 and walks back past unbalanced entity delimiters or orphan backslashes before appending. Plain-text messages keep literal `...`.

  Internal typing hardening: `renderMarkdownV2` is now typed exhaustively on mdast's `Nodes` union with a `never` assertion, so new mdast node types fail the build rather than silently falling through. Introduce `TelegramParseMode = "MarkdownV2" | "plain"` replacing the previous `string | undefined` at call sites, with `toBotApiParseMode` mapping to the Bot API wire format at the boundary. The `chat` package gains a re-export of mdast's `Nodes` union so adapters can build exhaustively typed renderers without importing mdast directly.

- a520797: Add `chat.getUser()` method and `UserInfo` type for cross-platform user lookups. Implement `getUser` on Slack, Discord, Google Chat, GitHub, Linear, and Telegram adapters.
- 70281dc: add initialOption and option_groups support for ExternalSelect
- 9093292: add streaming options to thread.post() with platform-specific namespacing
- 7e90d9c: Add Socket Mode support for environments behind firewalls that can't expose public HTTP endpoints, and add `{ action: "clear" }` modal response to close the entire modal view stack
- bca4792: Allow `task_update` streaming chunks to include optional `details` text for Slack task cards
- 37dbb4a: Add `thread.getParticipants()` to get unique human participants in a thread
- 608d5f0: Add `chat.thread(threadId)` method to create Thread handles outside of webhook contexts
- a179b29: Implement external_select block kit for Slack
- a8f2aab: Allow `plan.updateTask()` to target a specific task by ID via `{ id: taskId }` instead of always updating the last in_progress task

### Patch Changes

- 8a0c7b3: Fix Slack structured streaming when `thread.post(stream)` is called from a handler created by an interactive (`block_actions`) payload.
  The team ID is now resolved from `team.id` in addition to `team_id` / `team`.
- d630e6c: fix(chat): honor `concurrency.maxConcurrent` in the `concurrent` strategy. The cap was documented but never applied, so handlers dispatched unbounded. Also warns when `maxConcurrent` is paired with a non-`concurrent` strategy (previously ignored silently) and throws on `maxConcurrent < 1` to prevent a deadlock.

## 4.26.0

### Minor Changes

- 2235c16: export standalone reviver for workflow-safe deserialization without adapter dependencies

### Patch Changes

- ddb084b: guard fallback streaming against empty post and edit calls

## 4.25.0

### Minor Changes

- 2700ce8: Allow Slack native streaming to send markdown tables without wrapping them in code fences, while preserving the previous append-only table fallback for other consumers.

## 4.24.0

### Minor Changes

- 4f5d200: Add Teams dialog (task module) support with `actionType: "modal"` on buttons and `onOpenModal` webhook hook

### Patch Changes

- 8d89274: fix: disable source maps in published packages
- 27b34e1: Use adapter to parse channel id for `thread.channelId`

## 4.23.0

### Minor Changes

- 4166e09: Add `channelVisibility` enum to distinguish private, workspace, external, and unknown channel scopes. Implements `getChannelVisibility()` on the Adapter interface and Slack adapter, replacing the previous `isExternalChannel` boolean.

## 4.22.0

### Minor Changes

- f2d8957: Implement new concurrency strategies for overlapping messages

## 4.21.0

### Minor Changes

- e45a67f: Add optional `disconnect()` hook to the Adapter interface, called during `chat.shutdown()` for resource cleanup

### Patch Changes

- 13ba1c7: Fix `fromFullStream()` step separator detection for AI SDK v5+: rename `step-finish` event check to `finish-step`
- 95fd8ce: Add missing `toJSON()` method declarations to `Thread` and `Channel` interfaces to match their implementations.

## 4.20.2

## 4.20.1

### Patch Changes

- e206371: new toAiMessages API for history-to-AI-SDK transformation. And introduces LinkPreview object on Message
- 8d88b8c: Fix GitHub adapter streaming: accumulate text and post once instead of using the fallbackStream post+edit loop, which caused 422 errors from empty body edits during TTFT. Also log fallbackStream edit failures via the Logger instead of silently swallowing them.

## 4.20.0

## 4.19.0

### Minor Changes

- eb49b2a: Add `forceReleaseLock` to StateAdapter and `onLockConflict` config option for interrupt/steerability of long-running handlers
- 5b41f08: Add `thread.schedule()` and `ScheduledMessage` type for scheduling messages to be sent at a future time. Slack adapter implements scheduling via `chat.scheduleMessage` API with `cancel()` support.
- c4b0e69: Tighten Adapter & StateAdapter interfaces: make `channelIdFromThreadId` required, make `EphemeralMessage` generic over `TRawMessage`, add `satisfies Adapter` to mock adapter, migrate remaining adapters to shared error types

## 4.18.0

### Patch Changes

- a3cfc1a: AI SDK6 compat fixes and support for native slack tables

## 4.17.0

### Patch Changes

- cc65dc3: fix: non-atomic message deduplication causes app_mention events to be silently dropped

## 4.16.1

### Patch Changes

- 130e780: Fix openModal crash when action has no thread context (e.g. home tab buttons)
- ff954f9: Better streaming for AI SDK
- f27c89b: Improve StreamChunk type safety with discriminated union and fix url_verification security bypass

## 4.16.0

### Minor Changes

- 02e7ef6: Implements table markdown rendering, and fully streaming markdown rendering including for Slack which has native streaming. Overhauls adapters to have better fallback-render behavior
- f0c7050: add onMemberJoinedChannel on slack adapter

### Patch Changes

- 9522b04: Add `disabled` prop to `Button()` for Google Chat and Discord
- f5a75c9: Add `fallbackStreamingPlaceholderText` config option to suppress the initial "..." placeholder in post+edit fallback streaming
- 73de82d: Add remend for streaming markdown healing

## 4.15.0

### Minor Changes

- 0f85031: Added configurable dedupeTtlMs option to ChatConfig

  Change default dedupe ttl to 5min

- 5b3090a: Add CardLink element

## 4.14.0

### Minor Changes

- 90dc325: Add typing indicators for Slack adapter using Slack assistants API

## 4.13.4

### Patch Changes

- 716ce2a: Automatically create new ConsoleLogger

## 4.13.3

### Patch Changes

- ce33270: Currently deserialized threads cannot post streams to Slack due to lost metadata

## 4.13.2

### Patch Changes

- 7d00feb: Add docs to package

## 4.13.1

## 4.13.0

### Minor Changes

- f371c0d: feat(slack): full Slack Assistants API support

  - Route `assistant_thread_started` and `assistant_thread_context_changed` events
  - Add `onAssistantThreadStarted` and `onAssistantContextChanged` handler registration
  - Add `setSuggestedPrompts`, `setAssistantStatus`, `setAssistantTitle` methods on Slack adapter
  - Extend `stream()` to accept `stopBlocks` for Block Kit on stream finalization
  - Bump `@slack/web-api` to `^7.11.0` for `chatStream` support
  - Export all new types

## 4.12.0

### Minor Changes

- 8c50252: Adding support for slash commands.

## 4.11.0

### Minor Changes

- 417374b: Adding inline Select components and Radio buttons to cards

## 4.10.1

### Patch Changes

- c99b183: Added support for creating modals from ephemeral messages.

## 4.10.0

### Minor Changes

- c7d51cb: Added support for passing arbitrary metadata through the modal lifecycle via a new privateMetadata field.

## 4.9.1

## 4.9.0

## 4.8.0

### Minor Changes

- cca9867: GitHub + Linear integrations

## 4.7.2

## 4.7.1

### Patch Changes

- 160f1f7: Fetch relatedMessage separately from the event thread.

## 4.7.0

### Minor Changes

- a13f43e: Add relatedThread and relatedMessage to modal events.

## 4.6.0

### Minor Changes

- 68e3f74: Add <LinkButton> component

## 4.5.0

### Minor Changes

- efa6b36: add postEphemeral() for ephemeral messages

## 4.4.1

### Patch Changes

- 1882732: Serde from chat singleton
- b5826c2: Adding private metadata field to `onModalClose` events.
- 9e8f9e7: Serde support

## 4.4.0

### Minor Changes

- 8ca6371: Add support for modals, modal events, text inputs and selectors.

## 4.3.0

### Minor Changes

- 498eb04: Discord support

### Patch Changes

- d80ea3f: Refactor

## 4.2.0

### Minor Changes

- 0b5197a: Fixed and tested fetchMessages and allMessages

## 4.1.0

### Minor Changes

- 9b95317: Native streaming support

## 4.0.2

## 4.0.1

### Patch Changes

- b27ea10: READMEs
