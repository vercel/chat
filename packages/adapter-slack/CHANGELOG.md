# @chat-adapter/slack

## 4.50.0

### Minor Changes

- 9151865: Add optional stack, columns, and carousel layout hints to sections, including JSX and React conversion. Slack, Teams, and Google Chat render eligible groups natively; unsupported groups retain the existing vertical rendering. Preserve nested controls and callback data in native layouts and fallbacks.
  
  Render nested inline links once in XChat fallback text. Export a shared section-layout test fixture from the adapter test kit.
- af8d1fe: Set `accessibilityLabel` on `Button` and `LinkButton` to give screen reader users more context on Slack without changing the visible button text.
- 6d3e4fa: Use `slackAdapter.currentInstallation` in a handler to read the installation ID and bot token the adapter is using without another lookup. The getter returns `undefined` when no installation ID or bot token is in scope.
- 7204fb2: Add a `footer` option to `createSlackAdapter` for static text, a custom formatter, or `aiUsage()`. The helper shows the model and reported cost from AI SDK and TanStack AI streams. You can also show input tokens, output tokens, and elapsed time.
- b47c9dd: Stream Slack Block Kit blocks between text with a `blocks` chunk in `thread.post()`. The Slack adapter continues the reply in a new message before Slack's limits of 50 blocks and 12,000 characters, skips blocks Slack rejects, and keeps blocks when it repairs an expired stream. Other adapters ignore the chunk.

### Patch Changes

- 5fa3833: Keep Slack dropdowns searchable when they have more than 10 options. Shorten modal titles and button labels to fit Slack's 24-character limit without splitting emoji.
- ea3d488: Filter individual message handlers with a synchronous or asynchronous predicate. Use `decide` from `chat/ai` to ask a yes/no question or choose `decide.shouldRespond()`, `decide.shouldSubscribe()`, or `decide.shouldUnsubscribe()`. The presets use Gemini Decision 2 by default and leave replies and subscription changes to your handler.
  
  Decision filters share a bounded history read within a turn. Set `history: false` for the current message only, or supply a callback to choose the earlier messages. Gmail defaults to the current message only. GitHub, Notion, Slack, and Teams support bounded thread reads with `singleNativePage`, and Teams recognizes the bot's own messages and mentions in Graph history even when the app ID differs in case or carries a `28:` prefix.
- 0833bde: Fix how cards and incoming links render across adapters:
  
  - On GitHub, GitLab, and Linear, a `Divider` in a card `Section` no longer turns the text before it into a heading, and text after a `Table` or `Chart` no longer becomes a table row.
  - Card tables sent as Markdown to GitHub, GitLab, Linear, and Discord include the column alignment set with `align`.
  - Slack fallback text converts emoji placeholders in tables and charts.
  - Links parsed from X and Twitch messages leave out trailing sentence punctuation, so `https://example.com.` links to `https://example.com`.
- e553564: Honor `fallbackText` when posting, editing, or scheduling Slack cards, including ephemeral messages. The adapter still generates text from the card when `fallbackText` is empty or omitted.
- 6d3e4fa: On a workspace install, modal submissions and closes now run under the workspace named in `view.app_installed_team_id` when it differs from the payload's `team`, as it can for a modal opened from a Slack Connect channel. When that workspace has no installation, the adapter uses `team` as before. When the lookup fails, it doesn't run the handler. Org-wide installs still resolve by enterprise ID.
- 24dd724: Slack now disables card buttons when you set `disabled: true`. Previously, the adapter ignored this option and left the buttons clickable.
- 04aff08: Fix bare Slack mentions of names that contain `.` or `-`. `@jane.doe` now resolves as one name instead of becoming `<@jane>.doe`. A name that does not resolve to a user ID stays as `@name` text, because Slack renders `<@…>` only for IDs. Only an exact name match is mentioned, so `@jane-san` stays as text when only `jane` is known. A user ID keeps its suffix outside the mention: `@U123-san` becomes `<@U123>-san`. Streamed replies now mention bare user IDs too.
- e7e7344: Rewrite a native Slack stream message that Slack expired with the text it had accepted, so it no longer shows "Something went wrong". The reply still continues in a new message as before.
- 2309f7f: Distinguish Slack-hosted files from remote files when downloading attachments, including after restoring a saved message. For messages queued before the update, the adapter uses the original Slack file metadata when available.
- 55a63d2: Keep literal `*` and `~` characters inside words in incoming Slack messages. Text such as `width*height and cost*count` now stays as typed in `message.text` and `message.formatted`. Previously, the adapter read the two operators as bold markers and removed them. `slackMrkdwnToMarkdown` now converts `*bold*` and `~strike~` only when no letter or digit touches the markers from outside.
- 73537ed: Keep emoji intact when `inputRequestToSlackBlocks` shortens button labels, option labels, and option descriptions.
- 1f1c82d: `inputRequestToSlackBlocks` now keeps option descriptions in select menus and radio groups. It splits buttons across actions blocks so choices after the first 25 stay in the same message. If the buttons exceed Slack's 50-block message limit, it throws `SlackBlockError` instead of dropping choices.
- 35c1518: Preserve explicit `LinkButton` IDs in React cards. Slack date picker actions and parsed form fields now expose the selected date in `value`. The standalone Slack API client now reports the method and HTTP status in `SlackApiError` even when the error body isn't JSON.
- ad0e318: Return `memberCount` from `channel.fetchMetadata()` for Slack channels. Include links inside list items in `message.links` when the same message also has a link outside the list.
- 2aacfff: The Slack adapter now throws a `ValidationError` before sending a modal if a static `Select` has more than 100 options. It shortens static `Select` placeholders in modals to at most 150 UTF-16 code units, including the ellipsis.
- e76f4ea: Shorten modal select option labels and descriptions to Slack's 75-character limit, which stops Slack from rejecting the modal. `setSuggestedPrompts()` now sends at most four prompts and logs a warning when it drops any.
- 1c6c485: Reject card selects with more than 100 options before posting the message. Shorten long `MultiSelect` and `ExternalSelect` placeholders in modals and keep emoji intact when shortening group labels in external select results.
- 8c733ce: Share one `users.info` request when the Slack adapter looks up the same user concurrently in the same installation.
- ce94bf6: Split an `Actions` group with more than 25 elements or a `Fields` group with more than 10 fields across several Slack blocks. Each group used to become one block that exceeded Slack's limits, so Slack could reject the whole message or modal.
- afeff37: Continue a native Slack stream in a new message before its text passes Slack's 12,000-character limit, instead of failing the reply with `msg_too_long`. A streamed table with more than 99 data rows also continues in a new message with its header repeated, because Slack drops the rows past that point.
- 6c2cdf9: Fix skipped threads when paging through Slack channel history. `channel.threads()` now follows advancing cursors even when a page has no threads.
  
  Retrying a Slack reaction now succeeds if the bot already added it or has no matching reaction to remove.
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

### Minor Changes

- 36541bc: Enable `code: true` on the Slack adapter to create a dedicated code channel from a message or continue a session started in Slack. Use `slack.code.create()` and `slack.code.from()` in message handlers, or `slack.code.openFromAction()` in a button handler. Follow-ups share thread state and subscriptions, and the channel's Stop button cancels the active work through `thread.signal`.
  
  Adapters can use `runMessageTurn` to bind session context and cancellation scopes to the turn that runs a message handler, including queued turns. `createTurnThread` builds a thread for a session the turn continues in, and `thread.signal.reason` records whether `abortTurn` or `abortScope` stopped the turn.
