import {
  blockquote,
  type Content,
  emphasis,
  inlineCode,
  link,
  paragraph,
  parseMarkdown,
  root,
  strikethrough,
  strong,
  text,
} from "chat";
import { describe, expect, it } from "vitest";
import { XFormatConverter } from "./markdown";

const converter = new XFormatConverter();

describe("XFormatConverter", () => {
  describe("toAst", () => {
    it("parses plain text into paragraphs", () => {
      const ast = converter.toAst("first block\n\nsecond block");
      expect(ast.children).toHaveLength(2);
      expect(ast.children[0].type).toBe("paragraph");
      expect(ast.children[1].type).toBe("paragraph");
    });

    it("does not treat hashtags as headings", () => {
      const ast = converter.toAst("#launch day");
      expect(ast.children[0].type).toBe("paragraph");
      expect(converter.extractPlainText("#launch day")).toBe("#launch day");
    });

    it("does not treat asterisks as emphasis", () => {
      expect(converter.extractPlainText("2 * 3 * 4")).toBe("2 * 3 * 4");
    });

    it("promotes URLs in separate paragraphs without linking delimiters", () => {
      const url = "https://chat-sdk.dev";
      expect(converter.toAst(`see (${url})\n\n<${url}>`)).toEqual(
        root([
          paragraph([text("see ("), link(url, [text(url)]), text(")")]),
          paragraph([text("<"), link(url, [text(url)]), text(">")]),
        ])
      );
    });

    it("preserves single newlines inside a block", () => {
      expect(converter.extractPlainText("line one\nline two")).toBe(
        "line one\nline two"
      );
    });
  });

  describe("fromAst", () => {
    it("strips bold and italic markers", () => {
      const ast = parseMarkdown("**bold** and *italic*");
      expect(converter.fromAst(ast)).toBe("bold and italic");
    });

    it("renders links as label (url)", () => {
      const ast = parseMarkdown("[docs](https://chat-sdk.dev)");
      expect(converter.fromAst(ast)).toBe("docs (https://chat-sdk.dev)");
    });

    it("renders bare links as the url only", () => {
      const ast = parseMarkdown("<https://chat-sdk.dev>");
      expect(converter.fromAst(ast)).toBe("https://chat-sdk.dev");
    });

    it("keeps thematic breaks between quoted paragraphs", () => {
      expect(converter.fromMarkdown("> a\n>\n> ---\n>\n> b")).toBe(
        "a\n\n---\n\nb"
      );
    });

    it("renders unordered lists with bullets", () => {
      const ast = parseMarkdown("- one\n- two");
      expect(converter.fromAst(ast)).toBe("• one\n• two");
    });

    it("renders ordered lists with numbers", () => {
      const ast = parseMarkdown("1. one\n2. two");
      expect(converter.fromAst(ast)).toBe("1. one\n2. two");
    });

    it("keeps code block content without fences", () => {
      const ast = parseMarkdown("```ts\nconst a = 1;\n```");
      expect(converter.fromAst(ast)).toBe("const a = 1;");
    });

    it("drops blank lines from the start and end of a code block", () => {
      const ast = parseMarkdown("a\n\n```\n\n  x\n\ny\n\n```\n\nb");
      expect(converter.fromAst(ast)).toBe("a\n\n  x\n\ny\n\nb");
      const blankEdges = parseMarkdown("a\n\n```\n  \nx\n  \n```\n\nb");
      expect(converter.fromAst(blankEdges)).toBe("a\n\nx\n\nb");
    });

    it("skips a code block with no content", () => {
      expect(converter.fromAst(parseMarkdown("a\n\n```\n```\n\nb"))).toBe(
        "a\n\nb"
      );
      expect(converter.fromAst(parseMarkdown("a\n\n```\n  \n\n```\n\nb"))).toBe(
        "a\n\nb"
      );
    });

    it("renders images as alt (url)", () => {
      const ast = parseMarkdown(
        "See ![chart](https://chat-sdk.dev/a.png) here"
      );
      expect(converter.fromAst(ast)).toBe(
        "See chart (https://chat-sdk.dev/a.png) here"
      );
    });

    it("renders images without alt text as the url only", () => {
      const ast = parseMarkdown("![](https://chat-sdk.dev/a.png)");
      expect(converter.fromAst(ast)).toBe("https://chat-sdk.dev/a.png");
    });

    it("renders a linked image as its alt text and the link url", () => {
      const ast = parseMarkdown(
        "[![chart](https://chat-sdk.dev/a.png)](https://chat-sdk.dev)"
      );
      expect(converter.fromAst(ast)).toBe("chart (https://chat-sdk.dev)");
      const noAlt = parseMarkdown(
        "[![](https://chat-sdk.dev/a.png)](https://chat-sdk.dev)"
      );
      expect(converter.fromAst(noAlt)).toBe("https://chat-sdk.dev");
      const nested = parseMarkdown(
        "[**![chart](https://chat-sdk.dev/a.png)**](https://chat-sdk.dev)"
      );
      expect(converter.fromAst(nested)).toBe("chart (https://chat-sdk.dev)");
    });

    it("renders reference images as their alt text", () => {
      const withAlt = paragraph([
        text("See "),
        {
          type: "imageReference",
          identifier: "a",
          referenceType: "full",
          alt: "chart",
        },
        text(" here"),
      ]);
      expect(converter.fromAst(root([withAlt]))).toBe("See chart here");
      const withoutAlt = paragraph([
        text("a"),
        { type: "imageReference", identifier: "a", referenceType: "full" },
        text("b"),
      ]);
      expect(converter.fromAst(root([withoutAlt]))).toBe("ab");
    });

    it("skips top-level blocks that render to nothing", () => {
      expect(converter.fromAst(parseMarkdown("Before\n\n>\n\nAfter"))).toBe(
        "Before\n\nAfter"
      );
      const ast = parseMarkdown(
        "Before\n\n> [a]: https://chat-sdk.dev\n\nAfter"
      );
      expect(converter.fromAst(ast)).toBe("Before\n\nAfter");
      expect(converter.fromAst(parseMarkdown("Before\n\n&#32;\n\nAfter"))).toBe(
        "Before\n\nAfter"
      );
    });

    it("separates the paragraphs of a footnote definition", () => {
      const ast = parseMarkdown("Text[^1]\n\n[^1]: First.\n\n    Second.");
      expect(converter.fromAst(ast)).toBe("Text\n\nFirst.\n\nSecond.");
    });

    it("flattens headings to plain text", () => {
      const ast = parseMarkdown("# Title");
      expect(converter.fromAst(ast)).toBe("Title");
    });

    it("renders tables as ascii", () => {
      const ast = parseMarkdown("| a | b |\n| - | - |\n| 1 | 2 |");
      const output = converter.fromAst(ast);
      expect(output).toContain("a");
      expect(output).toContain("|");
      expect(output).toContain("1");
    });
  });

  describe("block quotes", () => {
    it("separates quoted paragraphs with a blank line", () => {
      const ast = parseMarkdown("> First.\n>\n> Second.");
      expect(converter.fromAst(ast)).toBe("First.\n\nSecond.");
    });

    it("separates a quoted list from the text before it", () => {
      const ast = parseMarkdown("> Intro:\n>\n> - one\n> - two");
      expect(converter.fromAst(ast)).toBe("Intro:\n\n• one\n• two");
    });

    it("keeps a quote apart from the text around it", () => {
      const ast = parseMarkdown("Before\n\n> a\n>\n> b\n\nAfter");
      expect(converter.fromAst(ast)).toBe("Before\n\na\n\nb\n\nAfter");
    });

    it("flattens nested quotes into paragraphs", () => {
      const ast = parseMarkdown(
        "> Outer.\n>\n> > Inner one.\n> >\n> > Inner two.\n>\n> After."
      );
      expect(converter.fromAst(ast)).toBe(
        "Outer.\n\nInner one.\n\nInner two.\n\nAfter."
      );
    });

    it("keeps quoted code block lines", () => {
      const ast = parseMarkdown("> Code:\n>\n> ```\n> a\n> b\n> ```");
      expect(converter.fromAst(ast)).toBe("Code:\n\na\nb");
    });

    it("keeps single paragraph quotes and their line breaks", () => {
      expect(converter.fromAst(parseMarkdown("> Just one."))).toBe("Just one.");
      expect(converter.fromAst(parseMarkdown("> one\n> two"))).toBe("one\ntwo");
    });

    it("drops empty quotes and quote children that render to nothing", () => {
      expect(converter.fromAst(parseMarkdown(">"))).toBe("");
      const ast = parseMarkdown("> [a]: https://chat-sdk.dev\n>\n> Text.");
      expect(converter.fromAst(ast)).toBe("Text.");
      expect(
        converter.fromAst(parseMarkdown("> [a]: https://chat-sdk.dev"))
      ).toBe("");
    });

    it("keeps inline children of a quote on one line", () => {
      const ast = root([
        blockquote([text("Hello "), strong([text("world")]), text("!")]),
      ]);
      expect(converter.fromAst(ast)).toBe("Hello world!");
    });

    it.each<[string, Content, string]>([
      ["text", text("a"), "aa"],
      ["emphasis", emphasis([text("a")]), "aa"],
      ["strong", strong([text("a")]), "aa"],
      ["delete", strikethrough([text("a")]), "aa"],
      ["inlineCode", inlineCode("a"), "aa"],
      [
        "link",
        link("https://chat-sdk.dev", [text("docs")]),
        "docs (https://chat-sdk.dev)docs (https://chat-sdk.dev)",
      ],
      [
        "linkReference",
        {
          type: "linkReference",
          identifier: "a",
          referenceType: "full",
          children: [{ type: "text", value: "a" }],
        },
        "aa",
      ],
      [
        "image",
        { type: "image", url: "https://chat-sdk.dev/a.png", alt: "a" },
        "a (https://chat-sdk.dev/a.png)a (https://chat-sdk.dev/a.png)",
      ],
      [
        "imageReference",
        {
          type: "imageReference",
          identifier: "a",
          referenceType: "full",
          alt: "a",
        },
        "aa",
      ],
    ])("joins %s children of a quote with nothing between them", (_type, node, expected) => {
      expect(converter.fromAst(root([blockquote([node, node])]))).toBe(
        expected
      );
    });

    it("keeps a quoted image", () => {
      const ast = parseMarkdown(
        "> ![chart](https://chat-sdk.dev/a.png)\n>\n> text"
      );
      expect(converter.fromAst(ast)).toBe(
        "chart (https://chat-sdk.dev/a.png)\n\ntext"
      );
    });

    it("drops blank lines from the start and end of a quoted code block", () => {
      const ast = parseMarkdown("> a\n>\n> ```\n>\n> x\n>\n> ```\n>\n> b");
      expect(converter.fromAst(ast)).toBe("a\n\nx\n\nb");
    });

    it("indents every quoted paragraph inside a list item", () => {
      const ast = parseMarkdown("- item\n\n  > q1\n  >\n  > q2\n- next");
      expect(converter.fromAst(ast)).toBe("• item\n\n  q1\n\n  q2\n• next");
    });

    it("indents a quote that opens a list item", () => {
      const ast = parseMarkdown("1. > q1\n   >\n   > q2\n2. next");
      expect(converter.fromAst(ast)).toBe("1. q1\n\n   q2\n2. next");
    });

    it("indents a quoted list and quoted code inside a list item", () => {
      const ast = parseMarkdown(
        "- item\n\n  > Steps:\n  >\n  > - a\n  >   - b\n  >\n  > ```\n  > x\n  >\n  > y\n  > ```\n- next"
      );
      expect(converter.fromAst(ast)).toBe(
        "• item\n\n  Steps:\n\n  • a\n    • b\n\n  x\n\n  y\n• next"
      );
    });

    it("indents quotes inside nested list items to their own column", () => {
      const ast = parseMarkdown(
        "- outer\n  - inner\n\n    > q1\n    >\n    > q2"
      );
      expect(converter.fromAst(ast)).toBe(
        "• outer\n  • inner\n\n    q1\n\n    q2"
      );
    });
  });

  describe("lists", () => {
    it("indents every line of a code block inside a list item", () => {
      const ast = parseMarkdown("- item\n\n  ```\n  a\n\n  b\n  ```\n- next");
      expect(converter.fromAst(ast)).toBe("• item\n\n  a\n\n  b\n• next");
    });

    it("indents every row of a table inside a list item", () => {
      const ast = parseMarkdown(
        "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n- next"
      );
      expect(converter.fromAst(ast)).toBe(
        "• item\n\n  a | b\n  --|--\n  1 | 2\n• next"
      );
    });

    it("drops a blank first line of a code block inside a list item", () => {
      const ast = parseMarkdown("- item\n\n  ```\n\n  x\n  ```\n- next");
      expect(converter.fromAst(ast)).toBe("• item\n\n  x\n• next");
      expect(
        converter.fromAst(parseMarkdown("- ```\n\n  x\n  ```\n- next"))
      ).toBe("• x\n• next");
    });

    it("indents line breaks inside a list item", () => {
      const ast = parseMarkdown("- one\\\n  two\n- next");
      expect(converter.fromAst(ast)).toBe("• one\n  two\n• next");
      expect(converter.fromAst(parseMarkdown("- one\n  two\n- next"))).toBe(
        "• one\n  two\n• next"
      );
    });
  });

  describe("renderPostable", () => {
    it("passes strings through untouched", () => {
      expect(converter.renderPostable("raw *text*")).toBe("raw *text*");
    });

    it("flattens markdown input", () => {
      expect(converter.renderPostable({ markdown: "**hi** there" })).toBe(
        "hi there"
      );
    });
  });
});
