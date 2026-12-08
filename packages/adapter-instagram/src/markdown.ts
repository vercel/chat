import {
  type AdapterPostableMessage,
  BaseFormatConverter,
  type Content,
  paragraph,
  parseMarkdown,
  type Root,
  root,
  text,
  toPlainText,
} from "chat";

const ABSOLUTE_URL_PATTERN = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;
const DATA_URL_PATTERN = /^data:/i;
const WWW_PREFIX_PATTERN = /^www\./i;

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

/**
 * Render a markdown AST as Instagram plain text, keeping link and image
 * destinations. The input AST is not modified.
 */
export function astToInstagramText(ast: Root): string {
  const definitions = new Map<string, string>();
  collectDefinitions(ast, definitions);
  const children = ast.children.map((child) =>
    replaceLinks(child, definitions)
  );
  return toPlainText({ ...ast, children }).trim();
}

/**
 * Render a link as plain text: `label (url)`, or the address alone when the
 * label is empty or is the address itself. A destination that can't be opened
 * from a direct message (relative, fragment, or `data:`) is left out.
 */
export function linkToInstagramText(
  label: string,
  url: string | undefined
): string {
  const trimmed = label.trim();
  if (!(url && isShareableUrl(url))) {
    return trimmed;
  }
  if (!trimmed) {
    return url;
  }
  return isAddressLabel(trimmed, url) ? trimmed : `${trimmed} (${url})`;
}

function collectDefinitions(
  node: Content | Root,
  definitions: Map<string, string>
): void {
  if (node.type === "definition") {
    // CommonMark resolves a reference to the first matching definition.
    if (!definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    return;
  }
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children as Content[]) {
      collectDefinitions(child, definitions);
    }
  }
}

function replaceLinks(
  node: Content,
  definitions: Map<string, string>
): Content {
  switch (node.type) {
    case "link":
      return text(linkToInstagramText(labelText(node.children), node.url));
    case "linkReference":
      return text(
        linkToInstagramText(
          labelText(node.children),
          definitions.get(node.identifier)
        )
      );
    case "image":
      return text(linkToInstagramText(node.alt ?? "", node.url));
    case "imageReference":
      return text(
        linkToInstagramText(node.alt ?? "", definitions.get(node.identifier))
      );
    default:
      if ("children" in node && Array.isArray(node.children)) {
        return {
          ...node,
          children: (node.children as Content[]).map((child) =>
            replaceLinks(child, definitions)
          ),
        } as Content;
      }
      return node;
  }
}

function labelText(children: Content[]): string {
  return toPlainText(root([paragraph(children)]));
}

function isShareableUrl(url: string): boolean {
  return ABSOLUTE_URL_PATTERN.test(url) && !DATA_URL_PATTERN.test(url);
}

/**
 * Whether a link's text is its own address, as in a bare URL or an autolink.
 * GFM adds `http://` to a `www.` address and `mailto:` to an email address,
 * so those forms count too.
 */
function isAddressLabel(label: string, url: string): boolean {
  return (
    label === url ||
    (WWW_PREFIX_PATTERN.test(label) && url === `http://${label}`) ||
    (label.includes("@") && url === `mailto:${label}`)
  );
}
