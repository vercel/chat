---
"@chat-adapter/slack": patch
---

Throw `AdapterRateLimitError` when the Slack `WebClient` rejects a 429 response with `rejectRateLimitedCalls` enabled, and include Slack's `Retry-After` delay as `retryAfter` on rate limit errors. Cancelling a scheduled message reports rate limits the same way. Code that caught the client's `slack_webapi_rate_limited_error` from these adapter methods now receives `RATE_LIMITED`.
