import {
  BaseFormatConverter,
  parseMarkdown,
  type Root,
  stringifyMarkdown,
} from "chat";
import { describe, expect, it } from "vitest";
import { collectContractTests, getCase } from "./contract-harness";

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
