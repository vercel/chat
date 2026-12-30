import { link, paragraph, parseMarkdown, root, text } from "chat";
import { describe, expect, it } from "vitest";
import { stringifyLiteralMarkdown } from "./plain-text";

describe("stringifyLiteralMarkdown", () => {
  it.each([
    [String.raw`\*not bold\*`, "*not bold*"],
    ["a  \nb\\\nc", "a\nb\nc"],
  ])("renders %j without extra syntax", (markdown, expected) => {
    expect(stringifyLiteralMarkdown(parseMarkdown(markdown))).toBe(expected);
  });

  it.each([
    "#1 snake_case_name: 3 * 4 (~80 % easy)",
    "See https://example.com/_private_/x.",
    "**www.example.com** or WWW.example.com",
    "Www.Example.com and help+tag@example.com",
    "[docs](https://example.com)",
    "[example.com](http://example.com)",
    "[www.example.com](https://www.example.com)",
    "[help](mailto:help@example.com)",
    "[guide](guide)",
    '[https://example.com](https://example.com "Home")',
    "[**https://example.com**](https://example.com)",
    "[`https://example.com`](https://example.com)",
    "`https://example.com` and **bold**",
  ])("preserves %s", (markdown) => {
    expect(stringifyLiteralMarkdown(parseMarkdown(markdown))).toBe(markdown);
  });

  it("keeps a label that continues after the URL", () => {
    const url = "https://example.com";
    const ast = root([paragraph([link(url, [text(url), text(" docs")])])]);
    expect(stringifyLiteralMarkdown(ast)).toBe(
      "[https://example.com docs](https://example.com)"
    );
  });

  it("does not rewrite the caller's links or tables", () => {
    const ast = parseMarkdown(
      "> See https://example.com\n\n| name | age |\n| --- | --- |\n| Ada | 36 |"
    );
    const before = structuredClone(ast);
    Object.freeze(ast);
    expect(stringifyLiteralMarkdown(ast, { asciiTables: true })).toContain(
      "> See https://example.com\n\n```\nname | age"
    );
    expect(ast).toEqual(before);
  });

  it("keeps literal pipes distinct from column separators", () => {
    const ast = parseMarkdown("| **x\\|y** | z |\n| --- | --- |\n\na|b");
    expect(stringifyLiteralMarkdown(ast)).toBe(
      "| **x\\|y** | z |\n| -------- | - |\n\na|b"
    );
  });
});
