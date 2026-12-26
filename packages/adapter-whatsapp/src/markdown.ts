/**
 * WhatsApp-specific format conversion using AST-based parsing.
 *
 * WhatsApp uses a markdown-like format with some differences from standard:
 * - Bold: *text* (single asterisk, not double)
 * - Italic: _text_
 * - Strikethrough: ~text~ (single tilde, not double)
 * - Monospace: ```text```
 *
 * @see https://faq.whatsapp.com/539178204879377
 */

import { normalizeCodeFences } from "@chat-adapter/shared";
import {
  type AdapterPostableMessage,
  BaseFormatConverter,
  type Blockquote,
  type Content,
  type Delete,
  type Emphasis,
  isTableNode,
  type Link,
  parseMarkdown,
  type Root,
  type StringifyOptions,
  type Strong,
  stringifyMarkdown,
  type Text,
  tableToAscii,
  toPlainText,
  walkAst,
} from "chat";

type Handlers = NonNullable<StringifyOptions["handlers"]>;
type HandleArgs = Parameters<NonNullable<Handlers["text"]>>;
type State = HandleArgs[2];
type Info = HandleArgs[3];

// WhatsApp has no escape syntax, so text stays literal unless it would
// otherwise turn into formatting.
const INLINE_PAIRS = {
  "*": /(?:^|[^\p{L}\p{N}])\*(?=\S).*?\S\*(?![\p{L}\p{N}])/mu,
  _: /(?:^|[^\p{L}\p{N}])_(?=\S).*?\S_(?![\p{L}\p{N}])/mu,
  "~": /(?:^|[^\p{L}\p{N}])~(?=\S).*?\S~(?![\p{L}\p{N}])/mu,
  "`": /(?:^|[^\p{L}\p{N}])`(?=\S).*?\S`(?![\p{L}\p{N}])/mu,
} as const;
const BLOCK_START = /(^|\n)(?:([>*-])|(\d+)\.)(?= )/g;
const WORD_END = /[\p{L}\p{N}]$/u;
const WORD_START = /^[\p{L}\p{N}]/u;
const WWW_ADDRESS = /^www\./i;

// Markdown reads `*x*` as emphasis and `~x~` as strikethrough. A pair with the
// same boundaries as INLINE_PAIRS is WhatsApp bold or strikethrough. In any
// other pair, the markers are text.
function resolvePair(node: Content, source: string): Content[] {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (
    !(node.type === "emphasis" || node.type === "delete") ||
    start === undefined ||
    end === undefined
  ) {
    return [node];
  }
  const marker = source.charAt(start);
  const run = marker.repeat(2);
  if (
    marker === "_" ||
    source.slice(Math.max(start - 1, 0), start + 2).includes(run) ||
    source.slice(end - 2, end + 1).includes(run)
  ) {
    return [node];
  }
  if (
    node.position?.start.line === node.position?.end.line &&
    !WORD_END.test(source.slice(Math.max(start - 2, 0), start)) &&
    !WORD_START.test(source.slice(end, end + 2))
  ) {
    return [node.type === "emphasis" ? { ...node, type: "strong" } : node];
  }
  return [
    { type: "text", value: marker },
    ...node.children,
    { type: "text", value: marker },
  ];
}

function resolvePairs(parent: { children: Content[] }, source: string) {
  const children: Content[] = [];
  for (const child of parent.children) {
    if ("children" in child) {
      resolvePairs(child, source);
    }
    for (const node of resolvePair(child, source)) {
      const previous = children.at(-1);
      if (node.type === "text" && previous?.type === "text") {
        const value = previous.value + node.value;
        children[children.length - 1] = { type: "text", value };
      } else {
        children.push(node);
      }
    }
  }
  parent.children = children;
}

// Surrounding markers belong to formatting nodes, so they only bound the text.
function boundary(char: string) {
  return char in INLINE_PAIRS ? " " : char;
}

function text(node: Text, _parent: unknown, _state: State, info: Info) {
  const { before, after } = info;
  const context = [boundary(before.slice(-1)), boundary(after.charAt(0))];
  let value = node.value;
  for (const [marker, pair] of Object.entries(INLINE_PAIRS)) {
    const touchesMarker =
      (value.startsWith(marker) && before.slice(-1) in INLINE_PAIRS) ||
      (value.endsWith(marker) && after.charAt(0) in INLINE_PAIRS);
    if (
      touchesMarker ||
      (value.includes(marker) &&
        pair.test(`${context[0]}${value}${context[1]}`))
    ) {
      value = value.replaceAll(marker, `\\${marker}`);
    }
  }
  return value.replace(
    BLOCK_START,
    (match, lead: string, symbol?: string, digits?: string, offset = 0) => {
      if (offset === 0 && lead === "" && before !== "\n") {
        return match;
      }
      return symbol ? `${lead}\\${symbol}` : `${lead}${digits}\\.`;
    }
  );
}

