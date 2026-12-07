import { describe, expect, it } from "vitest";
import { InstagramFormatConverter } from "./markdown";

const converter = new InstagramFormatConverter();

describe("InstagramFormatConverter", () => {
  it("round-trips text and markdown through mdast", () => {
    const ast = converter.toAst("**Available** today");
    expect(ast.type).toBe("root");
    expect(converter.fromAst(ast)).toBe("Available today");
  });

  it("renders supported postable shapes", () => {
    expect(converter.renderPostable("hello")).toBe("hello");
    expect(converter.renderPostable({ raw: "raw" })).toBe("raw");
    expect(converter.renderPostable({ markdown: "**bold**" })).toBe("bold");
    expect(
      converter.renderPostable({ ast: converter.toAst("from ast") })
    ).toContain("from ast");
  });

  it("keeps the destination of a labeled link", () => {
    expect(
      converter.renderPostable({ markdown: "See [the docs](https://x.dev)" })
    ).toBe("See the docs (https://x.dev)");
    expect(converter.fromMarkdown("[**Bold** docs](https://x.dev)")).toBe(
      "Bold docs (https://x.dev)"
    );
    expect(
      converter.fromMarkdown("- [Guide](https://x.dev/guide)\n- Tips")
    ).toBe("Guide (https://x.dev/guide)\nTips");
  });

  it("writes a link whose text is its address once", () => {
    expect(converter.fromMarkdown("Go to https://x.dev/a now")).toBe(
      "Go to https://x.dev/a now"
    );
    expect(converter.fromMarkdown("Go to <https://x.dev>")).toBe(
      "Go to https://x.dev"
    );
    expect(converter.fromMarkdown("Go to [https://x.dev](https://x.dev)")).toBe(
      "Go to https://x.dev"
    );
    expect(converter.fromMarkdown("Go to [](https://x.dev)")).toBe(
      "Go to https://x.dev"
    );
    expect(converter.fromMarkdown("Go to www.x.dev")).toBe("Go to www.x.dev");
    expect(converter.fromMarkdown("Email help@x.dev")).toBe("Email help@x.dev");
    expect(converter.fromMarkdown("Email <help@x.dev>")).toBe(
      "Email help@x.dev"
    );
  });

  it("does not change the input AST", () => {
    const ast = converter.toAst("See [the docs](https://x.dev)");
    const before = JSON.stringify(ast);
    converter.fromAst(ast);
    expect(JSON.stringify(ast)).toBe(before);
  });

  it("extracts plain text", () => {
    expect(converter.extractPlainText("**bold** text")).toContain("bold text");
  });
});