- 1f6faba: Update the Slack Code context bar and PR status, publish unified diffs and GitHub pull request tabs, and list or remove views. Use the same controls from button handlers with `slack.code.viewsFromAction(event)`. Supply `fallbackDiff` to share a diff when Slack can't display the PR tab.
- 852986d: Add `MultiSelect` and `Checkboxes` to Slack modals. Read selected option values as arrays in `event.multiValues` on submission or when `dispatchAction` is enabled. Single-value fields keep using `event.values`.

### Patch Changes

- 9143060: Throw `AdapterRateLimitError` when the Slack `WebClient` rejects a 429 response with `rejectRateLimitedCalls` enabled, and include Slack's `Retry-After` delay as `retryAfter` on rate limit errors. Cancelling a scheduled message reports rate limits the same way. Code that caught the client's `slack_webapi_rate_limited_error` from these adapter methods now receives `RATE_LIMITED`.
- Updated dependencies [51f0cda]
- Updated dependencies [8f6eb23]
- Updated dependencies [ee67682]
- Updated dependencies [36541bc]
- Updated dependencies [852986d]
  - chat@4.49.0
  - @chat-adapter/shared@4.49.0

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

### Minor Changes

- e31cf96: Add `unfurlWaitMs` to the Slack adapter to configure polling for missing link previews. Set it to `0` to read cached previews once without waiting. The default polling budget remains 2 seconds, and polling now stops at the budget instead of up to one 150 ms poll interval past it, measured on a monotonic clock.
  
  Link-preview polling also waits less in these cases:
  
  - A message edit waits once instead of twice. The previous-message snapshot reads the preview cache a single time.
  - The bot's own messages skip the preview lookup, because Chat SDK doesn't pass them to handlers.
  - A link whose preview has a description but no title keeps the data from the event. It no longer waits for the cache or takes cached values over the event's.
  
  A failed preview cache read now logs a warning before the adapter delivers the message with the links it has.
- 324ecc2: Resolve Slack user group mentions to their handles. A message that mentions a group as `<!subteam^S0123456789>` now renders as `@handle` in `message.text`, matching how the adapter already resolves user and channel mentions. Before this change, Slack sent no name with the mention, so it rendered as `@S0123456789`.
  
  The adapter reads handles from `usergroups.list`, which returns every group at once, and caches them in the state adapter as one entry per workspace, scoped to the installation. It lists the groups again after 24 hours, or sooner if your app subscribes to the `subteam_created` and `subteam_updated` events. Add the `usergroups:read` scope to your Slack app. Without it, or if the call fails, the mention renders as before and the adapter waits five minutes before calling again. Mentions that already carry a label keep it.

### Patch Changes

- 33fb43e: Preserve explicit Slack link destinations and labels in the incoming message AST when Markdown parsing limits are exceeded. This covers `<url|label>`, `<url>`, `mailto:` and `tel:` tokens, and the reversed `<label|url>` form. Keep the parsing limits and the plain-text display of well-formed tokens. Malformed link tokens, such as `<mailto:>` or `<http://a b|c>`, now render the same text as the Markdown parser. A `SlackFormatConverter` subclass that overrides `incomingFallbackText()` still gets its text in a single text node, without link nodes.
  
  Decode entities in link destinations in plain-text attachment fields, and turn `mailto:` and `tel:` tokens in those fields into `link` nodes.
- 167a6c7: Stop a failed Socket Mode `ack()` from crashing the process. When an event arrived while the socket was closing or reconnecting, `ack()` rejected with `slack_socket_mode_no_reply_received_error`. `SocketModeClient` doesn't await its `slack_event` listeners, so the rejection went unhandled and Node exited, for example in the middle of a graceful shutdown. The adapter now logs `Failed to acknowledge socket mode event` instead. This covers both `mode: "socket"` and `startSocketModeListener()`.
  
  What happens to the event depends on its type. An Events API event is skipped, and Slack redelivers it because it was never acknowledged. A slash command is skipped too, and Slack doesn't document redelivery for it, so it can be lost. For an interactive payload the handler has already run, so only its response to Slack is lost, for example modal validation errors. The exception is `startSocketModeListener()` with a `webhookUrl`, which acknowledges every event before forwarding it, so a failed `ack()` there means the event isn't forwarded, whatever its type.
  
  An error that escapes an interactive payload's handler is logged as `Error handling socket mode event`, and the payload isn't acknowledged.
  
  With `mode: "socket"`, events that arrive after `disconnect()` starts are now ignored, matching `startSocketModeListener()`.
  
  A forwarded socket event that fails while being routed now logs `Error routing forwarded socket event` and returns a 500 response. It previously returned 400 `Invalid JSON`. A forwarded request with valid JSON but no `body` or `eventType` returns 400 `Invalid socket event`.
- Updated dependencies [859d012]
- Updated dependencies [34d5336]
- Updated dependencies [566e586]
- Updated dependencies [4ff668d]
  - @chat-adapter/shared@4.46.0
  - chat@4.46.0

## 4.45.0

### Patch Changes

- 7012331: Quote every line of a Markdown block quote in the Discord, Slack, and Google Chat converters. Each converter added the `> ` prefix only to the first line of each block inside a quote, so later lines, list items, and code block lines fell out of the quote, and quoted paragraphs ran together. Slack hit this only on `response_url` replies. Now every line gets the prefix, and a quoted blank line separates the blocks. On Discord, which only quotes a line that starts with `> `, blank quoted lines keep the trailing space.
  
  The rendering now lives in a new `renderBlockquote` method on `BaseFormatConverter`, which the Teams converter also uses. It skips a quote child that renders to nothing, such as a link definition, so a quote no longer starts or ends with a blank quoted line.
- d0ff1dc: feat: stream model reasoning with `reasoning` chunks
  
  `StreamChunk` has a new `reasoning` type, `{ type: "reasoning", text }`, for deltas of the model's reasoning. Like `task_update` and `plan_update`, `reasoning` chunks don't count toward the posted message's text.
  
  The Web adapter streams them to `useChat` as reasoning parts, or as AG-UI `REASONING_*` events with `protocol: "ag-ui"`. Consecutive `reasoning` chunks fill one part, and text, a new task, or the first plan chunk closes it. A `reasoning` chunk also closes the current text part, so `message.parts` keeps reasoning and text in the order the handler yielded them.
  
  `thread.post()` passes `reasoning` chunks only to adapters that set the new optional `supportsReasoningChunks` property on `Adapter` to `true`, which the Web adapter does. For every other adapter it removes them from the stream, so reasoning is never posted to a chat platform. The Slack adapter's `stream()` also skips them when called directly instead of forwarding them to Slack's streaming API, which has no reasoning chunk type. A rejected chunk would also turn off task and plan chunks for the rest of the stream.
  
  Reasoning events in an AI SDK `fullStream` or a TanStack AI stream are still skipped. Only `reasoning` chunks you yield are streamed.
- Updated dependencies [7012331]
- Updated dependencies [50c1116]
- Updated dependencies [d0ff1dc]
  - chat@4.45.0
  - @chat-adapter/shared@4.45.0

## 4.44.0

### Minor Changes

