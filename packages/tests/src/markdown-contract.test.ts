import "./setup";
import {
  BaseFormatConverter,
  DEFAULT_MAX_INCOMING_PARSE_LENGTH,
  paragraph,
  parseMarkdown,
  type Root,
  root,
  stringifyMarkdown,
  text,
  toPlainText,
} from "chat";
import { describe, expect, it } from "vitest";
import { collectContractTests, getCase } from "./contract-harness";
import {
  type InboundMarkdownContractDescriptor,
  markdownFallbackCases,
} from "./inbound-markdown";

class Converter extends BaseFormatConverter {
  toAst(markdown: string): Root {
    return parseMarkdown(markdown);
  }

  fromAst(ast: Root): string {
    return stringifyMarkdown(ast).trim();
  }
}

function collect(converter: Converter) {
  return collectContractTests(
    () => import("./markdown-contract"),
    ({ markdownConverterContract }) =>
      markdownConverterContract({ name: "fake", converter })
  );
}

describe("Markdown contracts", () => {
  it("accepts a Markdown converter", async () => {
    expect.hasAssertions();
    const tests = await collect(new Converter());
    for (const run of tests.values()) {
      await run();
    }
  });

  it("rejects a renderer that normalizes plain strings as Markdown", async () => {
    const converter = new Converter();
    const render = converter.renderPostable.bind(converter);
    converter.renderPostable = (message) =>
      typeof message === "string"
        ? converter.fromMarkdown(message)
        : render(message);
    const tests = await collect(converter);
    await expect(
      getCase(tests, "passes strings through without parsing Markdown")()
    ).rejects.toMatchObject({ actual: "**bold**", expected: "  **bold**  " });
  });

  it("rejects a round trip that keeps both words but loses their formatting", async () => {
    const converter = new Converter();
    converter.fromAst = toPlainText;
    const tests = await collect(converter);
    await expect(
      getCase(tests, "should roundtrip markdown with formatting")()
    ).rejects.toMatchObject({
      actual: {
        children: [{ children: [{ type: "text", value: "bold and italic" }] }],
      },
    });
  });

  it("rejects a renderer that treats raw markup as Markdown", async () => {
    const converter = new Converter();
    const render = converter.renderPostable.bind(converter);
    converter.renderPostable = (message) =>
      typeof message !== "string" && "raw" in message
        ? converter.fromMarkdown(message.raw)
        : render(message);
    const tests = await collect(converter);
    await expect(
      getCase(tests, "preserves raw markup and whitespace")()
    ).rejects.toMatchObject({
      actual: "**bold**",
      expected: "  **bold**  ",
    });
  });

  it("checks Markdown and AST output against the platform, not each other", async () => {
    const tests = await collectContractTests(
      () => import("./markdown-contract"),
      ({ renderPostableContract }) =>
        renderPostableContract({
          converter: new Converter(),
          name: "single asterisk",
          expectedBold: "*bold*",
        })
    );
    await expect(
      getCase(tests, "renders Markdown in the platform format")()
    ).rejects.toMatchObject({
      actual: "**bold**",
      expected: "*bold*",
    });
    await expect(
      getCase(tests, "renders a formatted AST in the platform format")()
    ).rejects.toMatchObject({
      actual: "**bold** text",
      expected: "*bold* text",
    });
  });

  it("rejects Markdown that leaks into extracted text", async () => {
    const converter = new Converter();
    converter.extractPlainText = (source) => source;
    const tests = await collect(converter);
    await expect(getCase(tests, "extracts link label")()).rejects.toMatchObject(
      {
        actual: "Check [this](https://example.com)",
        expected: "Check this",
      }
    );
  });

  it("detects missing quote spaces and incorrect list bullets", async () => {
    const converter = new Converter();
    converter.fromMarkdown = (source) => source;
    const tests = await collectContractTests(
      () => import("./markdown-contract"),
      ({ markdownBlocksContract }) =>
        markdownBlocksContract({
          name: "custom markers",
          converter,
          preserveCodeLanguage: true,
          blankQuote: "> ",
          bullet: "•",
        })
    );
    await expect(
      getCase(tests, "quotes the blank line between paragraphs")()
    ).rejects.toMatchObject({
      actual: "> first paragraph\n>\n> second paragraph",
      expected: "> first paragraph\n> \n> second paragraph",
    });
    await expect(
      getCase(tests, "indents nested unordered lists")()
    ).rejects.toMatchObject({
      actual: "- parent\n  - child 1\n  - child 2",
      expected: "• parent\n  • child 1\n  • child 2",
    });
  });

  it("rejects plain text rendering that drops link destinations", async () => {
    const converter = new Converter();
    converter.fromAst = toPlainText;
    const tests = await collectContractTests(
      () => import("./markdown-contract"),
      ({ plainTextRenderingContract }) =>
        plainTextRenderingContract({
          name: "missing URLs",
          converter,
        })
    );
    await expect(
      getCase(tests, "flattens a linked image")()
    ).rejects.toMatchObject({
      actual: "chart",
      expected: "chart (https://chat-sdk.dev)",
    });
  });

  it("checks list structure as part of the full contract", async () => {
    const converter = new Converter();
    converter.toAst = (markdown) => {
      const ast = parseMarkdown(markdown);
      ast.children.pop();
      return ast;
    };
    const tests = await collect(converter);
    await expect(
      getCase(
        tests,
        "preserves formatting, links, code, and lists in inbound markdown"
      )()
    ).rejects.toMatchObject({
      actual: { children: [{ type: "paragraph" }, { type: "code" }] },
      expected: {
        children: [{ type: "paragraph" }, { type: "code" }, { type: "list" }],
      },
    });
  });

  it("rejects a converter that discards inline formatting", async () => {
    const converter = new Converter();
    converter.fromAst = () => "bold";
    const tests = await collect(converter);
    await expect(getCase(tests, "should render bold text")()).rejects.toThrow(
      "**bold**"
    );
  });
});

