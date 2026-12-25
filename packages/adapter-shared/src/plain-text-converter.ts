import {
  BaseFormatConverter,
  type Content,
  getNodeChildren,
  getNodeValue,
  isBlockquoteNode,
  isCodeNode,
  isLinkNode,
  isListNode,
  isTextNode,
  link,
  paragraph,
  type Root,
  root,
  text,
} from "chat";

// Trailing sentence punctuation is not part of the URL.
const URL_PATTERN = /https?:\/\/[^\s<>"')\]]*[^\s<>"')\].,;:!?]/g;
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

/** Plain text with bare URLs on input and visible link destinations on output. */
export abstract class PlainTextFormatConverter extends BaseFormatConverter {
  protected parsePlainTextBlocks(blocks: string[]): Root {
    return root(
      blocks
        .filter((block) => block.length > 0)
        .map((block) => paragraph(splitLinks(block)))
    );
  }

  protected joinBlocks(blocks: string[]): string {
    return blocks.join("\n\n");
  }

  protected nodeToText(node: Content, inLink = false): string {
    if (isTextNode(node) || isCodeNode(node)) {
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
    if (isListNode(node)) {
      return this.renderList(node, 0, (child) => this.nodeToText(child), "•");
    }
    if (isBlockquoteNode(node) || node.type === "footnoteDefinition") {
      const children = getNodeChildren(node);
      const blocks = children.map((child) => this.nodeToText(child));
      // A container built by hand can hold inline nodes, which are not blocks
      return children.some((child) => INLINE_NODE_TYPES.has(child.type))
        ? blocks.join("")
        : this.joinBlocks(blocks);
    }
    if (node.type === "break") {
      return "\n";
    }
    return this.defaultNodeToText(node, (child) =>
      this.nodeToText(child, inLink)
    );
  }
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