- 80fa77b: Dispatch Slack `app_uninstalled` events to `onUninstalled` handlers. Subscribe your Slack app to the `app_uninstalled` bot event to receive them. `event.conversationId` is the installation key, the `team_id` or the `enterprise_id` for org-wide installs, so a handler can pass it to `deleteInstallation`, and `event.tenantId` is the Enterprise Grid `enterprise_id` when the event carries one. Because Slack revokes the app's tokens before it sends the event, the adapter dispatches it without resolving a bot token, including when an `installationProvider` no longer returns the installation. `tokens_revoked` events don't call `onUninstalled`, because Slack also sends them for revocations that leave the app installed. They now skip the installation lookup too, so multi-workspace apps no longer log missing-installation warnings for them. An `onUninstalled` handler written for Teams also receives Slack uninstalls once your Slack app subscribes to `app_uninstalled`, so check `event.adapter.name` in handlers that assume Teams payloads. Apps already subscribed to the event start receiving it when they upgrade.
- 17f6005: Add `isBotMention(event, botUserId)`, which reports whether a Slack `message` or `app_mention` event invokes the bot the same way the adapter sets `message.isMention`. Slack sends `app_mention` for the bot's token inside code, so the event type alone does not show that a user addressed the bot. Apps that route or acknowledge Slack events before a Chat SDK bot handles them can use it to make the same decision. It is exported from `@chat-adapter/slack/webhook`, which imports no runtime packages, and from `@chat-adapter/slack`, and follows the `isBotMention` contract documented for adapters. `botUserId` must be a Slack user ID; an empty or malformed value throws a `TypeError`.
- bb9c3dd: `withBotToken` accepts an optional `botUserId`, so a multi-workspace adapter can recognize the bot's own messages outside webhook handling. A multi-workspace adapter has no fixed bot user ID, and `withBotToken` previously stored only the token and `installationId`. Inside the callback, `adapter.botUserId` was `undefined`, and messages the bot had posted, such as those returned by `fetchMessages`, had `author.isMe` set to `false`. Pass the installation's `botUserId` from `getInstallation`:
  
  ```ts
  const install = await slackAdapter.getInstallation(teamId);
  if (!install) throw new Error("Workspace not installed");
  
  await slackAdapter.withBotToken(install.botToken, fn, {
    installationId: teamId,
    botUserId: install.botUserId,
  });
  ```

### Patch Changes

- d3dc15a: `parseIncoming()` now skips markdown parsing for more kinds of input that are slow to parse, not just long text. Some messages under the 16,384-character limit took seconds to parse, threw a stack overflow, or produced trees too deep to serialize. Examples include unmatched `*`, `_`, or `~` in one paragraph, runs of `]` or `<`, `www.` repeated within one word, and lines that open hundreds of nested quotes or lists. Before parsing, `parseIncoming()` now also checks for more than 2,048 `*`, `_`, and `~` characters (`maxIncomingEmphasisMarkers`), more than 128 `]` characters (`maxIncomingClosingBrackets`), more than 512 `<` characters (`maxIncomingAngleBrackets`), more than 8 `www.` links in one word (`maxIncomingWwwAutolinks`), and lines nested more than 32 deep (`maxIncomingContainerMarkers`). These checks run in linear time and ignore characters inside fenced code blocks. After parsing, it checks for trees deeper than 128 levels (`maxIncomingAstDepth`), and it also falls back when `toAst()` throws a `RangeError`. When any limit is hit, the text is kept verbatim in a single text node. Converters can override `incomingFallbackText()` to clean up that text, and `exceedsIncomingBudget()` to check text they rewrite before parsing.
  
  The Discord gateway, Instagram, Linear, Messenger, Notion, Slack, Teams history, Telegram, Twilio, Web, WhatsApp, and XChat adapters now build incoming and fetched messages with `parseIncoming()` instead of parsing them without limits, and so does GitHub `listThreads` for pull request titles. These adapters didn't limit inbound length before, so messages over 16,384 characters now also lose markdown structure in `formatted`, while keeping their content in `text`. Deeply nested quotes no longer make these adapters drop the message, return a server error, or fail a whole page of history.
  
  Slack checks the limits once across a message's text, blocks, attachments, and table cells, checks the markdown it converts mrkdwn into, and on fallback decodes entities and renders mentions, channels, and links as parsed messages do. Discord, Google Chat, and WhatsApp check the markdown they convert platform text into. Teams checks the limits on decoded text, renders mentions and entities as plain text on fallback, and no longer backtracks for seconds on malformed links in incoming HTML.
- 1ba1cc4: Parse bulleted and numbered lists from Slack's message composer into mdast `list` nodes, including nested items. Slack flattens these lists in `event.text` to lines starting with `•` or `◦`, so when a message's `rich_text` blocks contain a list, the adapter now builds the message body from the blocks. `message.text` for such a list reads `one\ntwo` instead of `• one\n• two`. Literal list text such as `---` and `[x]` stays literal, and paragraphs in subsequent rich text blocks stay outside the list.
  
  Messages without a list, with blocks other than `rich_text` and tables, or with unsupported rich text elements still use `event.text`. This preserves references such as `message_mention` that the block renderer cannot reconstruct.
  
  Link labels that contain `>` in rich text blocks, including table cells, now stay inside the link instead of ending it early.
- Updated dependencies [b8b6f0f]
- Updated dependencies [49e6833]
- Updated dependencies [d3dc15a]
- Updated dependencies [6c4457e]
- Updated dependencies [17f6005]
  - chat@4.44.0
  - @chat-adapter/shared@4.44.0

## 4.43.0

### Patch Changes

- 7881071: Stop treating a bot reference as a mention when the rendered message shows it only as text. Slack sends an `app_mention` event for the bot's `<@U…>` token anywhere in a message's `text` field, including inside inline code or a code block, even when the message shows no mention. The adapter now reports `isMention: false` for these messages, so they no longer reach `onNewMention`.
  
  When an `app_mention` doesn't reference the bot's known user ID, the adapter treats it as a mention only if the rendered message shows a mention of some user outside code. This covers the `W…` IDs that Enterprise Grid workspaces can use for the bot. The same rule now applies when the bot user ID hasn't been resolved yet, where the adapter previously treated every `app_mention` as a mention.
  
  For messages whose blocks are Block Kit rather than `rich_text`, such as a header or section posted by an integration, the adapter now reads a bot token in `text` outside code as a mention when the blocks don't show the bot. This applies to both `app_mention` and `message` events, so the two events for the same message are classified the same way.
- 48bb905: Read the body of a Block Kit message from its blocks. When a message carries blocks, Slack renders them and uses `text` only as the notification fallback, so `message.text` and `message.formatted` could miss content an app or workflow placed in the blocks, including the request in a mention that reached `onNewMention`. When every block is a `section`, `header`, `context`, `image`, `divider`, `actions`, or table block, the text in those blocks now forms the body in block order, with tables in place and links from `mrkdwn` text in `message.links`. Messages with any other block type, including the `rich_text` blocks a Slack client sends, keep using `text`, so content the adapter can't render still reaches the message.
- Updated dependencies [115cd39]
- Updated dependencies [36325f3]
- Updated dependencies [a32470e]
- Updated dependencies [228b30d]
  - chat@4.43.0
  - @chat-adapter/shared@4.43.0

## 4.42.0

### Minor Changes

