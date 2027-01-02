# @chat-adapter/twitch

## 4.50.0

### Patch Changes

- 0833bde: Fix how cards and incoming links render across adapters:
  
  - On GitHub, GitLab, and Linear, a `Divider` in a card `Section` no longer turns the text before it into a heading, and text after a `Table` or `Chart` no longer becomes a table row.
  - Card tables sent as Markdown to GitHub, GitLab, Linear, and Discord include the column alignment set with `align`.
  - Slack fallback text converts emoji placeholders in tables and charts.
  - Links parsed from X and Twitch messages leave out trailing sentence punctuation, so `https://example.com.` links to `https://example.com`.
- ae7cc78: Keep the last word when it fits exactly before the ellipsis in Twitch chat and whispers. Collapse standalone carriage returns into spaces, identify the bot account in `getUser()`, and use `Retry-After` when a 429 response lacks a valid `Ratelimit-Reset` header.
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

### Minor Changes

- f635dbe: Add a Twitch adapter. It reads channel chat through EventSub webhooks, replies with the Helix Chat API as a bot account, deletes messages as a moderator, and sends and receives whispers. The `chat/adapters` catalog and `create-chat-sdk` now include Twitch.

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
