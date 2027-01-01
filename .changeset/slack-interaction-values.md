---
"chat": patch
"@chat-adapter/slack": patch
---

Preserve explicit `LinkButton` IDs in React cards. Slack date picker actions and parsed form fields now expose the selected date in `value`. The standalone Slack API client now reports the method and HTTP status in `SlackApiError` even when the error body isn't JSON.
