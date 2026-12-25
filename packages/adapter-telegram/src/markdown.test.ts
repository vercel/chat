import {
  markdownExtractionContract,
  markdownParserContract,
  renderPostableContract,
} from "@chat-adapter/tests";
import { describe, expect, it } from "vitest";
import { parseTelegramText } from "../test/tdlib";
import {
  endsWithOrphanBackslash,
  escapeMarkdownV2,
  TelegramFormatConverter,
  trimToMarkdownV2SafeBoundary,
  truncateForTelegram,
} from "./markdown";

const TABLE_PIPE_PATTERN = /\|.*Name.*\|/;
const TRAILING_TRIPLE_BACKTICK_PATTERN = /```\s*$/;
const BASH_CODE_BLOCK_PATTERN = /```bash\n([\s\S]*?)\n```/;
const ESCAPED_ELLIPSIS_PATTERN = /\\\.\\\.\\\.$/;

// MarkdownV2 reserved characters and the escape character.
// Each must be escaped with a backslash when appearing in normal text.
// https://core.telegram.org/bots/api#markdownv2-style
const MARKDOWNV2_SPECIAL_CHARS = [
  "_",
  "*",
  "[",
  "]",
  "(",
  ")",
  "~",
  "`",
  ">",
  "#",
  "+",
  "-",
  "=",
  "|",
  "{",
  "}",
  ".",
  "!",
  "\\",
];

describe("escapeMarkdownV2", () => {
  for (const char of MARKDOWNV2_SPECIAL_CHARS) {
    it(`escapes the special character ${JSON.stringify(char)}`, () => {
      expect(escapeMarkdownV2(`a${char}b`)).toBe(`a\\${char}b`);
    });
  }

  it("leaves non-special ASCII untouched", () => {
    expect(escapeMarkdownV2("Hello world 123")).toBe("Hello world 123");
  });

  it("leaves unicode characters untouched", () => {
    expect(escapeMarkdownV2("café — €50")).toBe("café — €50");
  });

  it("escapes multiple special characters in one string", () => {
    expect(escapeMarkdownV2("a.b!c(d)")).toBe("a\\.b\\!c\\(d\\)");
  });

  it("handles empty input", () => {
    expect(escapeMarkdownV2("")).toBe("");
  });
});