- 7b7d73c: Add a `visibleTo` option to `Button` and `LinkButton` that lists the user IDs allowed to see the button. The Slack adapter renders it as `visible_to_user_ids`. Other adapters ignore it and show the button to everyone. It only hides the button, so action handlers still need to check who clicked.
- c70379b: Return every message ID from `SlackAdapter.stream()`. When a long reply rotates into several messages, the result now includes `messageIds`, which lists the messages of the reply in order. Its last entry is `id`. The new `SlackStreamResult` type describes the result.
- f923b1c: Add a `blocks` option to `uploadSlackFiles` so the message that shares the uploaded files can carry Block Kit blocks. Slack renders the files below the blocks. Passing both `blocks` and `initialComment` throws a `TypeError`, since Slack would silently ignore `blocks`.
- 9a83b22: Isolate Slack message concurrency and turn cancellation by installation to prevent cross-workspace bot token reuse. Adapters can now namespace dedupe, lock, queue, and turn keys with the optional `Adapter.getConcurrencyScope()` hook. In multi-workspace mode, messages queued under the old keys aren't migrated, and old and new workers don't exclude each other, so upgrade `chat` and `@chat-adapter/slack` together and restart all workers.

### Patch Changes

- c70379b: Complete open task cards when a native Slack stream segment rotates, then replay the in-progress cards in the next segment. Retired segments now finish without Slack's error indicator. If Slack rejects the closing task cards, the adapter finalizes the segment without them and streams the rest of the reply as text only.
- b37a550: Preserve literal text and code formatting in incoming Slack messages and correctly parse email and phone links
- ec6edb8: Fix backward thread history reads returning older replies when a Slack thread spans multiple API pages. Backward reads now follow every `conversations.replies` page before selecting the newest messages, so long threads take one API call per page.
- c70379b: Cut Slack card text that goes past Block Kit's length limits, so a long value no longer makes Slack reject the message. This covers headers, section and muted text, subtitles, fields, link labels, button labels, image alt text, and select and radio options and placeholders. Cuts in mrkdwn text don't split a mention, link, or HTML entity, close a code fence left open, and keep the closing `*` of bold text.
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

- 44423bd: Convert Slack special mentions (`<!here>`, `<!channel>`, `<!everyone>`) and user group mentions (`<!subteam^ID|@handle>`) to readable text in inbound messages.
- Updated dependencies [6f17495]
  - chat@4.41.1
  - @chat-adapter/shared@4.41.1

## 4.41.0

### Minor Changes

- ad90432: Add opt-in selection change events for Select and RadioSelect inputs in Slack modals
- 6adca36: Support Slack egress proxies across Socket Mode, response URLs, webhook forwarding, and guarded file downloads with adapter-scoped transport options.

### Patch Changes

- 683eadc: Read the bot's mention from the message content instead of trusting the `app_mention` event type.
  
  Slack can deliver `app_mention` for a message whose bot-id reference only appears inside code, where it renders literally and is not an invocation. The adapter now classifies the content the way Slack renders it: a `user` element for the bot, or a `<@U…>` token in mrkdwn content, is a mention. Inline code (`style.code`), preformatted elements, rich-text `text` elements, link labels, and `raw_text` table cells render literally and are not mentions.
  
  When a message carries blocks, they model its body and the flattened `text` field is not consulted, because it loses the code/literal distinction. A message whose content was inspected and holds no mention reports `isMention: false`, even when the bot's display name appears as plain text. The synchronous `parseMessage` path classifies the same way, so the pre-edit snapshot of an edited message agrees with the edited message.
  
  An `app_mention` event whose content never shows the known bot id is still trusted, because Slack saw a mention under an id the adapter does not know (for example the `W…` id an Enterprise Grid workspace emits). When the adapter cannot identify the bot at all (`botUserId` unresolved), `app_mention` is trusted the same way and other messages stay undetermined.
  
  `raw_text` table cells now render literally, matching how they are classified: Slack reserves mentions and links for `rich_text` cells, so a `<@U…>` token in a `raw_text` cell no longer resolves to a display name.
- c21ccbc: Add an opt-in webhook option to propagate message, action, and slash command handler errors through `waitUntil` while preserving default behavior.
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

- 51322dd: Decode the bot's own mention in incoming Slack messages. The adapter now resolves `<@U_BOT>` to the bot's display name (`@<DisplayName>`) the same way it resolves every other user mention, instead of leaving the raw user-ID markup in place, and sets `isMention` on the parsed message by detecting the bot's ID in the raw event text. This keeps `message.text` self-describing for downstream consumers (LLM prompts, classifiers) while preserving mention detection, which previously depended on the raw ID markup surviving in the text.
- d4a1f03: Rotate long-running native Slack streams before Slack expires them. Once a stream segment passes `streamSegmentMaxAgeMs` (default four minutes) the adapter finalizes it at the next paragraph break and continues the reply in a new message, closing and reopening code fences, repeating table headers, replaying open task cards and the plan title, and keeping the agent session in `processing`. A segment Slack already expired during an idle gap is recovered the same way instead of failing the reply.
- 2cc8cc3: Surface custom status text in the Agent messaging experience. `startTyping` and `setAssistantStatus` with a custom status now call the legacy `assistant.threads.setStatus` endpoint, whose compatibility bridge renders the text in the agent-session loading UX — instead of silently dropping the text and showing the generic "Working…" indicator. Clearing (empty status) still transitions the session to `active` via the Agent Sessions lifecycle.

### Patch Changes

- 78021c0: pass workspace context to suggested prompt resolvers in Agent view
- 8b6d7f3: Reactivate Slack Agent Sessions when `startTyping` receives an empty status.
- c2b6bff: Use the Slack bot user ID for bot-authored messages when a bot profile is available.
- f485255: Harden webhook tenant isolation, require explicit Google Chat bot identity for reliable mention handling, use native Google Chat pagination, isolate Slack caches, and bound recording storage.
- 8fdaf4a: Stream post-and-edit fallback updates through Slack's `markdown_text` field instead of `text`, so live-updating messages render markdown while the stream is in progress (and get the 12,000-character ceiling rather than 4,000)
- 7609d8f: Validate external request targets before sending credentials, message content, or attachment requests.
- Updated dependencies [f485255]
- Updated dependencies [b7c9316]
- Updated dependencies [4a0b5c0]
  - chat@4.40.0
  - @chat-adapter/shared@4.40.0

## 4.39.0

### Minor Changes

- 2ce2be0: Add Slack Agent Sessions lifecycle support, native stop cancellation through `thread.signal`, automatic session titles, and session stop/title-change events while preserving the legacy `assistant_view` compatibility path.

### Patch Changes

- 864d922: Keep alert attachment content on normalized Slack messages. Attachments that aren't link unfurls now contribute their pretext, title (linked to `title_link` when present, with the URL also surfaced in `message.links`), text, and fields instead of being dropped; `fallback` fills in when nothing else on the attachment carries content. Matching how Slack renders these fields, they are treated as plain text unless listed in the attachment's `mrkdwn_in` array, so literal `*`, `_`, and backticks in alert text survive normalization. Tables inside attachment blocks now stay adjacent to their attachment's text.

  Because attachment content is part of `message.text`, mention detection and `onMessage` pattern handlers see it too: an attachment that quotes the bot's mention routes to `onNewMention`, and patterns match alert text. Handlers that should ignore other integrations' alerts can check `message.author.isBot`.

- 7c26965: prevent attachment downloads from sending credentials to untrusted hosts
- e71bfea: Preserve the first line of incoming Slack code blocks when extracting message text and formatted content.

  Only paired triple-backtick fences become code blocks: an unpaired fence, a fence inside inline code or a `<…>` token, and a fence on a quoted line all stay literal text, matching how Slack renders them. Bold and strikethrough rewriting no longer touches fenced code content, and text following a closing fence can no longer turn into a blockquote, heading, or list.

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