// `peek` keeps lookahead from serializing nested formatting a second time.
function strong(node: Strong, _parent: unknown, state: State, info: Info) {
  return `*${state.containerPhrasing(node, { ...info, before: "*", after: "*" })}*`;
}
strong.peek = () => "*";

function emphasis(node: Emphasis, _parent: unknown, state: State, info: Info) {
  return `_${state.containerPhrasing(node, { ...info, before: "_", after: "_" })}_`;
}
emphasis.peek = () => "_";

function strikethrough(
  node: Delete,
  _parent: unknown,
  state: State,
  info: Info
) {
  return `~${state.containerPhrasing(node, { ...info, before: "~", after: "~" })}~`;
}
strikethrough.peek = () => "~";

// WhatsApp quotes a line only when text follows `> `. A lone `>` is literal.
function blockquote(
  node: Blockquote,
  _parent: unknown,
  state: State,
  info: Info
) {
  return state.indentLines(
    state.containerFlow(node, info),
    (line, _index, blank) => (blank ? "" : `> ${line}`)
  );
}

// Markdown parses a bare URL, email, or `www.` address as a link to itself.
function isBareAddress(label: string, url: string): boolean {
  return (
    label === url ||
    `mailto:${label}` === url ||
    (WWW_ADDRESS.test(label) && `http://${label}` === url)
  );
}

// WhatsApp has no link syntax, but it makes a visible address tappable.
function link(node: Link, parent: HandleArgs[1], state: State, info: Info) {
  let value = toPlainText({ type: "root", children: node.children });
  if (!isBareAddress(value, node.url)) {
    const label = state.containerPhrasing(node, { ...info, after: ":" });
    value = [label, node.url].filter(Boolean).join(": ");
  }
  // A marker in `after` can also close formatting around the link itself.
  // Only separate it when it starts a sibling, not when it closes the parent.
  const index = state.indexStack.at(-1);
  const next = index === undefined ? undefined : parent?.children[index + 1];
  const startsFormatting =
    next && next.type !== "text" && info.after in INLINE_PAIRS;
  return node.url && (WORD_START.test(info.after) || startsFormatting)
    ? `${value} `
    : value;
}

const handlers: Handlers = {
  text,
  strong,
  emphasis,
  delete: strikethrough,
  blockquote,
  link,
  break: () => "\n",
};

export class WhatsAppFormatConverter extends BaseFormatConverter {
  /**
   * Convert an AST to WhatsApp markdown format.
   *
   * Transforms unsupported nodes (headings, thematic breaks, tables, links)
   * into WhatsApp-compatible equivalents and renders supported formatting
   * directly in WhatsApp syntax.
   */
  fromAst(ast: Root): string {
    const transformed = walkAst(structuredClone(ast), (node: Content) => {
      // Headings -> bold paragraph (flatten nested strong to avoid ***)
      if (node.type === "heading") {
        const heading = node as Content & { children: Content[] };
        const children = heading.children.flatMap((child) =>
          child.type === "strong"
            ? (child as Content & { children: Content[] }).children
            : [child]
        );
        return {
          type: "paragraph",
          children: [{ type: "strong", children }],
        } as Content;
      }
      // Thematic breaks -> text separator
      if (node.type === "thematicBreak") {
        return {
          type: "paragraph",
          children: [{ type: "text", value: "━━━" }],
        } as Content;
      }
      // Tables -> code blocks (same as Telegram)
      if (isTableNode(node)) {
        return {
          type: "code" as const,
          value: tableToAscii(node),
          lang: undefined,
        } as Content;
      }
      return node;
    });
    return stringifyMarkdown(transformed, {
      emphasis: "_",
      bullet: "-",
      handlers,
    }).trim();
  }

  /**
   * Parse WhatsApp markdown into an AST.
   *
   * Normalizes WhatsApp's ``` fences for CommonMark (the text after the
   * opening fence is code, not an info string), parses with the standard
   * parser, then resolves WhatsApp's single-marker bold and strikethrough.
   */
  toAst(markdown: string): Root {
    const source = normalizeCodeFences(markdown);
    const ast = parseMarkdown(source);
    resolvePairs(ast, source);
    return ast;
  }

  /**
   * Check the budget against the markdown that `toAst` parses, so the checks
   * see the same code fences as the parser. The length limit still applies to
   * the text as delivered.
   */
  protected override exceedsIncomingBudget(markdown: string): boolean {
    return (
      markdown.length > this.maxIncomingParseLength ||
      super.exceedsIncomingBudget(normalizeCodeFences(markdown))
    );
  }

  /**
   * Render a postable message to WhatsApp-compatible string.
   */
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
