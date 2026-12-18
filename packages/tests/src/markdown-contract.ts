import {
  type BaseFormatConverter,
  blockquote,
  type Content,
  emphasis,
  type FormatConverter,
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

const TEST_BOT_MENTION_WITH_WHITESPACE_REGEX = /@test-bot\s+hi there/;

export interface MarkdownParserContractDescriptor {
  converter: Pick<FormatConverter, "toAst">;
  name: string;
}

/** Check inbound Markdown structure without requiring a particular output format. */
export function markdownParserContract({
  name,
  converter,
}: MarkdownParserContractDescriptor): void {
  describe(`Markdown parsing (${name})`, () => {
    for (const [source, node] of [
      ["Hello world", text("Hello world")],
      ["**bold**", strong([text("bold")])],
      ["*italic*", emphasis([text("italic")])],
      ["`code`", inlineCode("code")],
    ] as const) {
      it(`parses ${source} into a ${node.type} node`, () => {
        expect(converter.toAst(source)).toMatchObject(
          root([paragraph([node])])
        );
      });
    }

    it("parses empty text as an empty root", () => {
      expect(converter.toAst("")).toMatchObject(root([]));
    });

    it("preserves formatting, links, code, and lists in inbound markdown", () => {
      const ast = converter.toAst(
        "**bold** _italic_ [link](https://example.com)\n\n```ts\ncode\n```\n\n- ~~removed~~"
      );
      expect(ast).toMatchObject({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "strong", children: [{ type: "text", value: "bold" }] },
              { type: "text", value: " " },
              {
                type: "emphasis",
                children: [{ type: "text", value: "italic" }],
              },
              { type: "text", value: " " },
              {
                type: "link",
                url: "https://example.com",
                children: [{ type: "text", value: "link" }],
              },
            ],
          },
          { type: "code", lang: "ts", value: "code" },
          {
            type: "list",
            ordered: false,
            children: [
              {
                type: "listItem",
                children: [
                  {
                    type: "paragraph",
                    children: [
                      {
                        type: "delete",
                        children: [{ type: "text", value: "removed" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
    });
  });
}

export interface RenderPostableContractDescriptor {
  converter: Pick<BaseFormatConverter, "renderPostable" | "toAst">;
  /** Exact platform output for `**bold**`, both alone and before plain text. */
  expectedBold: string;
  name: string;
}

/** Check text postables without assuming that the platform renders Markdown. */
export function renderPostableContract({
  converter,
  expectedBold,
  name,
}: RenderPostableContractDescriptor): void {
  describe(`renderPostable (${name})`, () => {
    it("passes strings through without parsing Markdown", () => {
      expect(converter.renderPostable("Hello world")).toBe("Hello world");
      expect(converter.renderPostable("raw *text*")).toBe("raw *text*");
      expect(converter.renderPostable("  **bold**  ")).toBe("  **bold**  ");
    });

    it("preserves the empty string", () => {
      expect(converter.renderPostable("")).toBe("");
    });

    it("preserves raw markup and whitespace", () => {
      const raw = "  **bold**  ";
      expect(converter.renderPostable({ raw })).toBe(raw);
    });

    it("renders Markdown in the platform format", () => {
      expect(converter.renderPostable({ markdown: "**bold**" })).toBe(
        expectedBold
      );
      expect(converter.renderPostable({ markdown: "**bold** text" })).toBe(
        `${expectedBold} text`
      );
    });

    it("renders a plain AST", () => {
      const ast = root([paragraph([text("AST content")])]);
      expect(converter.renderPostable({ ast })).toBe("AST content");
    });

    it("renders a parsed message as an AST", () => {
      const ast = converter.toAst("Hello from AST");
      expect(converter.renderPostable({ ast })).toBe("Hello from AST");
    });

    it("renders a formatted AST in the platform format", () => {
      const ast = root([paragraph([strong([text("bold")]), text(" text")])]);
      expect(converter.renderPostable({ ast })).toBe(`${expectedBold} text`);
    });
  });
}

export interface MarkdownExtractionContractDescriptor {
  converter: Pick<FormatConverter, "extractPlainText">;
  name: string;
}

/** Check plain text extraction from standard Markdown, independent of outbound syntax. */
export function markdownExtractionContract({
  name,
  converter,
}: MarkdownExtractionContractDescriptor): void {
  describe(`extractPlainText (${name})`, () => {
    for (const [label, input, expected] of [
      ["empty string", "", ""],
      ["plain text", "Hello world", "Hello world"],
      ["bold before plain text", "**bold** text", "bold text"],
      ["bold", "Hello **world**!", "Hello world!"],
      ["italic", "Hello *world*!", "Hello world!"],
      ["underscore emphasis", "Hello _world_!", "Hello world!"],
      ["strikethrough", "Hello ~~world~~!", "Hello world!"],
      ["link label", "Check [this](https://example.com)", "Check this"],
      ["inline code", "Use `const x = 1`", "Use const x = 1"],
      ["code block", "```js\nconst x = 1;\n```", "const x = 1;"],
      [
        "mixed formatting",
        "**Bold** and *italic* with [link](https://x.com)",
        "Bold and italic with link",
      ],
    ] as const) {
      it(`extracts ${label}`, () => {
        expect(converter.extractPlainText(input)).toBe(expected);
      });
    }
  });
}

export interface MarkdownBlocksContractDescriptor {
  /** Discord requires a space after the quote marker even on a blank line. */
  blankQuote: ">" | "> ";
  bullet: "-" | "•";
  converter: Pick<BaseFormatConverter, "toAst" | "fromAst" | "fromMarkdown">;
  name: string;
  preserveCodeLanguage: boolean;
}

/** Check code, thematic breaks, quote prefixes, and list indentation in Markdown. */
export function markdownBlocksContract({
  name,
  converter,
  blankQuote,
  bullet,
  preserveCodeLanguage,
}: MarkdownBlocksContractDescriptor): void {
  function roundTrip(input: string) {
    return converter.fromAst(converter.toAst(input));
  }

  describe(`Markdown blocks (${name})`, () => {
    it("keeps inline code in a paragraph", () => {
      expect(roundTrip("Use `const x = 1`")).toBe("Use `const x = 1`");
    });

    it("keeps fenced code with and without a language hint", () => {
      expect(roundTrip("```\nconst x = 1;\n```")).toBe(
        "```\nconst x = 1;\n```"
      );
      const withLanguage = "```js\nconst x = 1;\n```";
      expect(roundTrip(withLanguage)).toBe(
        preserveCodeLanguage ? withLanguage : "```\nconst x = 1;\n```"
      );
    });

    it("preserves a thematic break between paragraphs", () => {
      const input = "text\n\n---\n\nmore";
      expect(roundTrip(input)).toBe(input);
    });
  });

  describe(`block quotes (${name})`, () => {
    it("preserves a single quoted line", () => {
      expect(roundTrip("> quoted text")).toBe("> quoted text");
    });

    it("prefixes a lazy continuation line", () => {
      expect(roundTrip("> line one\nline two")).toBe("> line one\n> line two");
    });

    it("quotes every line of a multi-line paragraph", () => {
      expect(roundTrip("> line one\n> line two")).toBe(
        "> line one\n> line two"
      );
    });

    it("skips empty children before quoted paragraphs", () => {
      expect(
        roundTrip("> [foo]: https://example.com\n>\n> first\n>\n> second")
      ).toBe(`> first\n${blankQuote}\n> second`);
    });

    it("omits trailing empty quote lines", () => {
      expect(roundTrip("> text\n>\n> [foo]: https://example.com")).toBe(
        "> text"
      );
    });

    it("quotes the blank line between paragraphs", () => {
      expect(roundTrip("> first paragraph\n>\n> second paragraph")).toBe(
        `> first paragraph\n${blankQuote}\n> second paragraph`
      );
    });

    it("quotes every list item", () => {
      expect(roundTrip("> - a\n> - b")).toBe(`> ${bullet} a\n> ${bullet} b`);
    });

    it("prefixes nested quotes and fenced code on every line", () => {
      const input = [
        "> outer",
        ">",
        "> > inner one",
        "> >",
        "> > inner two",
        ">",
        "> ```",
        "> line one",
        "> line two",
        "> ```",
      ].join("\n");
      expect(roundTrip(input)).toBe(
        [
          "> outer",
          blankQuote,
          "> > inner one",
          `> ${blankQuote}`,
          "> > inner two",
          blankQuote,
          "> ```",
          "> line one",
          "> line two",
          "> ```",
        ].join("\n")
      );
    });

    it("treats carriage returns as line breaks in quoted code", () => {
      expect(roundTrip("> ```\r> first\r>\r> second\r> ```")).toBe(
        ["> ```", "> first", blankQuote, "> second", "> ```"].join("\n")
      );
    });
  });

  describe(`lists (${name})`, () => {
    it("round-trips unordered lists with platform bullets", () => {
      expect(roundTrip("- item 1\n- item 2")).toBe(
        `${bullet} item 1\n${bullet} item 2`
      );
    });

    it("round-trips ordered lists", () => {
      expect(roundTrip("1. first\n2. second")).toBe("1. first\n2. second");
    });

    it("indents nested unordered lists", () => {
      expect(converter.fromMarkdown("- parent\n  - child 1\n  - child 2")).toBe(
        `${bullet} parent\n  ${bullet} child 1\n  ${bullet} child 2`
      );
    });

    it("indents nested ordered lists", () => {
      const input = "1. first\n   1. sub-first\n   2. sub-second\n2. second";
      expect(converter.fromMarkdown(input)).toBe(input);
    });

    it("indents three levels of lists", () => {
      expect(
        converter.fromMarkdown("- level 1\n  - level 2\n    - level 3")
      ).toBe(`${bullet} level 1\n  ${bullet} level 2\n    ${bullet} level 3`);
    });

    it("aligns sibling items", () => {
      expect(converter.fromMarkdown("- item 1\n- item 2\n- item 3")).toBe(
        `${bullet} item 1\n${bullet} item 2\n${bullet} item 3`
      );
    });

    it("indents unordered items under an ordered parent", () => {
      expect(
        converter.fromMarkdown("1. first\n   - sub a\n   - sub b\n2. second")
      ).toBe(`1. first\n   ${bullet} sub a\n   ${bullet} sub b\n2. second`);
    });
  });
}

export interface PlainTextRenderingContractDescriptor {
  converter: Pick<BaseFormatConverter, "fromAst" | "fromMarkdown">;
  name: string;
}

/** Check links, images, and inline quotes without prescribing line breaks between blocks. */
export function plainTextRenderingContract({
  name,
  converter,
}: PlainTextRenderingContractDescriptor): void {
  describe(`plain text rendering (${name})`, () => {
    const url = "https://chat-sdk.dev";
    const image = `${url}/a.png`;
    for (const [label, markdown, expected] of [
      ["a labeled link", `[docs](${url})`, `docs (${url})`],
      ["a bare link", url, url],
      ["an autolink", `<${url}>`, url],
      ["an image", `See ![chart](${image}) here`, `See chart (${image}) here`],
      ["an image without alt text", `![](${image})`, image],
      ["a linked image", `[![chart](${image})](${url})`, `chart (${url})`],
      ["a linked image without alt text", `[![](${image})](${url})`, url],
      [
        "a formatted linked image",
        `[**![chart](${image})**](${url})`,
        `chart (${url})`,
      ],
      ["a quoted paragraph", "> Just one.", "Just one."],
      ["an empty quote", ">", ""],
      ["a quote with a definition", `> [a]: ${url}\n>\n> Text.`, "Text."],
      ["a quote containing only a definition", `> [a]: ${url}`, ""],
    ] as const) {
      it(`flattens ${label}`, () => {
        expect(converter.fromAst(parseMarkdown(markdown))).toBe(expected);
        expect(converter.fromMarkdown(markdown)).toBe(expected);
      });
    }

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

    it("keeps inline children of a quote together", () => {
      const ast = root([
        blockquote([text("Hello "), strong([text("world")]), text("!")]),
      ]);
      expect(converter.fromAst(ast)).toBe("Hello world!");
    });

    const inlineCases: [Content, string][] = [
      [text("a"), "aa"],
      [emphasis([text("a")]), "aa"],
      [strong([text("a")]), "aa"],
      [strikethrough([text("a")]), "aa"],
      [inlineCode("a"), "aa"],
      [link(url, [text("docs")]), `docs (${url})docs (${url})`],
      [
        {
          type: "linkReference",
          identifier: "a",
          referenceType: "full",
          children: [text("a")],
        },
        "aa",
      ],
      [{ type: "image", url: image, alt: "a" }, `a (${image})a (${image})`],
      [
        {
          type: "imageReference",
          identifier: "a",
          referenceType: "full",
          alt: "a",
        },
        "aa",
      ],
    ];
    for (const [node, expected] of inlineCases) {
      it(`joins adjacent ${node.type} nodes in a quote without spaces`, () => {
        expect(converter.fromAst(root([blockquote([node, node])]))).toBe(
          expected
        );
      });
    }
  });
}

export interface MarkdownConverterContractDescriptor {
  converter: FormatConverter & Pick<BaseFormatConverter, "renderPostable">;
  name: string;
}

/** Includes the parser contract plus Markdown rendering, plain text, mentions, and round trips. */
export function markdownConverterContract(
  descriptor: MarkdownConverterContractDescriptor
): void {
  const { name, converter } = descriptor;
  markdownParserContract(descriptor);
  markdownExtractionContract(descriptor);
  renderPostableContract({ name, converter, expectedBold: "**bold**" });
  describe(`Markdown conversion (${name})`, () => {
    describe("fromAst", () => {
      it("should render plain text", () => {
        const ast = root([paragraph([text("Hello world")])]);
        const result = converter.fromAst(ast);
        expect(result).toBe("Hello world");
      });

      it("should render bold text", () => {
        const ast = root([paragraph([strong([text("bold")])])]);
        const result = converter.fromAst(ast);
        expect(result).toBe("**bold**");
      });

      it("should render italic text", () => {
        const ast = root([paragraph([emphasis([text("italic")])])]);
        const result = converter.fromAst(ast);
        expect(result).toBe("*italic*");
      });
    });

    describe("extractPlainText", () => {
      it("should parse @mentions", () => {
        const result = converter.extractPlainText(
          "Hey @username, check this out"
        );
        expect(result).toContain("@username");
      });

      it("should extract text from markdown", () => {
        const result = converter.extractPlainText("**bold** and _italic_");
        expect(result).toBe("bold and italic");
      });

      it("should preserve @mentions", () => {
        const result = converter.extractPlainText("Hey @user, **thanks**!");
        expect(result).toContain("@user");
        expect(result).toContain("thanks");
      });

      it("should preserve whitespace after newline-separated @mentions", () => {
        const result = converter.extractPlainText("@test-bot\nhi there");
        expect(result).toMatch(TEST_BOT_MENTION_WITH_WHITESPACE_REGEX);
      });

      it("should extract text from code blocks", () => {
        const result = converter.extractPlainText("```\ncode\n```");
        expect(result).toContain("code");
      });
    });

    describe("roundtrip", () => {
      it("should roundtrip simple text", () => {
        const original = "Hello world";
        const ast = converter.toAst(original);
        const result = converter.fromAst(ast);
        expect(result).toBe(original);
      });

      it("should roundtrip markdown with formatting", () => {
        const original = "**bold** and *italic*";
        const ast = converter.toAst(original);
        const result = converter.fromAst(ast);
        // Different emphasis markers are equivalent, but dropping the formatting isn't.
        expect(parseMarkdown(result)).toMatchObject(
          root([
            paragraph([
              strong([text("bold")]),
              text(" and "),
              emphasis([text("italic")]),
            ]),
          ])
        );
      });
    });
  });
}