- 764e475: preserve pasted Slack tables in parsed message content: `table` and `data_table` blocks become structured table nodes in `message.formatted` and tab-separated text in `message.text`. Table cells render mentions, channels, and links through the same mrkdwn converter as body text, unfurl and app attachments are excluded, date cells without a fallback are formatted from their timestamp, and tables pasted above the message text stay above it. Headerless pasted tables get an empty header row so GFM re-serialization doesn't promote the first data row to a header. `SlackEvent.blocks` is now typed with the exported `SlackMessageBlock` interface.
- Updated dependencies [6cb933e]
- Updated dependencies [764e475]
  - chat@4.38.1
  - @chat-adapter/shared@4.38.1

## 4.38.0

### Patch Changes

- Updated dependencies [0f24cc3]
- Updated dependencies [bdeb2bf]
- Updated dependencies [a0cba02]
- Updated dependencies [83ede7e]
- Updated dependencies [18d4a23]
  - chat@4.38.0
  - @chat-adapter/shared@4.38.0

## 4.37.0

### Minor Changes

- 4ac0455: Add message update and delete lifecycle callbacks, with Slack message_changed and message_deleted dispatch support.

### Patch Changes

- 6f0d2f0: Resolve outgoing @name mentions on the Slack native streaming path so streamed responses mention users consistently with the post-and-edit fallback. Committed renderer text is resolved incrementally, keeping fenced code literal and preserving the existing ambiguity semantics.
- 4cc3445: Bound the length of bracketed URLs parsed from message text in the link-unfurl fallback, avoiding a quadratic scan on adversarial input. Valid links are unaffected.
- c311827: Preserve the Slack channel ID when converting labeled channel tokens (`<#C123|general>` now becomes `#general (C123)`) so agents can pass the ID to channel tools, and normalize the commonly hallucinated `<label|url>` link order before Markdown conversion
- Updated dependencies [2a2b2c5]
- Updated dependencies [4ac0455]
- Updated dependencies [0ec6a73]
- Updated dependencies [85e3d22]
  - chat@4.37.0
  - @chat-adapter/shared@4.37.0

## 4.36.0

### Minor Changes

- 0153a39: Add `DateInput` and `NumberInput` modal children. The Slack adapter renders them as a `datepicker` and a `number_input`, the Teams adapter as `Input.Date` and `Input.Number`, and both submitted values arrive in `event.values` as strings.

  Teams submit values that arrive as JSON numbers are now stringified into `event.values` instead of being dropped. This fixes `Input.Number`, but applies to any numeric value a Teams dialog submits — a key that was previously absent from `event.values` will now be present as a string.

### Patch Changes

- Updated dependencies [257a32d]
- Updated dependencies [c5d86b1]
- Updated dependencies [0153a39]
- Updated dependencies [b547f45]
- Updated dependencies [caa6325]
  - chat@4.36.0
  - @chat-adapter/shared@4.36.0

## 4.35.0

### Minor Changes

- bb7cd12: Expose sender email addresses on normalized incoming Slack message authors. `message.author.email` is populated from the same cached `users.info` lookup used for display names and requires the `users:read.email` scope; without it the field stays undefined.
- 907450d: Enterprise Grid fixes:

  - `handleOAuthCallback` now handles org-wide installs (`is_enterprise_install`): Slack returns `team: null` for these, and the installation is now keyed by the enterprise ID — the same key webhook token resolution looks up — instead of failing. The result includes `enterpriseId` and `isEnterpriseInstall`, and `SlackInstallation` records both.
  - Socket mode now resolves per-installation tokens for events, slash commands, and interactive payloads in multi-workspace deployments (matching the HTTP webhook path), and no longer drops `enterprise_id` / `is_enterprise_install` / `is_ext_shared_channel` from event payloads.
  - The user profile cache and display-name mention reverse index are now scoped by installation in multi-workspace deployments, so profiles fetched with one workspace's token no longer bleed into another and mentions can no longer resolve to a same-named user from a different workspace. Existing cache entries repopulate on first lookup (single-workspace keys are unchanged). `withBotToken` accepts an optional `{ installationId }` so proactive/cron posts outside webhook handling scope these caches too.
  - API calls made while handling an event from an org-wide install now pass the event's `team_id` explicitly, as Slack requires for workspace-scoped methods (`conversations.list`, `usergroups.*`, …) on org tokens. When an event carries a `context_team_id` (shared channels hosted on an "away" workspace), channel-addressed calls echo it back as `client_context_team_id`.
  - Retried event deliveries (`x-slack-retry-num`, socket `retry_num`) are dropped when the original delivery was already dispatched, using an `event_id` marker in the state adapter (24-hour TTL). Events whose first delivery never arrived are still recovered via the retry.
  - Bare `@W…` mentions in outgoing messages are now recognized as raw Enterprise Grid user IDs (previously only `@U…` was), so they render as real mentions instead of being treated as display names.
  - Event token resolution now prefers the envelope's `authorizations[0]` — Slack's documented location for the event's installation identity — over the top-level `team_id`/`enterprise_id`, which can name a different workspace for Slack Connect shared-channel events. Top-level fields remain as a fallback.

### Patch Changes

- 80def3a: Add optional `isSystem` field to the normalized message `Author` type to distinguish platform-generated messages from humans and bots. The Slack adapter now sets `isSystem: true` for messages authored by Slack's reserved `USLACK` user (e.g. "@user archived the channel" notifications in DMs), so consumers no longer need to hard-code Slack-specific user IDs.
- 92530dd: Return a replyable Slack thread ID from `channel.post()` by using the posted top-level message's timestamp as the thread root.
- Updated dependencies [80def3a]
- Updated dependencies [4cb7e5d]
- Updated dependencies [46681f5]
- Updated dependencies [93a58af]
- Updated dependencies [25f3099]
  - chat@4.35.0
  - @chat-adapter/shared@4.35.0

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

- 0f743c9: Add declarative agent-experience config and harden native streaming:

  - `suggestedPrompts` — a static payload or per-thread resolver, applied automatically when an assistant/agent thread opens (`assistant_thread_started` in legacy `assistant_view`, or a Messages-tab `app_home_opened` under `agentView`, where prompts pin at the top of the agent conversation without a `thread_ts`). The resolver receives the thread context (`channelId`, `userId`, legacy `threadTs`/`teamId`/`enterpriseId`, and active-view `entities` under `agentView`); returning `null`/`undefined` skips the thread. Prompts beyond Slack's 4-prompt limit are dropped with a warning, and resolver/API failures are logged without failing the webhook.
  - `loadingMessages` — default rotating status strings for the assistant thinking indicator, used by `startTyping` and `setAssistantStatus` when no explicit status/messages are passed.
  - `nativeStreaming` config (default `true`). Set `false` on Slack flavours without the `chat.startStream` family (e.g. GovSlack) to always stream via post-and-edit.
  - If the workspace rejects the first native streaming call, `stream()` now falls back to throttled post-and-edit mid-stream instead of failing the reply; already-consumed text is preserved. Permanent platform errors (`unknown_method`, `method_deprecated`, `feature_not_enabled`) latch native streaming off for subsequent streams on the adapter instance. Structured chunks (`task_update` / `plan_update`) are skipped in fallback mode.

  - `feedbackButtons` — append Slack's native thumbs up/down (`context_actions` + `feedback_buttons` block) to every streamed reply. Pass `true` for defaults or an options object (`actionId`, labels, values); clicks dispatch through `bot.onAction` with a positive/negative value. A `buildFeedbackButtonsBlock(options?)` helper is exported for attaching the block to non-streamed messages.

  New exported types: `SlackFeedbackButtonsOptions`, `SlackSuggestedPrompt`, `SlackSuggestedPrompts`, `SlackSuggestedPromptsContext`, `SlackSuggestedPromptsOptions`.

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

