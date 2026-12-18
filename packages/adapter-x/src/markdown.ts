import { PlainTextFormatConverter } from "@chat-adapter/shared";
import {
  type CardElement,
  type Content,
  getNodeValue,
  isCodeNode,
  isTableNode,
  type Root,
  tableToAscii,
} from "chat";
import { cardToXText } from "./cards";

const BLOCK_SEPARATOR = /\n{2,}/;

/**
 * Format converter for X.
 *
 * X renders plain text only, so inbound post/DM text is parsed as plain text
 * (never as markdown: `#topic` hashtags and `*emphasis*` would misparse) with
 * URLs promoted to link nodes, and outbound ASTs are flattened to readable
 * plain text.
 */
export class XFormatConverter extends PlainTextFormatConverter {
  // X is plain text, so an unindented continuation line reads as outside the item
  protected override indentListContinuationLines = true;

  toAst(platformText: string): Root {
    return this.parsePlainTextBlocks(platformText.split(BLOCK_SEPARATOR));
  }

  fromAst(ast: Root): string {
    return this.joinBlocks(
      ast.children.map((node) => this.nodeToText(node as Content))
    );
  }

  protected override cardToFallbackText(card: CardElement): string {
    return cardToXText(card);
  }

  protected override joinBlocks(blocks: string[]): string {
    return blocks.filter((block) => block.trim()).join("\n\n");
  }

  protected override nodeToText(node: Content, inLink = false): string {
    if (isCodeNode(node)) {
      return trimBlankLines(getNodeValue(node));
    }
    if (isTableNode(node)) {
      return tableToAscii(node);
    }
    if (node.type === "thematicBreak") {
      return "---";
    }
    return super.nodeToText(node, inLink);
  }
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
