import { PlainTextFormatConverter } from "@chat-adapter/shared";
import {
  type CardElement,
  type Content,
  getNodeChildren,
  isTableNode,
  type Root,
} from "chat";
import { cardToTwitchText } from "./cards";
import { tableToTwitchText } from "./table";

const LINE_BREAKS = /\s*[\r\n]\s*/g;

/**
 * Format converter for Twitch chat.
 *
 * Twitch chat renders plain, single-line text. Inbound text is parsed as plain
 * text (never as markdown: emote names and `*action*` text would misparse)
 * with URLs promoted to link nodes. Outbound ASTs are flattened to plain text,
 * and line breaks collapse to spaces because chat messages are one line.
 */
export class TwitchFormatConverter extends PlainTextFormatConverter {
  toAst(platformText: string): Root {
    return this.parsePlainTextBlocks([platformText]);
  }

  fromAst(ast: Root): string {
    return toSingleLine(
      this.fromAstWithNodeConverter(ast, (node) => this.nodeToText(node))
    );
  }

  protected override cardToFallbackText(card: CardElement): string {
    return cardToTwitchText(card);
  }

  protected override nodeToText(node: Content, inLink = false): string {
    if (isTableNode(node)) {
      const [headerRow, ...bodyRows] = getNodeChildren(node);
      return tableToTwitchText(
        headerRow ? this.rowToCells(headerRow) : [],
        bodyRows.map((row) => this.rowToCells(row))
      );
    }
    if (node.type === "thematicBreak") {
      return "";
    }
    return super.nodeToText(node, inLink);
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
