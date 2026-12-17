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
    const tests = await collect(new Converter());
    expect(tests.size).toBe(15);
    for (const run of tests.values()) {
      await run();
    }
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
    ).rejects.toThrow();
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
