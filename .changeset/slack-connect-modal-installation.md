---
"@chat-adapter/slack": patch
---

On a workspace install, modal submissions and closes now run under the workspace named in `view.app_installed_team_id` when it differs from the payload's `team`, as it can for a modal opened from a Slack Connect channel. When that workspace has no installation, the adapter uses `team` as before. When the lookup fails, it doesn't run the handler. Org-wide installs still resolve by enterprise ID.
