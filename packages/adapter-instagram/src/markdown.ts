import { toPlainTextWithLinks } from "@chat-adapter/shared";
import {
  type AdapterPostableMessage,
  BaseFormatConverter,
  parseMarkdown,
  type Root,
} from "chat";

/**
 * Format converter for Instagram Direct Messages.
 *
 * Instagram renders plain text only, so outbound ASTs are flattened with
 * `toPlainText`. Links and images are written as `label (url)` first, because
 * `toPlainText` keeps only a link's text or an image's alt text and would drop
 * the destination.
 */
export class InstagramFormatConverter extends BaseFormatConverter {
  fromAst(ast: Root): string {
    return toPlainTextWithLinks(ast).trim();
  }

  toAst(text: string): Root {
    return parseMarkdown(text);
  }

  override renderPostable(message: AdapterPostableMessage): string {
    if (typeof message === "string") {
      return message;
    }
    if ("raw" in message) {
      return message.raw;
    }
    if ("markdown" in message) {
      return this.fromMarkdown(message.markdown);
    }
    if ("ast" in message) {
      return this.fromAst(message.ast);
    }
    return super.renderPostable(message);
  }
}