describe("TelegramFormatConverter", () => {
  const converter = new TelegramFormatConverter();

  markdownParserContract({ name: "telegram", converter });
  markdownExtractionContract({ name: "telegram", converter });
  renderPostableContract({
    name: "telegram",
    converter,
    expectedBold: "*bold*",
  });

  describe("fromAst — inline formatting", () => {
    it("passes plain text through unchanged", () => {
      expect(converter.fromAst(converter.toAst("Hello world"))).toBe(
        "Hello world"
      );
    });

    it("renders bold with single asterisks", () => {
      expect(converter.fromAst(converter.toAst("**bold text**"))).toBe(
        "*bold text*"
      );
    });

    it("renders italic with underscores", () => {
      expect(converter.fromAst(converter.toAst("*italic text*"))).toBe(
        "_italic text_"
      );
    });

    it("renders strikethrough with single tilde", () => {
      expect(converter.fromAst(converter.toAst("~~strikethrough~~"))).toBe(
        "~strikethrough~"
      );
    });

    it("escapes special chars inside bold", () => {
      expect(converter.fromAst(converter.toAst("**Note: important!**"))).toBe(
        "*Note: important\\!*"
      );
    });

    it("escapes special chars inside italic", () => {
      expect(converter.fromAst(converter.toAst("*price: $50.*"))).toBe(
        "_price: $50\\._"
      );
    });

    it("preserves inline code content verbatim", () => {
      expect(converter.fromAst(converter.toAst("Use `const x = 1`"))).toContain(
        "`const x = 1`"
      );
    });

    it("escapes only backtick and backslash inside inline code", () => {
      expect(
        converter
          .fromAst(converter.toAst("Use `foo.bar!` here"))
          .includes("`foo.bar!`")
      ).toBe(true);
    });
  });

  describe("fromAst — code blocks", () => {
    it("wraps code blocks with triple backticks and language", () => {
      const output = converter.fromAst(
        converter.toAst("```js\nconst x = 1;\n```")
      );
      expect(output).toContain("```js");
      expect(output).toContain("const x = 1;");
      expect(output).toMatch(TRAILING_TRIPLE_BACKTICK_PATTERN);
    });

    it("escapes only backtick and backslash inside fenced code", () => {
      const output = converter.fromAst(
        converter.toAst("```\nfoo.bar! + (test) = [ok]\n```")
      );
      // Normal-text special chars must NOT be escaped inside code blocks.
      expect(output).toContain("foo.bar! + (test) = [ok]");
    });

    it("escapes a backslash inside fenced code", () => {
      const output = converter.fromAst(
        converter.toAst("```\npath\\\\to\\\\file\n```")
      );
      expect(output).toContain("\\\\");
    });
  });

  describe("fromAst — links and images", () => {
    it("renders inline links", () => {
      expect(
        converter.fromAst(converter.toAst("[click](https://example.com)"))
      ).toBe("[click](https://example.com)");
    });

    it("escapes only ) and \\ inside the URL", () => {
      const input = "[label](https://example.com/path)";
      expect(converter.fromAst(converter.toAst(input))).toBe(
        "[label](https://example.com/path)"
      );
    });

    it("escapes special chars inside link label text", () => {
      const output = converter.fromAst(
        converter.toAst("[hello!](https://example.com)")
      );
      expect(output).toBe("[hello\\!](https://example.com)");
    });

    it("renders an image as a link to the source", () => {
      const output = converter.fromAst(
        converter.toAst("![alt text](https://example.com/pic.png)")
      );
      expect(output).toContain("alt text");
      expect(output).toContain("https://example.com/pic.png");
    });
  });

  describe("fromAst — block structures", () => {
    it("renders headings as bold (all levels)", () => {
      for (const level of [1, 2, 3, 4, 5, 6]) {
        const hashes = "#".repeat(level);
        const output = converter.fromAst(converter.toAst(`${hashes} Title`));
        expect(output).toBe("*Title*");
      }
    });

    it("renders unordered lists with escaped dashes", () => {
      const output = converter.fromAst(converter.toAst("- one\n- two"));
      expect(output).toContain("\\- one");
      expect(output).toContain("\\- two");
    });

    it("renders ordered lists with escaped periods", () => {
      const output = converter.fromAst(converter.toAst("1. first\n2. second"));
      expect(output).toContain("1\\. first");
      expect(output).toContain("2\\. second");
    });

    it("keeps the start number of ordered lists", () => {
      const output = converter.fromAst(converter.toAst("3. third\n4. fourth"));
      expect(output).toBe("3\\. third\n4\\. fourth");
    });

    it("renders blockquotes with > prefix per line", () => {
      expect(converter.fromAst(converter.toAst("> quoted text"))).toContain(
        ">quoted text"
      );
    });

    it("keeps a quoted blank line between blockquote paragraphs", () => {
      const output = converter.fromMarkdown("> first\n>\n> second\n> third");
      expect(output).toBe(">first\n>\n>second\n>third");
      expect(parseTelegramText(output)).toMatchObject({
        text: "first\n\nsecond\nthird",
        entities: [
          { offset: 0, length: 19, type: { _: "textEntityTypeBlockQuote" } },
        ],
      });
    });

    it("keeps a quoted blank line between a blockquote paragraph and a list", () => {
      expect(
        converter.fromAst(converter.toAst("> intro\n>\n> - one\n> - two"))
      ).toBe(">intro\n>\n>\\- one\n>\\- two");
    });

    it("adds no blank lines for a definition inside a blockquote", () => {
      expect(
        converter.fromAst(
          converter.toAst(
            "> [docs]\n>\n> [docs]: https://example.com/docs\n>\n> after"
          )
        )
      ).toBe(">docs\n>\n>after");
    });

    it("renders thematic break as escaped em-dashes", () => {
      expect(converter.fromAst(converter.toAst("---"))).toBe("———");
    });

    it("converts tables to ASCII code blocks and drops pipe syntax", () => {
      const output = converter.fromAst(
        converter.toAst("| Name | Age |\n|------|-----|\n| Alice | 30 |")
      );
      expect(output).toContain("```");
      expect(output).toContain("Name");
      expect(output).toContain("Alice");
      expect(output).not.toMatch(TABLE_PIPE_PATTERN);
    });
  });

  describe("fromAst — nested formatting", () => {
    it("preserves pairs of reserved characters inside nested entities", () => {
      for (const first of MARKDOWNV2_SPECIAL_CHARS) {
        for (const second of MARKDOWNV2_SPECIAL_CHARS) {
          const output = converter.fromMarkdown(
            `🚀 **bold *a\\${first}\\${second}z***`
          );
          // Entity offsets count UTF-16 units, including both halves of 🚀.
          expect(parseTelegramText(output), output).toMatchObject({
            text: `🚀 bold a${first}${second}z`,
            entities: [
              { offset: 3, length: 9, type: { _: "textEntityTypeBold" } },
              { offset: 8, length: 4, type: { _: "textEntityTypeItalic" } },
            ],
          });
        }
      }
    });

    it("renders bold containing italic", () => {
      // Markdown: **bold _italic_** → MarkdownV2: *bold _italic_*
      const ast = converter.toAst("**bold _italic_**");
      const output = converter.fromAst(ast);
      expect(output).toContain("*");
      expect(output).toContain("_italic_");
    });

    it("renders link containing inline code", () => {
      const output = converter.fromAst(
        converter.toAst("[`code` link](https://example.com)")
      );
      expect(output).toContain("`code`");
      expect(output).toContain("https://example.com");
    });

    it("renders list containing bold", () => {
      const output = converter.fromAst(
        converter.toAst("- **important** one\n- plain two")
      );
      expect(output).toContain("*important*");
      expect(output).toContain("plain two");
    });
  });

  describe("fromAst — edge cases", () => {
    it("handles empty input", () => {
      expect(converter.fromAst(converter.toAst(""))).toBe("");
    });

    it("handles whitespace-only input", () => {
      expect(converter.fromAst(converter.toAst("   "))).toBe("");
    });

    it("trims trailing whitespace", () => {
      const output = converter.fromAst(converter.toAst("Hello\n\n"));
      expect(output.endsWith("\n")).toBe(false);
    });

    it("escapes HTML input literally rather than interpreting it", () => {
      // Telegram MarkdownV2 has no HTML support; raw HTML must not crash.
      const output = converter.fromAst(converter.toAst("<b>hi</b>"));
      expect(parseTelegramText(output)).toMatchObject({
        text: "<b>hi</b>",
        entities: [],
      });
    });
  });

  describe("fromAst — MarkdownV2 validity invariant (corpus)", () => {
    // A realistic LLM-generated response exercising every node type the SDK
    // can produce. The output must be valid MarkdownV2: every special char
    // must either be escaped (\X) or live inside a code block / link URL.
    const LLM_CORPUS = [
      "# Trip Summary: Morocco",
      "",
      "Here's your **personalized** 7-day itinerary. Price: $2,450 per person (all-inclusive)!",
      "",
      "## Day 1 — Arrival in Marrakech",
      "",
      "- Airport pickup at 14:30",
      "- Check-in at *Riad El Fenn* (4-star)",
      "- Welcome dinner: [La Mamounia](https://www.mamounia.com/restaurants)",
      "",
      "> Tip: bring cash — not every souk accepts cards.",
      "",
      "## Day 2 — Atlas Mountains",
      "",
      "1. 08:00 breakfast",
      "2. 09:00 departure (2h drive)",
      "3. Hike to Toubkal base camp",
      "",
      "Pack: `sunscreen`, `hiking boots`, *layers* (temperatures drop ~10°C).",
      "",
      "```bash",
      "# Exchange rate check",
      "curl 'https://api.rates.io/MAD' | jq '.rate'",
      "```",
      "",
      "| Day | Activity | Cost |",
      "|-----|----------|------|",
      "| 1 | Arrival | $200 |",
      "| 2 | Atlas | $350 |",
      "",
      "---",
      "",
      "~~Previous version priced at $2,800~~. New total: **$2,450**.",
    ].join("\n");

    it("produces non-empty output covering every structural element", () => {
      const output = converter.fromAst(converter.toAst(LLM_CORPUS));
      // Sanity — structural elements all present in some form.
      expect(output).toContain("*Trip Summary");
      expect(output).toContain("\\- Airport pickup");
      expect(output).toContain("1\\. 08:00 breakfast");
      expect(output).toContain("_Riad El Fenn_");
      expect(output).toContain(
        "[La Mamounia](https://www.mamounia.com/restaurants)"
      );
      expect(output).toContain(">Tip:");
      expect(output).toContain("```");
      expect(output).toContain("~Previous version");
      expect(output).toContain("———");
    });

    it("keeps prices, punctuation, and the restaurant link when Telegram parses the itinerary", () => {
      const parsed = parseTelegramText(converter.fromMarkdown(LLM_CORPUS));
      expect(parsed.text).toContain(
        "Price: $2,450 per person (all-inclusive)!"
      );
      expect(parsed.entities).toContainEqual(
        expect.objectContaining({
          offset: parsed.text.indexOf("La Mamounia"),
          length: "La Mamounia".length,
          type: {
            _: "textEntityTypeTextUrl",
            url: "https://www.mamounia.com/restaurants",
          },
        })
      );
    });

    it("preserves code block contents verbatim (no over-escaping)", () => {
      const output = converter.fromAst(converter.toAst(LLM_CORPUS));
      const codeBlockMatch = BASH_CODE_BLOCK_PATTERN.exec(output);
      expect(codeBlockMatch).not.toBeNull();
      const codeContent = codeBlockMatch?.[1] ?? "";
      // These symbols must appear literally — MarkdownV2 only escapes ` and \ here.
      expect(codeContent).toContain("'");
      expect(codeContent).toContain("|");
      expect(codeContent).toContain(".");
    });
  });

  describe("renderPostable", () => {
    it("renders a markdown message as MarkdownV2", () => {
      const result = converter.renderPostable({
        markdown: "**bold** and *italic*",
      });
      expect(result).toContain("*bold*");
      expect(result).toContain("_italic_");
    });

    it("renders a markdown table as a code block", () => {
      const result = converter.renderPostable({
        markdown: "| A | B |\n| --- | --- |\n| 1 | 2 |",
      });
      expect(result).toContain("```");
      expect(result).toContain("A");
    });
  });
});

