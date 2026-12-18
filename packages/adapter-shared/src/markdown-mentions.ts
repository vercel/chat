import type { Content, Root } from "chat";

const REGEX_SPECIAL_PATTERN = /[.*+?^${}()|[\]\\]/g;
const INLINE_PARENT_TYPES = new Set([
  "paragraph",
  "heading",
  "emphasis",
  "strong",
  "delete",
  "link",
  "linkReference",
  "tableCell",
]);

/**
 * Match a username or user ID in Markdown text outside code, block quotes,
 * and raw HTML. Keep the same token boundaries as Chat's text fallback.
 */
export function markdownMentionsUser(
  ast: Root,
  userName: string,
  userId?: string
): boolean {
  const text = mentionableText(ast);
  return [userName, userId].some((name) => {
    if (!name) {
      return false;
    }
    const pattern = new RegExp(
      `(?<!\\w)@${name.replace(REGEX_SPECIAL_PATTERN, "\\$&")}(?![\\w-])`,
      "i"
    );
    return pattern.test(text);
  });
}

function mentionableText(node: Content | Root): string {
  // Excluded and opaque nodes still separate their neighbors, so
  // `x<br>@bot` or a hard line break before `@bot` still reads as a mention.
  if (
    node.type === "code" ||
    node.type === "inlineCode" ||
    node.type === "blockquote" ||
    node.type === "html"
  ) {
    return " ";
  }
  if (node.type === "break") {
    return "\n";
  }
  if (node.type === "text") {
    return node.value;
  }
  if (!("children" in node)) {
    return " ";
  }
  const separator = INLINE_PARENT_TYPES.has(node.type) ? "" : "\n";
  return node.children.map(mentionableText).join(separator);
}
