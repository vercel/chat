# @chat-adapter/shared

> npm package: [`@chat-adapter/shared`](https://www.npmjs.com/package/@chat-adapter/shared)

[![Agent Stack](https://img.shields.io/badge/Agent%20Stack-000?style=flat-square&logo=vercel&logoColor=FFF&labelColor=000&color=000)](https://vercel.com/kb/agent-stack)
[![MIT License](https://img.shields.io/badge/License-MIT-000?style=flat-square&logo=opensourceinitiative&logoColor=white&labelColor=000&color=000)](../../LICENSE)

Shared utilities for [Chat SDK](https://chat-sdk.dev) adapters. Provides common helpers used across adapter implementations.

Documentation: [chat-sdk.dev/docs/contributing/building](https://chat-sdk.dev/docs/contributing/building) · Guides: [vercel.com/kb/chat-sdk](https://vercel.com/kb/chat-sdk)

## Installation

```bash
pnpm add @chat-adapter/shared
```

## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

```bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
```

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.

## Utilities

### Adapter helpers

- `collectStreamText(chunks)` - collect strings and `markdown_text` chunks in order, ignoring reasoning and status updates
- `PlainTextFormatConverter` - extend this class to parse bare URLs and render links as plain text
- `extractCard(message)` - extract a `CardElement` from an `AdapterPostableMessage`
- `extractFiles(message)` - extract `FileUpload[]` from an `AdapterPostableMessage`
- `extractPostableAttachments(message)` - extract `Attachment[]` from an `AdapterPostableMessage`

### Buffer conversion

- `toBuffer(input, { platform })` - convert a `Buffer`, `Blob`, or `ArrayBuffer` to a `Buffer`. Unsupported input throws `ValidationError` unless you pass `throwOnUnsupported: false`, which returns `null`.
- `toBufferSync(input, { platform })` - convert a `Buffer` or `ArrayBuffer` synchronously
- `bufferToDataUri(buffer, mimeType)` - convert a Buffer to a data URI string

### Card conversion

- `cardToMarkdown(card, escapeUrl?)` - render Markdown with GFM tables. Supply a function to escape link and image destinations.
- `cardToFallbackText(card)` - render a `CardElement` as plain text for platforms that don't support cards
- `createEmojiConverter(platform)` - create a function that converts emoji placeholders to platform format
- `mapButtonStyle(style)` - map generic button styles to platform-specific variants
- `renderGfmTable(table)` - render a GitHub Flavored Markdown table
- `escapeTableCell(text)` - escape pipe characters in table cells
- `findCardActions(children)` - find the first actions element, searching nested sections
- `truncateWithEllipsis(text, maxLength)` - cut text to a length limit and end it with `…`

### Callback data

- `encodeCallbackData(actionId, value?)` - encode a button or quick-reply payload as `chat:{json}`
- `decodeCallbackData(data, fallbackActionId)` - decode it, passing legacy and third-party payloads through unchanged
- `isChatCallbackData(data)` - check for the `chat:` prefix

These are also exported from `@chat-adapter/shared/callback-data`, which has no dependencies, for runtime-light entry points such as webhook parsers.

### Message history

For platforms whose API cannot list past messages, such as Messenger and Instagram:

- `MessageStore` - a per-thread message store that keeps the newest `maxMessagesPerThread` messages of each thread (100 by default) and stays within `maxWeight` estimated bytes across all threads (about 64 MB by default), removing the oldest messages of the largest threads first
- `estimateMessageWeight(message)` - the size estimate `MessageStore` uses, based on the message's text and the node count of its `formatted` tree
- `upsertMessage(messages, message, compare?)` - insert or replace a message by ID in a list that is already sorted, keeping it sorted
- `paginateMessages(messages, options)` - page a sorted list with message-ID cursors
- `compareMessagesByTime(a, b, sequence?)` and `messageSequence(id)` - the default sort order: send time, then the trailing `:{n}` in the message ID

### Meta platforms

Used by `@chat-adapter/messenger`, `@chat-adapter/instagram`, and `@chat-adapter/whatsapp`:

- `verifyMetaWebhookChallenge(params, verifyToken)` - check the query parameters of a webhook subscription request and return the challenge, or `null`
- `verifyMetaSignature(body, signature, appSecret)` - verify the `X-Hub-Signature-256` header in constant time
- `throwMetaGraphApiError(options)` - map a failed Graph API response onto the shared error classes

For Instagram and Messenger, `extractMetaTemplateButtons(actions)` converts the first three supported actions to `MetaTemplateButton` objects. Use `MetaTemplatePayload` for a generic or button template.

### HTTP headers

- `parseRetryAfter(header)` - read a `Retry-After` header, given as seconds or as an HTTP date, and return the seconds to wait or `undefined`

### Token encryption

AES-256-GCM helpers for encrypting OAuth tokens at rest before writing them to a state adapter. Used by `@chat-adapter/slack` and `@chat-adapter/linear`; available to any adapter that persists credentials.

- `encryptToken(plaintext, key)` - encrypt a string and return an `EncryptedTokenData` envelope (random 12-byte IV per call)
- `decryptToken(data, key)` - decrypt an envelope back to the original string
- `decodeKey(encoded)` - decode a hex-64 or base64-44 encoded 32-byte key; throws on wrong length
- `isEncryptedTokenData(value)` - type guard for distinguishing envelopes from legacy plaintext records
- `EncryptedTokenData` - the envelope type (`{ data, iv, tag }`, all base64)

### Error classes

Standardized errors for adapter implementations:

- `AdapterError` - base error class
- `AdapterRateLimitError` - platform rate limit (includes `retryAfter`)
- `AuthenticationError` - expired or invalid tokens
- `NetworkError` - connection failures
- `PermissionError` - missing scopes or permissions
- `ResourceNotFoundError` - missing channel/thread/message
- `ValidationError` - invalid config or input

## AI Coding Agents

If you use an AI coding agent such as OpenAI Codex, Claude Code, or Cursor, install the Chat SDK skill so it knows the SDK APIs, adapter patterns, and project conventions before writing code.

```bash
npx skills add vercel/chat
```

The skill references bundled documentation in `node_modules/chat/docs`, plus adapter guides and starter templates in the published package.

You can also install the [Vercel Plugin](https://vercel.com/docs/agent-resources/vercel-plugin) for a broader agent toolkit — it includes the Chat SDK skill alongside specialist agents, agent slash commands, and more:

```bash
npx plugins add vercel/vercel-plugin
```

The plugin is optional; the skill alone is enough to build with Chat SDK.

For agent-readable documentation, see [chat-sdk.dev/llms.txt](https://chat-sdk.dev/llms.txt) (page index) or [chat-sdk.dev/llms-full.txt](https://chat-sdk.dev/llms-full.txt) (full text).

## License

MIT