describe("truncateForTelegram", () => {
  it.each([
    ["**bold *nested***", "bold nested"],
    ["[link](https://example.com/a(b))", "link"],
    ["`a*b`", "a*b"],
    ["```js\nfn()\n```", "fn()\n"],
    ["!", "!"],
  ])("keeps only complete %s markup at every cut", (markdown, visible) => {
    const rendered = new TelegramFormatConverter().fromMarkdown(markdown);
    const input = `start ${rendered} extra text`;
    for (let cut = 0; cut <= rendered.length; cut++) {
      const limit = "start ".length + cut + "\\.\\.\\.".length;
      const output = truncateForTelegram(input, limit, "MarkdownV2");
      const kept = cut === rendered.length ? visible : "";
      expect(parseTelegramText(output).text, `cut at ${cut}`).toBe(
        `start ${kept}...`
      );
    }
  });

  it("returns text unchanged when under limit", () => {
    expect(truncateForTelegram("hello", 100, "plain")).toBe("hello");
  });

  it("returns MarkdownV2 that fits the limit unchanged, even with unpaired markers", () => {
    const input = "Hello *world* _italic and bold *bold*";
    expect(truncateForTelegram(input, 4096, "MarkdownV2")).toBe(input);
  });

  it("truncates plain text with literal ellipsis", () => {
    const result = truncateForTelegram("a".repeat(200), 100, "plain");
    expect(result.length).toBe(100);
    expect(result.endsWith("...")).toBe(true);
  });

  it("truncates MarkdownV2 with escaped ellipsis", () => {
    const result = truncateForTelegram("a".repeat(200), 100, "MarkdownV2");
    expect(result.length).toBeLessThanOrEqual(100);
    expect(result.endsWith("\\.\\.\\.")).toBe(true);
  });

  it("strips orphan backslash before ellipsis", () => {
    const input = `${"a".repeat(90)}\\${"b".repeat(50)}`;
    const result = truncateForTelegram(input, 100, "MarkdownV2");
    const beforeEllipsis = result.replace(ESCAPED_ELLIPSIS_PATTERN, "");
    expect(endsWithOrphanBackslash(beforeEllipsis)).toBe(false);
    expect(result.endsWith("\\.\\.\\.")).toBe(true);
  });

  it("handles input that is all special chars", () => {
    const input = ".".repeat(200);
    const rendered = escapeMarkdownV2(input);
    const result = truncateForTelegram(rendered, 100, "MarkdownV2");
    expect(result.length).toBeLessThanOrEqual(100);
    expect(result.endsWith("\\.\\.\\.")).toBe(true);
  });

  it("does not modify plain parseMode messages", () => {
    const input = "Hello *world* _unclosed";
    const result = truncateForTelegram(input, 4096, "plain");
    expect(result).toBe(input);
  });

  it("trims back to before the [ when hard-truncated inside a link URL", () => {
    const prefix = "a".repeat(80);
    const input = `${prefix}[link](https://example.com/${"x".repeat(100)})`;
    const result = truncateForTelegram(input, 100, "MarkdownV2");
    expect(result).toBe(`${prefix}\\.\\.\\.`);
  });

  it("trims at the orphan * when hard-truncated inside bold", () => {
    const input = `${"a".repeat(80)}*${"b".repeat(100)}`;
    const result = truncateForTelegram(input, 100, "MarkdownV2");
    expect(result).toBe(`${"a".repeat(80)}\\.\\.\\.`);
  });

  it("trims at the __ opener when hard-truncated inside underline", () => {
    const input = `__b__ rest ${"z".repeat(100)}`;
    expect(truncateForTelegram(input, 9, "MarkdownV2")).toBe("\\.\\.\\.");
    expect(truncateForTelegram(input, 11, "MarkdownV2")).toBe("__b__\\.\\.\\.");
  });

  it("keeps a rendered link whose URL has odd underscores when the cut lands after it", () => {
    const converter = new TelegramFormatConverter();
    const rendered = converter.renderPostable({
      markdown:
        "body text\n\n[Read more](https://example.com/page?first_param=a&second_param=b&third_param=c)",
    });
    const input = `${rendered} ${"z".repeat(100)}`;
    const result = truncateForTelegram(
      input,
      rendered.length + 6,
      "MarkdownV2"
    );
    expect(result).toBe(`${rendered}\\.\\.\\.`);
    expect(result).toContain("&third_param=c)");
  });

  it("retreats before a partial link at every destination cut", () => {
    const prefix = "before ";
    const link = "[x\\]](https://example.com/a\\)`b\\\\)";
    const input = `${prefix}${link} after ${"z".repeat(100)}`;
    for (
      let cut = prefix.length;
      cut <= prefix.length + link.length + 1;
      cut++
    ) {
      const expected =
        cut < prefix.length + link.length ? prefix : input.slice(0, cut);
      const result = truncateForTelegram(input, cut + 6, "MarkdownV2");
      expect(result, `cut at ${cut}`).toBe(`${expected}\\.\\.\\.`);
      expect(endsWithOrphanBackslash(result)).toBe(false);
    }
  });

  it.each([
    "`code`",
    "```js\ncode\n```",
  ])("retreats before code when cutting through its body or delimiters: %s", (code) => {
    const prefix = "[x](https://example.com/a`b) ";
    const input = `${prefix}${code} ${"z".repeat(100)}`;
    for (let cut = 1; cut < code.length; cut++) {
      expect(
        truncateForTelegram(input, prefix.length + cut + 6, "MarkdownV2"),
        `cut at ${cut}`
      ).toBe(`${prefix}\\.\\.\\.`);
    }
  });
});

