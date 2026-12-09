import {
  BaseFormatConverter,
  type CardElement,
  type Content,
  getNodeChildren,
  getNodeValue,
  isBlockquoteNode,
  isCodeNode,
  isLinkNode,
  isListNode,
  isTableNode,
  isTextNode,
  link,
  paragraph,
  type Root,
  root,
  text,
} from "chat";
import { cardToTwitchText } from "./cards";
import { tableToTwitchText } from "./table";

const URL_PATTERN = /https?:\/\/[^\s<>"')\]]+/g;
const LINE_BREAKS = /\s*\n+\s*/g;
// Inline nodes that render text. html is left out: parsed markdown only puts
// it in a container as a block.
const INLINE_NODE_TYPES = new Set([
  "delete",
  "emphasis",
  "image",
  "imageReference",
  "inlineCode",
  "link",
  "linkReference",
  "strong",
  "text",
]);

/**
 * Format converter for Twitch chat.
 *
 * Twitch chat renders plain, single-line text. Inbound text is parsed as plain
 * text (never as markdown: emote names and `*action*` text would misparse)
 * with URLs promoted to link nodes. Outbound ASTs are flattened to plain text,
 * and line breaks collapse to spaces because chat messages are one line.
 */
export class TwitchFormatConverter extends BaseFormatConverter {
  toAst(platformText: string): Root {
    if (!platformText) {
      return root([]);
    }
    return root([paragraph(splitLinks(platformText))]);
  }

  fromAst(ast: Root): string {
    return toSingleLine(
      this.fromAstWithNodeConverter(ast, (node) => this.nodeToText(node))
    );
  }

  protected override cardToFallbackText(card: CardElement): string {
    return cardToTwitchText(card);
  }

  protected nodeToText(node: Content, inLink = false): string {
    if (isTextNode(node)) {
      return getNodeValue(node);
    }
    if (isLinkNode(node)) {
      const label = getNodeChildren(node)
        .map((child) => this.nodeToText(child, true))
        .join("");
      return withUrl(label, node.url);
    }
    if (node.type === "image") {
      const alt = node.alt ?? "";
      return inLink ? alt : withUrl(alt, node.url);
    }
    if (node.type === "imageReference") {
      return node.alt ?? "";
    }
    if (isCodeNode(node)) {
      return getNodeValue(node);
    }
    if (isListNode(node)) {
      return this.renderList(node, 0, (child) => this.nodeToText(child), "•");
    }
    if (isBlockquoteNode(node) || node.type === "footnoteDefinition") {
      const children = getNodeChildren(node);
      // A container built by hand can hold inline nodes, which are not blocks
      const separator = children.some((child) =>
        INLINE_NODE_TYPES.has(child.type)
      )
        ? ""
        : "\n\n";
      return children.map((child) => this.nodeToText(child)).join(separator);
    }
    if (isTableNode(node)) {
      const [headerRow, ...bodyRows] = getNodeChildren(node);
      return tableToTwitchText(
        headerRow ? this.rowToCells(headerRow) : [],
        bodyRows.map((row) => this.rowToCells(row))
      );
    }
    if (node.type === "break") {
      return "\n";
    }
    if (node.type === "thematicBreak") {
      return "";
    }
    return this.defaultNodeToText(node, (child) =>
      this.nodeToText(child, inLink)
    );
  }

  private rowToCells(row: Content): string[] {
    return getNodeChildren(row).map((cell) =>
      getNodeChildren(cell)
        .map((child) => this.nodeToText(child))
        .join("")
    );
  }
}

/** Collapse line breaks (and the whitespace around them) to single spaces. */
export function toSingleLine(value: string): string {
  return value.replace(LINE_BREAKS, " ").trim();
}

function withUrl(label: string, url: string): string {
  return label && label !== url ? `${label} (${url})` : url;
}

function splitLinks(block: string): Content[] {
  const children: Content[] = [];
  let lastIndex = 0;
  for (const match of block.matchAll(URL_PATTERN)) {
    if (match.index > lastIndex) {
      children.push(text(block.slice(lastIndex, match.index)));
    }
    children.push(link(match[0], [text(match[0])]));
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < block.length) {
    children.push(text(block.slice(lastIndex)));
  }
  return children;
}
