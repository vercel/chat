import {
  formatPlainTextLink,
  PlainTextFormatConverter,
} from "@chat-adapter/shared";
import {
  type CardChild,
  type CardElement,
  type Content,
  cardChildToFallbackText,
  type Root,
  tableElementToAscii,
} from "chat";

export class TikTokFormatConverter extends PlainTextFormatConverter {
  protected override indentListContinuationLines = true;

  toAst(text: string): Root {
    return this.parsePlainTextBlocks([text]);
  }

  fromAst(ast: Root): string {
    return this.joinBlocks(ast.children.map((node) => this.nodeToText(node)));
  }

  protected override joinBlocks(blocks: string[]): string {
    return blocks.filter((block) => block.trim()).join("\n\n");
  }

  protected override nodeToText(node: Content, inLink = false): string {
    if (node.type === "table") {
      const [headers, ...rows] = node.children.map((row) =>
        row.children.map((cell) => this.nodeToText(cell))
      );
      return tableElementToAscii(headers ?? [], rows);
    }
    if (node.type === "thematicBreak") {
      return "---";
    }
    return super.nodeToText(node, inLink);
  }

  protected override cardToFallbackText(card: CardElement): string {
    return [
      card.title,
      card.subtitle,
      card.imageUrl,
      ...card.children.map(renderChild),
    ]
      .filter(Boolean)
      .join("\n");
  }
}

function renderChild(child: CardChild): string | null {
  switch (child.type) {
    case "section":
      return child.children.map(renderChild).filter(Boolean).join("\n");
    case "actions":
      return child.children
        .filter((action) => action.type === "link-button")
        .map((action) => formatPlainTextLink(action.label, action.url))
        .join("\n");
    case "link":
      return formatPlainTextLink(child.label, child.url);
    case "image":
      return formatPlainTextLink(child.alt ?? "", child.url);
    case "divider":
      return "---";
    default:
      return cardChildToFallbackText(child);
  }
}