describe("trimToMarkdownV2SafeBoundary", () => {
  it.each([
    "*bold* _italic_ ~strike~ `code`",
    "__underline__ and _italic_",
    "```python\nprint(*args, **kwargs)\n```",
    "Result: `` done",
    "``x`` done",
    "`` x\n\n```\ncode\n```",
    "[a] b",
    "see [ref] and *bold*",
    "*b* [x](u) [y] z",
  ])("leaves balanced MarkdownV2 unchanged: %s", (input) => {
    expect(trimToMarkdownV2SafeBoundary(input)).toBe(input);
  });

  it.each([
    ["Hello *world* _italic and bold *bold*", "Hello *world* "],
    ["_oops [x](https://e.co/?a_b=1)", ""],
    ["__b", ""],
    ["_a_ __b__ _c", "_a_ __b__ "],
    ["before [x]", "before "],
    ["before [x](https://e", "before "],
    ["a `", "a "],
    ["a ``", "a "],
    ["a ```js\ncode", "a "],
  ])("drops the unpaired tail of %j", (input, expected) => {
    expect(trimToMarkdownV2SafeBoundary(input)).toBe(expected);
  });

  it.each([
    ["before \\`literal", "before \\`literal"],
    ["before \\\\`unfinished", "before \\\\"],
    ["`a\\`b`", "`a\\`b`"],
    ["```\na\\`b\n```", "```\na\\`b\n```"],
    ["`a``b`", "`a``b`"],
    ["\\*a*", "\\*a"],
    ["\\\\*a", "\\\\"],
    ["\\_a_", "\\_a"],
    ["\\\\_a", "\\\\"],
    ["\\~a~", "\\~a"],
    ["\\\\~a", "\\\\"],
  ])("respects escape parity around delimiters: %j", (input, expected) => {
    expect(trimToMarkdownV2SafeBoundary(input)).toBe(expected);
  });

  describe("link URLs with raw entity-marker characters", () => {
    it.each(["`", "```"])("preserves %s inside a link destination", (ticks) => {
      const input = `before [x](https://example.com/a${ticks}b_*~) after`;
      expect(trimToMarkdownV2SafeBoundary(input)).toBe(input);
    });

    it("preserves an explicit Markdown link with a backtick destination", () => {
      const converter = new TelegramFormatConverter();
      const rendered = converter.renderPostable({
        markdown: "[x](https://example.com/a`b)",
      });
      expect(rendered).toBe("[x](https://example.com/a`b)");
      expect(trimToMarkdownV2SafeBoundary(rendered)).toBe(rendered);
    });

    it("preserves an autolinked bare URL containing a backtick", () => {
      const converter = new TelegramFormatConverter();
      const rendered = converter.renderPostable({
        markdown: "before https://example.com/a`b after",
      });
      expect(rendered).toBe(
        "before [https://example\\.com/a\\`b](https://example.com/a`b) after"
      );
      expect(trimToMarkdownV2SafeBoundary(rendered)).toBe(rendered);
    });

    it.each([
      "`before` [x](https://example.com/a`b) `after`",
      "```js\nbefore\n```\n[x](https://example.com/a`b)\n```js\nafter\n```",
      "before [x\\]](https://example.com/a\\)`b\\\\) after",
      "before [x](https://example.com/a\\`b) after",
      "before [x](https://example.com/a\\\\`b) after",
      "`[x](https://example.com/a\\`b)`",
      "```\n[x](https://example.com/a\\`b)\n```",
    ])("preserves links alongside code and escaped delimiters: %s", (input) => {
      expect(trimToMarkdownV2SafeBoundary(input)).toBe(input);
    });

    it.each([
      "`unfinished",
      "```js\nunfinished",
    ])("does not let URL backticks balance unfinished code: %s", (code) => {
      const prefix = "before [x](https://example.com/a`b) ";
      expect(trimToMarkdownV2SafeBoundary(prefix + code)).toBe(prefix);
    });

    it.each([
      "[x](https://e.co/?a_b=1)",
      "[x](https://e.co/?a_b=1&c_d=2&e_f=3)",
      "text *bold* [x](https://e.co/?a_b=1)",
      "[x](https://e.co/?glob=*.ts&home=~user)",
    ])("preserves a link whose URL contains entity markers: %s", (input) => {
      expect(trimToMarkdownV2SafeBoundary(input)).toBe(input);
    });
  });
});

describe("endsWithOrphanBackslash", () => {
  it("returns true for single trailing backslash", () => {
    expect(endsWithOrphanBackslash("abc\\")).toBe(true);
  });

  it("returns false for double trailing backslash", () => {
    expect(endsWithOrphanBackslash("abc\\\\")).toBe(false);
  });

  it("returns true for triple trailing backslash", () => {
    expect(endsWithOrphanBackslash("abc\\\\\\")).toBe(true);
  });

  it("returns false for no trailing backslash", () => {
    expect(endsWithOrphanBackslash("abc")).toBe(false);
  });

  it("returns false for empty string", () => {
    expect(endsWithOrphanBackslash("")).toBe(false);
  });
});