- 0b63791: Process Slack Socket Mode retry envelopes instead of discarding them. Slack redelivers an event (immediately, +1 min, +5 min) when a prior delivery wasn't acknowledged — including events sent while the app had no open socket, e.g. during a restart or a routine connection refresh. The adapter previously acked and dropped every envelope with `retry_num > 0`, so such events were permanently lost even though Slack redelivered them. Retries are now routed like first deliveries (logged at info with `retry_num`/`retry_reason`); `Chat.processMessage`'s message-id dedupe drops true duplicates.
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

- a8c4af7: prevent cached slack display names inside urls from being resolved as user mentions before payload formatting
- 07c1112: Fix `@mention` rewriting so handles inside inline code spans (`` `@vercel/postgres` ``) and fenced code blocks (` ``` `) are no longer turned into `<@USER_ID>` Slack mentions. Agents printing npm package names or shell snippets previously had those handles corrupted into bot user IDs. Mention linking now skips whole code spans and code blocks; handles outside code (including the same name mentioned elsewhere in the message) still resolve normally.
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

- 8336a3e: Add `webClientOptions` to `SlackAdapterConfig`, forwarded to both the default and per-token `@slack/web-api` `WebClient` instances. This exposes Web API settings such as `retryConfig`, per-request `timeout`, and `rejectRateLimitedCalls`. Use the existing `apiUrl` option to override the Slack Web API base URL.
- 171657a: Adding support for stable IDs to link button action handlers

### Patch Changes

- a8bf99a: Fix `@mention` rewriting so an `@handle` inside a URL is no longer turned into a `<@handle>` Slack mention, which corrupted the link. Mention linking now skips whole `http(s)://…` spans, so handles in paths (`https://hackmd.io/@jkyang/abc`), query strings (`?user=@george`), and fragments (`#@george`) are preserved; the lookbehind also excludes a `/` immediately before `@` to cover schemeless URLs (`mastodon.social/@user`). Whitespace- and punctuation-led mentions (e.g. `(cc @george)`), emails, and `<mailto:…>` links are unaffected.
- Updated dependencies [778ae69]
- Updated dependencies [171657a]
  - chat@4.31.0
  - @chat-adapter/shared@4.31.0

## 4.30.0

### Minor Changes

- 4c46c26: add lightweight Slack formatting primitives subpath
- dbd8dc5: expose runtime-free Block Kit helpers for Slack card conversion
- aba6aa9: add lightweight Slack API primitives subpath
- b332a03: add lightweight Slack webhook primitives subpath
- 6ed4a43: add low-level Slack helpers for files, thread replies, views, interactions, and input blocks

### Patch Changes

- 9b8d8c4: expand npm `keywords` for adapter and state packages to improve discoverability (adds `chat-sdk`, `chatbot`, `ai-agent`, `ai-sdk`, `vercel`, plus platform-specific terms)
- 073ff92: surface Slack file upload confirmation ids in postMessage results
- b63c042: fix(slack): resolve reaction user display names

  Slack reaction events now resolve the reacting user's display name and real name
  through the existing cached user lookup path. If lookup fails, the adapter falls
  back to the Slack user ID.

- 1294490: reuse low-level Slack formatting helpers in the adapter
- 999d268: pass the Slack bot token through native stream append and stop calls
- Updated dependencies [5461ea9]
  - chat@4.30.0
  - @chat-adapter/shared@4.30.0

## 4.29.0

### Minor Changes

- 2f108bd: Rename the typed native client getter on the Slack, GitHub, and Linear adapters to match the underlying SDK class.

  - `bot.getAdapter("slack").client` is now `bot.getAdapter("slack").webClient` (returns `WebClient` from `@slack/web-api`).
  - `bot.getAdapter("github").client` is now `bot.getAdapter("github").octokit` (returns `Octokit`).
  - `bot.getAdapter("linear").client` is now `bot.getAdapter("linear").linearClient` (returns `LinearClient`).

  The previous `.client` getter is kept as a deprecated alias on all three adapters, so existing code continues to work without changes.

- c46fdb6: Add support for external `installationProvider` and Enterprise Grid org-wide installs.

  - New optional `installationProvider` config: `{ getInstallation(installationId, isEnterpriseInstall) => Promise<SlackInstallation | null> }`. When set, the adapter resolves bot tokens for incoming events, slash commands, and interactive payloads through the provider instead of the internal `StateAdapter` — useful for hosted token-management systems (e.g. Vercel Connect). The provider is read-only; OAuth callback writes (`setInstallation`, `handleOAuthCallback`) and the `getInstallation`/`deleteInstallation` public methods continue to use internal state, so callers using a provider should manage their own writes.
  - Enterprise Grid org-wide installs (`is_enterprise_install: true`) are now keyed on `enterprise_id` instead of `team_id` across event_callback, slash command, and interactive payload paths. Multi-workspace deployments using the internal `StateAdapter` for org-wide installs must repopulate installations under the `enterprise_id` key — previously, org-wide events would fall through to a `team_id` lookup that did not match what the OAuth flow had stored.

- fdebde7: feat(slack): expose direct `WebClient` access via `adapter.client`

  `bot.getAdapter("slack").client` now returns a typed `WebClient` from
  `@slack/web-api`, matching the existing pattern on the Linear and GitHub
  adapters. The returned client is bound to the bot token for the current
  request context (multi-workspace) or the configured default token
  (single-workspace). Use it for any Web API call not covered by the SDK's
  high-level methods, e.g. `adapter.client.pins.add(...)` or
  `adapter.client.usergroups.list(...)`.

  Resolution order:

  1. The token from the current `requestContext` — set during webhook
     handling, or by `adapter.withBotToken(token, fn)`.
  2. The default `botToken`, when configured as a static string or a
     synchronous resolver function.

  Throws `AuthenticationError` outside of any context in multi-workspace
  mode, or when `botToken` is configured as an async resolver function.
  For async tokens, await the token first and bind it explicitly with
  `adapter.withBotToken(token, () => adapter.client...)`.

  Also fixes `createSlackAdapter()` silently dropping the `apiUrl`
  config field.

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

- 0f0c203: fix(slack): prefer `webhookVerifier` over `signingSecret` and `SLACK_SIGNING_SECRET`

  When a `webhookVerifier` is configured, it now takes precedence over both the
  `signingSecret` config field and the `SLACK_SIGNING_SECRET` env var. Previously,
  a configured `signingSecret` (or env var) would shadow the verifier.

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

- 3546b3f: use Slack's native `markdown_text` field for outgoing markdown messages

  Slack now natively renders markdown via the `markdown_text` parameter on
  `chat.postMessage`, `chat.postEphemeral`, `chat.update`, and
  `chat.scheduleMessage`. The adapter passes markdown through directly instead
  of converting to mrkdwn, so tables, headings, fenced code blocks, blockquotes,
  and other rich formatting now render natively in Slack.

  - Tables are rendered by Slack natively (no more ASCII-table fallback or
    Block Kit `table` block fabrication).
  - Plain `string` and `{ raw }` messages still go to the `text` field so
    literal `*` / `_` characters are preserved.
  - `markdown_text` has a 12,000 character limit (vs. ~40,000 for `text`).
  - The deprecated `SlackMarkdownConverter` alias has been removed; use
    `SlackFormatConverter` instead.
  - `renderFormatted(ast)` now returns standard markdown instead of mrkdwn.
  - Incoming `message` events are unchanged — they still arrive as mrkdwn
    and are parsed as before.

### Patch Changes

- 9824d33: Security fixes for HIGH-severity findings:

  - **adapter-slack**: Replace timing-unsafe `!==` with `crypto.timingSafeEqual` when validating the `x-slack-socket-token` header on forwarded socket-mode events.
  - **adapter-github**: In multi-tenant App mode, eagerly auto-detect the bot user ID on the first installation client / first webhook so `isMe` checks work and self-reply loops are prevented. Falls back to `apps.getAuthenticated` + `users.getByUsername` when `users.getAuthenticated` is unavailable for installation tokens.
  - **adapter-linear**: Add optional `encryptionKey` config (or `LINEAR_ENCRYPTION_KEY` env var) that AES-256-GCM-encrypts `accessToken` and `refreshToken` at rest in the state store. Tolerates plaintext records for zero-downtime rollout.
  - **adapter-gchat**: Fail-closed by default — the constructor now throws `ValidationError` if neither `googleChatProjectNumber` nor `pubsubAudience` is configured. To accept unverified webhooks (development only), set the new `disableSignatureVerification: true` flag (or `GOOGLE_CHAT_DISABLE_SIGNATURE_VERIFICATION=true`). Mirrors the Slack adapter's signing-secret requirement.
  - **adapter-shared**: New `decodeKey` / `encryptToken` / `decryptToken` / `isEncryptedTokenData` utilities (AES-256-GCM, hex or base64 32-byte keys), shared by Slack and Linear.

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
- 70281dc: add initialOption and option_groups support for ExternalSelect
- 2531e9c: Add dynamic `botToken` resolver and custom `webhookVerifier` to Slack adapter config. `botToken` now accepts `string | (() => string | Promise<string>)` so apps can rotate or lazily fetch tokens — the function is invoked per API call. `webhookVerifier: (request: Request) => string | Promise<string>` is used in place of `signingSecret` when set (and `signingSecret` is not provided), letting hosts verify incoming requests with their own logic and return the verified body text; the adapter responds 401 if the verifier throws.
- 7e90d9c: Add Socket Mode support for environments behind firewalls that can't expose public HTTP endpoints, and add `{ action: "clear" }` modal response to close the entire modal view stack
- a179b29: Implement external_select block kit for Slack

### Patch Changes

- 1e7c551: restore attachment fetchData after queue/debounce serialization
- 53c6b68: Fix DM messages failing with `invalid_thread_ts` by guarding Slack API calls with `threadTs || undefined`
- ded6f78: enrich link previews with title, description, and image from Slack unfurl attachments
- c26ee6c: Fix `@mention` rewrite regex so email addresses (e.g. `user@example.com`) and `<mailto:…>` links are no longer mangled into broken Slack user mentions. The lookbehind now excludes any word character before `@`, which also means mentions immediately following a word character (e.g. `prefix@user`) are no longer rewritten — a bare `@user` still converts as before.
- 0f8b2b1: Fix self-mention detection in multi-workspace installs by using the request-scoped bot user ID instead of the adapter-level default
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

- 8955e71: Patches bug with conversion of markdown tables to Slack table blocks
- Updated dependencies [2235c16]
- Updated dependencies [ddb084b]
  - chat@4.26.0
  - @chat-adapter/shared@4.26.0

## 4.25.0

### Patch Changes

- 1856198: Fix Slack OAuth callbacks by allowing `redirectUri` to be passed explicitly during the token exchange while preserving the callback query param as a backward-compatible fallback.
- 2700ce8: Allow Slack native streaming to send markdown tables without wrapping them in code fences, while preserving the previous append-only table fallback for other consumers.
- Updated dependencies [2700ce8]
  - chat@4.25.0
  - @chat-adapter/shared@4.25.0

## 4.24.0

### Patch Changes

- 8d89274: fix: disable source maps in published packages
- e8dbef2: Fix empty table cells causing `invalid_blocks` error from Slack API. Empty cells now fall back to a single space to satisfy the Block Kit requirement that cell text must be more than 0 characters.
- Updated dependencies [8d89274]
- Updated dependencies [4f5d200]
- Updated dependencies [27b34e1]
  - @chat-adapter/shared@4.24.0
  - chat@4.24.0

## 4.23.0

### Minor Changes

- 4166e09: Add `channelVisibility` enum to distinguish private, workspace, external, and unknown channel scopes. Implements `getChannelVisibility()` on the Adapter interface and Slack adapter, replacing the previous `isExternalChannel` boolean.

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

- Updated dependencies [e45a67f]
- Updated dependencies [13ba1c7]
- Updated dependencies [95fd8ce]
  - chat@4.21.0
  - @chat-adapter/shared@4.21.0

## 4.20.2

### Patch Changes

- f612b44: Fix duplicate mention resolution by using the replace callback offset instead of indexOf. Invalidate user cache on Slack user_change events so display name updates are picked up immediately.
  - chat@4.20.2
  - @chat-adapter/shared@4.20.2

## 4.20.1

### Patch Changes

- e206371: new toAiMessages API for history-to-AI-SDK transformation. And introduces LinkPreview object on Message
- 97be8a9: Automatically resolve slack channel names
- Updated dependencies [e206371]
- Updated dependencies [8d88b8c]
  - chat@4.20.1
  - @chat-adapter/shared@4.20.1

## 4.20.0

### Patch Changes

- chat@4.20.0
- @chat-adapter/shared@4.20.0

## 4.19.0

### Minor Changes

- 5b41f08: Add `thread.schedule()` and `ScheduledMessage` type for scheduling messages to be sent at a future time. Slack adapter implements scheduling via `chat.scheduleMessage` API with `cancel()` support.

### Patch Changes

- 736880a: Resolve parent `thread_ts` for reaction events on threaded replies so `onReaction` gets the correct thread ID
- c4b0e69: Tighten Adapter & StateAdapter interfaces: make `channelIdFromThreadId` required, make `EphemeralMessage` generic over `TRawMessage`, add `satisfies Adapter` to mock adapter, migrate remaining adapters to shared error types
- Updated dependencies [eb49b2a]
- Updated dependencies [5b41f08]
- Updated dependencies [c4b0e69]
  - chat@4.19.0
  - @chat-adapter/shared@4.19.0

## 4.18.0

### Patch Changes

- a3cfc1a: AI SDK6 compat fixes and support for native slack tables
- Updated dependencies [a3cfc1a]
  - chat@4.18.0
  - @chat-adapter/shared@4.18.0

## 4.17.0

### Patch Changes

- 10b0e6b: fix: Slack silently drops file_share messages, blocking file uploads from reaching processMessage
- d3db36e: fix: Slack postMessage hasText check causes no_text error for file-only posts
- Updated dependencies [cc65dc3]
  - chat@4.17.0
  - @chat-adapter/shared@4.17.0

## 4.16.1

### Patch Changes

- f0dfa4d: Fix nested list rendering in Markdown-to-platform converters

  All adapters (Slack, Discord, Teams, Google Chat) were flattening nested
  lists during `fromAst()` conversion, causing child items to be concatenated
  directly onto the parent item without any indentation or newline separation.

  The `nodeToX()` list handler now accepts a `depth` parameter and uses it to
  produce platform-appropriate indentation (`"  ".repeat(depth)`) for nested
  lists. Each list item's children are processed in order: paragraph content
  is prefixed with the bullet/number at the correct indent level, and nested
  list nodes are rendered recursively at `depth + 1`.

- f27c89b: Improve StreamChunk type safety with discriminated union and fix url_verification security bypass
- Updated dependencies [130e780]
- Updated dependencies [ff954f9]
- Updated dependencies [f27c89b]
  - chat@4.16.1
  - @chat-adapter/shared@4.16.1

## 4.16.0

### Minor Changes

- 02e7ef6: Implements table markdown rendering, and fully streaming markdown rendering including for Slack which has native streaming. Overhauls adapters to have better fallback-render behavior
- f0c7050: add onMemberJoinedChannel on slack adapter

### Patch Changes

- Updated dependencies [02e7ef6]
- Updated dependencies [9522b04]
- Updated dependencies [f5a75c9]
- Updated dependencies [f0c7050]
- Updated dependencies [73de82d]
  - @chat-adapter/shared@4.16.0
  - chat@4.16.0

## 4.15.0

### Minor Changes

- 5b3090a: Add CardLink element

### Patch Changes

- f0cfcfa: Can now attach multiple files to the same Slack message, as opposed to breaking by file.
- Updated dependencies [0f85031]
- Updated dependencies [5b3090a]
  - chat@4.15.0
  - @chat-adapter/shared@4.15.0

## 4.14.0

### Minor Changes

- ef6f370: Add custom installation key prefix support for slack installations
- 90dc325: Add typing indicators for Slack adapter using Slack assistants API

### Patch Changes

- Updated dependencies [90dc325]
  - chat@4.14.0
  - @chat-adapter/shared@4.14.0

## 4.13.4

### Patch Changes

- f266dcf: Automatically load from env vars
- Updated dependencies [716ce2a]
  - chat@4.13.4
  - @chat-adapter/shared@4.13.4

## 4.13.3

### Patch Changes

- Updated dependencies [ce33270]
  - chat@4.13.3
  - @chat-adapter/shared@4.13.3

## 4.13.2

### Patch Changes

- Updated dependencies [7d00feb]
  - chat@4.13.2
  - @chat-adapter/shared@4.13.2

## 4.13.1

### Patch Changes

- 09cdfa3: fix(slack,gchat): convert **bold** to _bold_ in Card text blocks

  CardText content with standard Markdown bold was rendering literally in Slack and Google Chat. Both platforms use single asterisk for bold. Added markdownToMrkdwn conversion in convertTextToBlock and field converters.

  - chat@4.13.1
  - @chat-adapter/shared@4.13.1

## 4.13.0

### Minor Changes

- f371c0d: feat(slack): full Slack Assistants API support

  - Route `assistant_thread_started` and `assistant_thread_context_changed` events
  - Add `onAssistantThreadStarted` and `onAssistantContextChanged` handler registration
  - Add `setSuggestedPrompts`, `setAssistantStatus`, `setAssistantTitle` methods on Slack adapter
  - Extend `stream()` to accept `stopBlocks` for Block Kit on stream finalization
  - Bump `@slack/web-api` to `^7.11.0` for `chatStream` support
  - Export all new types

### Patch Changes

- Updated dependencies [f371c0d]
  - chat@4.13.0
  - @chat-adapter/shared@4.13.0

## 4.12.0

### Minor Changes

- 8c50252: Adding support for slash commands.

### Patch Changes

- Updated dependencies [8c50252]
  - chat@4.12.0
  - @chat-adapter/shared@4.12.0

## 4.11.0

### Minor Changes

- 417374b: Adding inline Select components and Radio buttons to cards

### Patch Changes

- Updated dependencies [417374b]
  - chat@4.11.0
  - @chat-adapter/shared@4.11.0

## 4.10.1

### Patch Changes

- c99b183: Added support for creating modals from ephemeral messages.
- Updated dependencies [c99b183]
  - chat@4.10.1
  - @chat-adapter/shared@4.10.1

## 4.10.0

### Minor Changes

- c7d51cb: Added support for passing arbitrary metadata through the modal lifecycle via a new privateMetadata field.

### Patch Changes

- Updated dependencies [c7d51cb]
  - chat@4.10.0
  - @chat-adapter/shared@4.10.0

## 4.9.1

### Patch Changes

- Updated dependencies [18ce1d0]
  - @chat-adapter/shared@4.9.1
  - chat@4.9.1

## 4.9.0

### Minor Changes

- 8979049: Add multi-workspace support. A single Slack adapter instance can now serve multiple workspaces by resolving bot tokens per-request via AsyncLocalStorage. Includes OAuth V2 flow handling, installation management (set/get/delete), optional AES-256-GCM token encryption at rest, and a withBotToken helper for out-of-webhook contexts

### Patch Changes

- chat@4.9.0
- @chat-adapter/shared@4.9.0

## 4.8.0

### Patch Changes

- ba2a9ca: Fix double-wrapping of Slack mentions when input already contains `<@user>` format
- Updated dependencies [cca9867]
  - chat@4.8.0
  - @chat-adapter/shared@4.8.0

## 4.7.2

### Patch Changes

- efaa916: Allow streaming when images attached on thread start
  - chat@4.7.2
  - @chat-adapter/shared@4.7.2

## 4.7.1

### Patch Changes

- 160f1f7: Fetch relatedMessage separately from the event thread.
- Updated dependencies [160f1f7]
  - chat@4.7.1
  - @chat-adapter/shared@4.7.1

## 4.7.0

### Minor Changes

- a13f43e: Add relatedThread and relatedMessage to modal events.

### Patch Changes

- Updated dependencies [a13f43e]
  - chat@4.7.0
  - @chat-adapter/shared@4.7.0

## 4.6.0

### Minor Changes

- 68e3f74: Add <LinkButton> component

### Patch Changes

- Updated dependencies [68e3f74]
  - chat@4.6.0
  - @chat-adapter/shared@4.6.0

## 4.5.0

### Minor Changes

- efa6b36: add postEphemeral() for ephemeral messages

### Patch Changes

- Updated dependencies [efa6b36]
  - chat@4.5.0
  - @chat-adapter/shared@4.5.0

## 4.4.1

### Patch Changes

- b5826c2: Adding private metadata field to `onModalClose` events.
- 9e8f9e7: Serde support
- Updated dependencies [1882732]
- Updated dependencies [b5826c2]
- Updated dependencies [9e8f9e7]
  - chat@4.4.1
  - @chat-adapter/shared@4.4.1

## 4.4.0

### Minor Changes

- 8ca6371: Add support for modals, modal events, text inputs and selectors.

### Patch Changes

- Updated dependencies [8ca6371]
  - chat@4.4.0
  - @chat-adapter/shared@4.4.0

## 4.3.0

### Minor Changes

- 498eb04: Discord support

### Patch Changes

- d80ea3f: Refactor
- Updated dependencies [498eb04]
- Updated dependencies [d80ea3f]
  - @chat-adapter/shared@4.3.0
  - chat@4.3.0

## 4.2.0

### Minor Changes

- 0b5197a: Fixed and tested fetchMessages and allMessages

### Patch Changes

- Updated dependencies [0b5197a]
  - chat@4.2.0

## 4.1.0

### Minor Changes

- 9b95317: Native streaming support

### Patch Changes

- Updated dependencies [9b95317]
  - chat@4.1.0

## 4.0.2

### Patch Changes

- chat@4.0.2

## 4.0.1

### Patch Changes

- b27ea10: READMEs
- Updated dependencies [b27ea10]
  - chat@4.0.1
