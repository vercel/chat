/**
 * Teams-specific format conversion using AST-based parsing.
 *
 * Teams supports a subset of HTML for formatting:
 * - Bold: <b> or <strong>
 * - Italic: <i> or <em>
 * - Strikethrough: <s> or <strike>
 * - Links: <a href="url">text</a>
 * - Code: <pre> and <code>
 *
 * Teams also accepts standard markdown in most cases.
 */

import { escapeTableCell } from "@chat-adapter/shared";
import {
  type AdapterPostableMessage,
  BaseFormatConverter,
  type Content,
  getNodeChildren,
  isBlockquoteNode,
  isCodeNode,
  isDeleteNode,
  isEmphasisNode,
  isInlineCodeNode,
  isLinkNode,
  isListNode,
  isParagraphNode,
  isStrongNode,
  isTableNode,
  isTextNode,
  type Link,
  type MdastTable,
  parseMarkdown,
  type Root,
  type Text,
  toPlainText,
} from "chat";

const IMAGE_LABEL_PATTERN = /[\\[\]]/g;
const MENTION_PATTERN = /<at>([^<]+)<\/at>/gi;
const BOLD_PATTERN = /<(b|strong)>([^<]+)<\/(b|strong)>/gi;
const ITALIC_PATTERN = /<(i|em)>([^<]+)<\/(i|em)>/gi;
const STRIKE_PATTERN = /<(s|strike)>([^<]+)<\/(s|strike)>/gi;
const CODE_PATTERN = /<code>([^<]+)<\/code>/gi;
const PRE_PATTERN = /<pre>([^<]+)<\/pre>/gi;
const LINK_START_PATTERN = /<a/gi;
const HREF_PATTERN = /href="/gi;
const LINK_END_PATTERN = /<\/a>/iy;
const ENTITY_PATTERN = /&(?:lt|gt|amp|quot|#39);/g;
const PLAIN_TEXT_ENTITY_PATTERN = /&(?:lt|gt|amp|quot|#39|nbsp);/g;
const BLOCK_TAG_PATTERN =
  /^<(?:br\b|\/(?:p|div|li|tr|h[1-6]|blockquote|pre|table|ul|ol)\b)/i;
const EXTRA_NEWLINES_PATTERN = /\n{3,}/g;
const SAFE_FALLBACK_LINK_PATTERN = /^(?:https?:\/\/|mailto:|tel:)\S+$/i;
// Match only at the current tag. A quoted `>` belongs to the attribute,
// but the next `<` always ends the search, even when a quote is missing.
const ANCHOR_TAG_PATTERN = /<a(?=\s)(?:[^<>"']|"[^"<]*"|'[^'<]*')*>/iy;
const ANCHOR_END_PATTERN = /^<\/a>$/i;
// Skip quoted attribute values so a title containing `href="..."` isn't a link.
const ANCHOR_ATTRIBUTE_PATTERN = /\shref="([^"]*)"|"[^"]*"|'[^']*'/gi;
const HREF_PREFIX_LENGTH = 'href="'.length;
const LINK_END_LENGTH = "</a>".length;

const ENTITIES: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": "\u00a0",
};

/**
 * Return a function that finds the next `char` in `value` at or after an
 * index. Repeated calls with nondecreasing indexes scan `value` at most once.
 */
function forwardFinder(value: string, char: string): (from: number) => number {
  let lastFrom = Number.POSITIVE_INFINITY;
  let lastIndex = -1;
  return (from) => {
    if (from < lastFrom || (lastIndex !== -1 && from > lastIndex)) {
      lastFrom = from;
      lastIndex = value.indexOf(char, from);
    }
    return lastIndex;
  };
}

interface ClosedHref {
  /** Index of the closing `"` of the attribute value. */
  quote: number;
  /** Index of `href="`. */
  start: number;
  /** Index of the `>` that ends the opening tag. */
  tagEnd: number;
  /** Index of the `</a>` that ends the link text. */
  textEnd: number;
}

/**
 * Find each `href="` that a link opened before it would complete: a nonempty
 * value, a `>` after the value, then nonempty text up to a `</a>`. Runs in
 * linear time and returns them in order.
 */
function closedHrefs(html: string): ClosedHref[] {
  const nextQuote = forwardFinder(html, '"');
  const nextTagEnd = forwardFinder(html, ">");
  const nextTagStart = forwardFinder(html, "<");
  const hrefs: ClosedHref[] = [];
  for (const match of html.matchAll(HREF_PATTERN)) {
    const valueStart = match.index + HREF_PREFIX_LENGTH;
    const quote = nextQuote(valueStart);
    if (quote <= valueStart) {
      continue;
    }
    const tagEnd = nextTagEnd(quote + 1);
    if (tagEnd === -1) {
      continue;
    }
    const textEnd = nextTagStart(tagEnd + 1);
    if (textEnd <= tagEnd + 1) {
      continue;
    }
    LINK_END_PATTERN.lastIndex = textEnd;
    if (LINK_END_PATTERN.test(html)) {
      hrefs.push({ start: match.index, quote, tagEnd, textEnd });
    }
  }
  return hrefs;
}

interface HtmlLinkMatch {
  end: number;
  start: number;
  text: string;
  url: string;
}

/**
 * Find `<a … href="url" …>text</a>` matches in linear time. For each `<a`,
 * the link uses the last `href="` before the first `>` that completes one.
 * The URL may contain `>`, and the attribute list may contain `<` or other
 * `href=` attributes.
 */
function findHtmlLinks(html: string): HtmlLinkMatch[] {
  const hrefs = closedHrefs(html);
  if (hrefs.length === 0) {
    return [];
  }
  const nextTagEnd = forwardFinder(html, ">");
  const matches: HtmlLinkMatch[] = [];
  let lastEnd = 0;
  let candidates = 0;
  for (const match of html.matchAll(LINK_START_PATTERN)) {
    const start = match.index;
    if (start < lastEnd) {
      continue;
    }
    const tagEnd = nextTagEnd(start + 2);
    if (tagEnd === -1) {
      break;
    }
    while (
      candidates < hrefs.length &&
      hrefs[candidates].start + HREF_PREFIX_LENGTH <= tagEnd
    ) {
      candidates++;
    }
    const href = hrefs[candidates - 1];
    if (!href || href.start < start + 3) {
      continue;
    }
    const url = html.slice(href.start + HREF_PREFIX_LENGTH, href.quote);
    const end = href.textEnd + LINK_END_LENGTH;
    matches.push({
      start,
      end,
      text: html.slice(href.tagEnd + 1, href.textEnd),
      url,
    });
    lastEnd = end;
  }
  return matches;
}

/**
 * Convert `<a … href="url" …>text</a>` to `[text](url)` in linear time.
 */
function replaceLinks(html: string): string {
  const links = findHtmlLinks(html);
  if (links.length === 0) {
    return html;
  }
  let result = "";
  let copied = 0;
  for (const link of links) {
    result += `${html.slice(copied, link.start)}[${link.text}](${link.url})`;
    copied = link.end;
  }
  return result + html.slice(copied);
}

/** Strip tags in one forward pass, optionally retaining anchors and breaks. */
function replaceTags(html: string, mode: "strip" | "fallback"): string {
  let result = "";
  let copied = 0;
  let start = html.indexOf("<");
  while (start !== -1) {
    if (html[start + 1] === ">") {
      start = html.indexOf("<", start + 2);
      continue;
    }
    if (mode === "fallback") {
      ANCHOR_TAG_PATTERN.lastIndex = start;
      const anchor = ANCHOR_TAG_PATTERN.exec(html);
      if (anchor) {
        result += html.slice(copied, start) + fallbackAnchor(anchor[0]);
        copied = ANCHOR_TAG_PATTERN.lastIndex;
        start = html.indexOf("<", copied);
        continue;
      }
    }
    const end = html.indexOf(">", start + 2);
    if (end === -1) {
      break;
    }
    result += html.slice(copied, start);
    if (mode === "fallback") {
      const tag = html.slice(start, end + 1);
      if (ANCHOR_END_PATTERN.test(tag)) {
        result += tag;
      } else if (BLOCK_TAG_PATTERN.test(tag)) {
        result += "\n";
      }
    }
    copied = end + 1;
    start = html.indexOf("<", copied);
  }
  return result + html.slice(copied);
}

/**
 * Convert Teams HTML to the markdown `toAst` parses. Runs in linear time.
 */
function teamsHtmlToMarkdown(teamsText: string): string {
  let markdown = teamsText.replace(MENTION_PATTERN, "@$1");
  markdown = markdown.replace(BOLD_PATTERN, "**$2**");
  markdown = markdown.replace(ITALIC_PATTERN, "_$2_");
  markdown = markdown.replace(STRIKE_PATTERN, "~~$2~~");
  markdown = replaceLinks(markdown);
  markdown = markdown.replace(CODE_PATTERN, "`$1`");
  markdown = markdown.replace(PRE_PATTERN, "```\n$1\n```");
  markdown = replaceTags(markdown, "strip");
  // Decode in a single pass so `&amp;lt;` becomes `&lt;`, not `<`.
  return markdown.replace(ENTITY_PATTERN, (match) => ENTITIES[match] ?? match);
}

/** Pass only the explicit destination to the shared link scan. */
function fallbackAnchor(tag: string): string {
  for (const match of tag.matchAll(ANCHOR_ATTRIBUTE_PATTERN)) {
    if (match[1] !== undefined) {
      return `<a href="${match[1]}">`;
    }
  }
  return "";
}

function decodePlainText(value: string): string {
  return value.replace(
    PLAIN_TEXT_ENTITY_PATTERN,
    (match) => ENTITIES[match] ?? match
  );
}

/**
 * Defer boundary newlines until the next visible segment so they stay
 * outside link labels. Only normalize new input, never accumulated text.
 */
function teamsHtmlFallback(teamsText: string): {
  formatted: Root;
  text: string;
} {
  const html = replaceTags(
    teamsText.replace(MENTION_PATTERN, "@$1"),
    "fallback"
  );
  const children: (Text | Link)[] = [];
  const plain: string[] = [];
  let pendingNewlines = 0;

  function flushText(): void {
    if (plain.length > 0) {
      children.push({ type: "text", value: plain.join("") });
      plain.length = 0;
    }
  }

  function append(segment: string, url?: string): void {
    const value = decodePlainText(replaceTags(segment, "strip")).replace(
      EXTRA_NEWLINES_PATTERN,
      "\n\n"
    );
    let start = 0;
    while (value[start] === "\n") {
      start++;
    }
    pendingNewlines = Math.min(2, pendingNewlines + start);
    if (start === value.length) {
      return;
    }
    if (pendingNewlines && (children.length || plain.length)) {
      plain.push("\n".repeat(pendingNewlines));
    }
    let end = value.length;
    while (value[end - 1] === "\n") {
      end--;
    }
    pendingNewlines = value.length - end;
    const content = value.slice(start, end);
    if (url) {
      flushText();
      children.push({
        type: "link",
        url,
        children: [{ type: "text", value: content }],
      });
    } else {
      plain.push(content);
    }
  }

  let copied = 0;
  for (const link of findHtmlLinks(html)) {
    if (link.start > copied) {
      append(html.slice(copied, link.start));
    }
    const url = decodePlainText(link.url).trim();
    append(
      link.text,
      SAFE_FALLBACK_LINK_PATTERN.test(url) && URL.canParse(url)
        ? url
        : undefined
    );
    copied = link.end;
  }
  append(html.slice(copied));

  flushText();
  if (children.length === 0) {
    children.push({ type: "text", value: "" });
  }
  const formatted: Root = {
    type: "root",
    children: [{ type: "paragraph", children }],
  };
  return { text: toPlainText(formatted), formatted };
}

export class TeamsFormatConverter extends BaseFormatConverter {
  // Messages are sent with textFormat "markdown", where an unindented line
  // ends the list item it belongs to.
  protected override indentListContinuationLines = true;

  /**
   * Render text messages while preserving raw strings.
   */
  override renderPostable(message: AdapterPostableMessage): string {
    if (typeof message === "string") {
      return message;
    }
    if ("raw" in message) {
      return message.raw;
    }
    if ("markdown" in message) {
      return this.fromAst(parseMarkdown(message.markdown));
    }
    if ("ast" in message) {
      return this.fromAst(message.ast);
    }
    return "";
  }

  /**
   * Render an AST to Teams format.
   * Teams accepts standard markdown, so we just stringify cleanly.
   */
  fromAst(ast: Root): string {
    return this.fromAstWithNodeConverter(ast, (node) => this.nodeToTeams(node));
  }

  /**
   * Parse Teams message into an AST.
   * Converts Teams HTML/mentions to standard markdown format.
   */
  toAst(teamsText: string): Root {
    return parseMarkdown(teamsHtmlToMarkdown(teamsText));
  }

  /**
   * Check the budget against the markdown `toAst` passes to the parser, so
   * decoded entities such as `&gt;` count as the blockquote markers they
   * become. The length limit still applies to the text as delivered.
   */
  protected override exceedsIncomingBudget(teamsText: string): boolean {
    return (
      teamsText.length > this.maxIncomingParseLength ||
      super.exceedsIncomingBudget(teamsHtmlToMarkdown(teamsText))
    );
  }

  protected override incomingFallbackText(teamsText: string): string {
    return teamsHtmlFallback(teamsText).text;
  }

  /**
   * Keep link nodes only while `incomingFallbackText` is not overridden. A
   * subclass that overrides it gets its text in a single text node, so the
   * tree never carries content, such as a link destination, that the override
   * removed.
   */
  protected override unparsedIncoming(teamsText: string): {
    formatted: Root;
    text: string;
  } {
    if (
      this.incomingFallbackText ===
      TeamsFormatConverter.prototype.incomingFallbackText
    ) {
      return teamsHtmlFallback(teamsText);
    }
    return super.unparsedIncoming(teamsText);
  }

  private nodeToTeams(node: Content, linkUrl?: string): string {
    // Use type guards for type-safe node handling
    if (isParagraphNode(node)) {
      return getNodeChildren(node)
        .map((child) => this.nodeToTeams(child))
        .join("");
    }

    if (isTextNode(node)) {
      return node.value;
    }

    if (isStrongNode(node)) {
      // Teams supports **text** markdown
      const content = getNodeChildren(node)
        .map((child) => this.nodeToTeams(child, linkUrl))
        .join("");
      return `**${content}**`;
    }

    if (isEmphasisNode(node)) {
      // Teams supports _text_ markdown
      const content = getNodeChildren(node)
        .map((child) => this.nodeToTeams(child, linkUrl))
        .join("");
      return `_${content}_`;
    }

    if (isDeleteNode(node)) {
      // Teams supports ~~text~~ markdown
      const content = getNodeChildren(node)
        .map((child) => this.nodeToTeams(child, linkUrl))
        .join("");
      return `~~${content}~~`;
    }

    if (isInlineCodeNode(node)) {
      return `\`${node.value}\``;
    }

    if (isCodeNode(node)) {
      return `\`\`\`${node.lang || ""}\n${node.value}\n\`\`\``;
    }

    if (node.type === "image") {
      const alt = node.alt?.trim().replace(IMAGE_LABEL_PATTERN, "\\$&");
      if (linkUrl !== undefined || !node.url) {
        return alt || linkUrl || "";
      }
      if (!alt || alt === node.url) {
        return node.url;
      }
      return `[${alt}](${node.url})`;
    }

    if (isLinkNode(node)) {
      const linkText = getNodeChildren(node)
        .map((child) => this.nodeToTeams(child, node.url))
        .join("");
      // Standard markdown link format
      return `[${linkText}](${node.url})`;
    }

    if (isBlockquoteNode(node)) {
      return this.renderBlockquote(node, (child) => this.nodeToTeams(child));
    }

    if (isListNode(node)) {
      return this.renderList(node, 0, (child) => this.nodeToTeams(child));
    }

    if (node.type === "break") {
      return "\n";
    }

    if (node.type === "thematicBreak") {
      return "---";
    }

    if (isTableNode(node)) {
      return this.tableToGfm(node);
    }

    return this.defaultNodeToText(node, (child) => this.nodeToTeams(child));
  }

  /**
   * Render an mdast table node as a GFM markdown table.
   * Teams renders markdown tables natively.
   */
  private tableToGfm(node: MdastTable): string {
    const rows: string[][] = [];
    for (const row of node.children) {
      const cells: string[] = [];
      for (const cell of row.children) {
        const cellContent = getNodeChildren(cell)
          .map((child) => this.nodeToTeams(child))
          .join("");
        cells.push(cellContent);
      }
      rows.push(cells);
    }

    if (rows.length === 0) {
      return "";
    }

    const lines: string[] = [];
    // Header row
    lines.push(`| ${rows[0].map(escapeTableCell).join(" | ")} |`);
    // Separator
    const separators = rows[0].map(() => "---");
    lines.push(`| ${separators.join(" | ")} |`);
    // Data rows
    for (let i = 1; i < rows.length; i++) {
      lines.push(`| ${rows[i].map(escapeTableCell).join(" | ")} |`);
    }
    return lines.join("\n");
  }
}
