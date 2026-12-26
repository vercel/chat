import { link, paragraph, type Root, root, text } from "chat";
import { describe, expect, it } from "vitest";
import { PlainTextFormatConverter } from "./plain-text-converter";

class TestFormatConverter extends PlainTextFormatConverter {
  toAst(platformText: string): Root {
    return this.parsePlainTextBlocks([platformText]);
  }

  fromAst(ast: Root): string {
    return this.joinBlocks(ast.children.map((node) => this.nodeToText(node)));
  }
}

describe("PlainTextFormatConverter", () => {
  const converter = new TestFormatConverter();

  it.each([
    ["https://example.com/a", "."],
    ["https://example.com/a", ", then reply"],
    ["https://example.com/a", "?!"],
    ["https://example.com/a", "..."],
    ["https://example.com/a.html?q=1,2:3", "!"],
  ])("leaves the punctuation after %s%s out of the link", (url, rest) => {
    const ast = converter.toAst(`See ${url}${rest}`);

    expect(ast).toEqual(
      root([paragraph([text("See "), link(url, [text(url)]), text(rest)])])
    );
    expect(converter.fromAst(ast)).toBe(`See ${url}${rest}`);
  });

  it("keeps punctuation inside a URL and a trailing slash", () => {
    const url = "https://example.com/v1.2/a;b,c/?q=x:y!z/";

    expect(converter.toAst(url)).toEqual(
      root([paragraph([link(url, [text(url)])])])
    );
  });
});
