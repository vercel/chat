---
"@chat-adapter/shared": patch
"@chat-adapter/github": patch
"@chat-adapter/gitlab": patch
"@chat-adapter/linear": patch
"@chat-adapter/slack": patch
"@chat-adapter/discord": patch
"@chat-adapter/x": patch
"@chat-adapter/twitch": patch
---

Fix how cards and incoming links render across adapters:

- On GitHub, GitLab, and Linear, a `Divider` in a card `Section` no longer turns the text before it into a heading, and text after a `Table` or `Chart` no longer becomes a table row.
- Card tables sent as Markdown to GitHub, GitLab, Linear, and Discord include the column alignment set with `align`.
- Slack fallback text converts emoji placeholders in tables and charts.
- Links parsed from X and Twitch messages leave out trailing sentence punctuation, so `https://example.com.` links to `https://example.com`.
