---
"@chat-adapter/slack": patch
---

`inputRequestToSlackBlocks` now keeps option descriptions in select menus and radio groups. It splits buttons across actions blocks so choices after the first 25 stay in the same message. If the buttons exceed Slack's 50-block message limit, it throws `SlackBlockError` instead of dropping choices.
