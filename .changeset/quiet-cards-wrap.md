---
"@chat-adapter/shared": patch
---

Keep UTF-16 surrogate pairs intact when shortening card text and return an empty string when the ellipsis doesn't fit. Replace CRLF, CR, and LF line breaks with a space each so Markdown table headers and cells stay on one line.
