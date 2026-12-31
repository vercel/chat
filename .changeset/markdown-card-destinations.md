---
"@chat-adapter/github": patch
"@chat-adapter/gitlab": patch
---

Keep the full URL in card links, link buttons, and images. GitHub no longer cuts off links at an unmatched closing parenthesis. GitLab now encodes Unicode whitespace as UTF-8. Both adapters preserve trailing backslashes and literal character references such as `&copy;` in URLs.
