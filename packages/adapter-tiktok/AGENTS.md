# TikTok Business comments

Follow the repository's `AGENTS.md`. This adapter uses the TikTok Accounts API for organic posts, not the ads or research APIs.

- Verify the delivery timestamp and original request bytes before parsing `comment.update`. The nested JSON can contain unquoted 64-bit IDs. Keep those IDs as decimal strings in messages and state.
- Scope threads to the authorized account, video, and root comment. The account's `open_id` identifies the webhook destination, not the comment author.
- Resolve the access token per API request. TikTok issues 24-hour access tokens. Never log tokens, signatures, or comment text.
- Keep public replies within 1,200 characters. Don't split one response into multiple public comments.
- Use sanitized fixtures and mocked HTTP responses. Never post to TikTok from tests. Run `pnpm --filter @chat-adapter/tiktok test` and the integration fixture tests after changing webhook routing.
