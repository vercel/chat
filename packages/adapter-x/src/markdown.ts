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
  tableToAscii,
  text,
} from "chat";
import { cardToXText } from "./cards";

const URL_PATTERN = /https?:\/\/[^\s<>"')\]]+/g;
const BLOCK_SEPARATOR = /\n{2,}/;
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
 * Format converter for X.
 *
 * X renders plain text only, so inbound post/DM text is parsed as plain text
 * (never as markdown: `#topic` hashtags and `*emphasis*` would misparse) with
 * URLs promoted to link nodes, and outbound ASTs are flattened to readable
 * plain text.
 */
export class XFormatConverter extends BaseFormatConverter {
  // X is plain text, so an unindented continuation line reads as outside the item
  protected override indentListContinuationLines = true;

  toAst(platformText: string): Root {
    const blocks = platformText.split(BLOCK_SEPARATOR);
    const paragraphs = blocks
      .filter((block) => block.length > 0)
      .map((block) => paragraph(splitLinks(block)));
    return root(paragraphs);
  }

  fromAst(ast: Root): string {
    return joinBlocks(
      ast.children.map((node) => this.nodeToText(node as Content))
    );
  }

  protected override cardToFallbackText(card: CardElement): string {
    return cardToXText(card);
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
      return trimBlankLines(getNodeValue(node));
    }
    if (isListNode(node)) {
      return this.renderList(node, 0, (child) => this.nodeToText(child), "•");
    }
    if (isBlockquoteNode(node) || node.type === "footnoteDefinition") {
      const children = getNodeChildren(node);
      const blocks = children.map((child) => this.nodeToText(child));
      // A container built by hand can hold inline nodes, which are not blocks
      return children.some((child) => INLINE_NODE_TYPES.has(child.type))
        ? blocks.join("")
        : joinBlocks(blocks);
    }
    if (isTableNode(node)) {
      return tableToAscii(node);
    }
    if (node.type === "break") {
      return "\n";
    }
    if (node.type === "thematicBreak") {
      return "---";
    }
    return this.defaultNodeToText(node, (child) =>
      this.nodeToText(child, inLink)
    );
  }
}

/** Join blocks with a blank line, skipping blocks that render to nothing. */
function joinBlocks(blocks: string[]): string {
  return blocks.filter((block) => block.trim()).join("\n\n");
}

function withUrl(label: string, url: string): string {
  return label && label !== url ? `${label} (${url})` : url;
}

/** Drop blank lines from the start and end of a block. */
function trimBlankLines(value: string): string {
  const lines = value.split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) {
    start += 1;
  }
  while (end > start && !lines[end - 1].trim()) {
    end -= 1;
  }
  return lines.slice(start, end).join("\n");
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
