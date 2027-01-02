---
"@chat-adapter/linear": minor
---

Call `onInstalled` and `onUninstalled` when a workspace installs or revokes a Linear app that uses multi-tenant OAuth. Pass `waitUntil` to `handleOAuthCallback()` so install handlers can finish after the response. If the adapter can't delete revoked credentials, the webhook now returns HTTP 500 so that Linear retries.