describe("Markdown fallback", () => {
  it.each(
    Object.values(markdownFallbackCases)
  )("keeps %s as one text node", (_, body) => {
    expect(new Converter().parseIncoming(body)).toBeMarkdownFallback(body);
  });

  it("requires both verbatim text and a single text node", () => {
    const body = "**bold**";
    const formatted = root([paragraph([text(body)])]);
    expect(undefined).not.toBeMarkdownFallback(body);
    expect({ text: "bold", formatted }).not.toBeMarkdownFallback(body);
    expect({
      text: body,
      formatted: parseMarkdown(body),
    }).not.toBeMarkdownFallback(body);
    expect({
      text: body,
      formatted: root([paragraph([text("**"), text("bold**")])]),
    }).not.toBeMarkdownFallback(body);
  });

  it("rejects a matching tree that cannot be serialized", () => {
    const formatted = root([paragraph([text("body")])]);
    Object.defineProperty(formatted, "toJSON", {
      value: () => {
        throw new Error("not serializable");
      },
    });
    expect({ text: "body", formatted }).not.toBeMarkdownFallback("body");
  });
});

function collectInbound(
  converter: Converter,
  receive: InboundMarkdownContractDescriptor["receive"]
) {
  return collectContractTests(
    () => import("./inbound-markdown"),
    ({ inboundMarkdownContract }) =>
      inboundMarkdownContract({
        name: "fake",
        converter,
        maxLength: DEFAULT_MAX_INCOMING_PARSE_LENGTH,
        receive,
      })
  );
}

const NORMAL = "parses markdown once into text and formatted";
const OVER_LIMIT = "keeps an over-limit message verbatim without parsing";

describe("inboundMarkdownContract", () => {
  it("accepts an async receiver and restores the parser after each case", async () => {
    const converter = new Converter();
    const tests = await collectInbound(converter, async (body) =>
      converter.parseIncoming(body)
    );
    for (const name of [NORMAL, OVER_LIMIT]) {
      await getCase(tests, name)();
      expect(converter.toAst).toBe(Converter.prototype.toAst);
    }
  });

  it("catches redundant parsing even when the resulting message looks right", async () => {
    const converter = new Converter();
    const tests = await collectInbound(converter, (body) => {
      converter.toAst(body);
      return converter.parseIncoming(body);
    });
    await expect(getCase(tests, NORMAL)()).rejects.toMatchObject({
      actual: 2,
      expected: 1,
    });
    await expect(getCase(tests, OVER_LIMIT)()).rejects.toMatchObject({
      actual: 1,
      expected: 0,
    });
  });
});
