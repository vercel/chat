import {
  type AdapterPostableMessage,
  BaseFormatConverter,
  type Content,
  isLinkNode,
  type Link,
  paragraph,
  parseMarkdown,
  type Root,
  root,
  text,
  toPlainText,
  walkAst,
} from "chat";

/**
 * Format converter for Instagram Direct Messages.
 *
 * Instagram renders plain text only, so outbound ASTs are flattened with
 * `toPlainText`. Links are written as `label (url)` first, because
 * `toPlainText` keeps only a link's text and would drop its destination.
 */
export class InstagramFormatConverter extends BaseFormatConverter {
  fromAst(ast: Root): string {
    return astToInstagramText(ast);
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

/** Render a markdown AST as Instagram plain text, keeping link destinations. */
export function astToInstagramText(ast: Root): string {
  const transformed = walkAst(structuredClone(ast), (node: Content) =>
    isLinkNode(node) ? text(linkToText(node)) : node
  );
  return toPlainText(transformed).trim();
}

function linkToText(node: Link): string {
  const label = toPlainText(root([paragraph(node.children)]));
  if (!label) {
    return node.url;
  }
  return isAddressLabel(label, node.url) ? label : `${label} (${node.url})`;
}

/**
 * Whether a link's text is its own address, as in a bare URL or an autolink.
 * GFM adds `http://` to a `www.` address and `mailto:` to an email address,
 * so those forms count too.
 */
function isAddressLabel(label: string, url: string): boolean {
  return (
    label === url || url === `http://${label}` || url === `mailto:${label}`
  );
}
