import { markdownConverterContract } from "@chat-adapter/tests";
import { describe, expect, it } from "vitest";
import { LinearFormatConverter } from "./markdown";

describe("LinearFormatConverter", () => {
  const converter = new LinearFormatConverter();

  markdownConverterContract({ name: "linear", converter });

  describe("fromAst", () => {
    it("should round-trip bold text", () => {
      const ast = converter.toAst("**bold text**");
      const result = converter.fromAst(ast);
      expect(result).toContain("**bold text**");
    });

    it("should round-trip links", () => {
      const ast = converter.toAst("[Link](https://example.com)");
      const result = converter.fromAst(ast);
      expect(result).toContain("[Link](https://example.com)");
    });
  });
});
