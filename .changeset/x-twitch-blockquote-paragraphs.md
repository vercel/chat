---
"@chat-adapter/x": patch
"@chat-adapter/twitch": patch
---

Keep the paragraphs of a Markdown block quote apart in the X and Twitch converters. Neither converter handled block quotes, so the base fallback joined the quoted blocks with nothing between them and `> First.\n>\n> Second.` came out as `First.Second.`. Now X separates the quoted blocks with a blank line, the same as unquoted paragraphs, and Twitch separates them with a space. A footnote definition with several paragraphs is separated the same way. Quote children that render to nothing are skipped, and a quote built from inline nodes still renders on one line. Images now render as their alt text and URL, the way links do, instead of being dropped. An image inside a link renders as its alt text followed by the link's URL. X also skips a top-level block that renders to nothing, such as an empty quote, and drops blank lines from the start and end of a code block, so neither leaves extra blank lines in a post. Inside a list item, X now indents every line of a multi-line block, such as a line break, a quote with several paragraphs, a code block or a table, to the item's content column instead of only the first line.
