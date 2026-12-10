import { parseMarkdown, type Root } from "chat";
import { describe, expect, it } from "vitest";
import {
  astToTelegramPlainText,
  endsWithOrphanBackslash,
  escapeMarkdownV2,
  markdownToTelegramPlainText,
  TelegramFormatConverter,
  trimToMarkdownV2SafeBoundary,
  truncateForTelegram,
} from "./markdown";

const TABLE_PIPE_PATTERN = /\|.*Name.*\|/;
const TRAILING_TRIPLE_BACKTICK_PATTERN = /```\s*$/;
const BASH_CODE_BLOCK_PATTERN = /```bash\n([\s\S]*?)\n```/;
const ESCAPED_ELLIPSIS_PATTERN = /\\\.\\\.\\\.$/;

// All 20 MarkdownV2 special characters per the Telegram Bot API spec.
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
      expect(output).not.toContain("<b>");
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

    it("escapes every in-text MarkdownV2 special character outside code and link URLs", () => {
      const output = converter.fromAst(converter.toAst(LLM_CORPUS));

      // Strip code blocks and link URLs — inside those, different rules apply.
      const withoutCodeBlocks = output.replace(/```[\s\S]*?```/g, "");
      const withoutInlineCode = withoutCodeBlocks.replace(/`[^`]*`/g, "");
      const withoutLinkUrls = withoutInlineCode.replace(/\]\([^)]*\)/g, "]()");

      // For each special char other than the ones that carry markdown
      // structure (* _ ~ [ ] ( ) > ` # whose positions we control), any
      // occurrence in plain text must be preceded by a backslash.
      const TEXT_ONLY_SPECIAL_CHARS = ["+", "=", "{", "}", ".", "!", "|"];
      for (const char of TEXT_ONLY_SPECIAL_CHARS) {
        const pattern = new RegExp(`(?<!\\\\)\\${char}`, "g");
        const matches = withoutLinkUrls.match(pattern);
        expect(
          matches,
          `Found unescaped ${char} in: ${JSON.stringify(withoutLinkUrls)}`
        ).toBeNull();
      }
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
    it("returns a plain string as-is", () => {
      expect(converter.renderPostable("Hello world")).toBe("Hello world");
    });

    it("returns an empty string unchanged", () => {
      expect(converter.renderPostable("")).toBe("");
    });

    it("returns a raw message directly", () => {
      expect(converter.renderPostable({ raw: "raw content" })).toBe(
        "raw content"
      );
    });

    it("renders a markdown message as MarkdownV2", () => {
      const result = converter.renderPostable({
        markdown: "**bold** and *italic*",
      });
      expect(result).toContain("*bold*");
      expect(result).toContain("_italic_");
    });

    it("renders an AST message", () => {
      const ast = converter.toAst("Hello from AST");
      expect(converter.renderPostable({ ast })).toContain("Hello from AST");
    });

    it("renders a markdown table as a code block", () => {
      const result = converter.renderPostable({
        markdown: "| A | B |\n| --- | --- |\n| 1 | 2 |",
      });
      expect(result).toContain("```");
      expect(result).toContain("A");
    });
  });

  describe("toAst", () => {
    it("parses plain text", () => {
      const ast = converter.toAst("Hello world");
      expect(ast.type).toBe("root");
      expect(ast.children.length).toBeGreaterThan(0);
    });

    it("parses bold", () => {
      const ast = converter.toAst("**bold**");
      expect(ast.type).toBe("root");
      expect(ast.children.length).toBeGreaterThan(0);
    });

    it("parses italic", () => {
      const ast = converter.toAst("*italic*");
      expect(ast.type).toBe("root");
      expect(ast.children.length).toBeGreaterThan(0);
    });

    it("parses inline code", () => {
      const ast = converter.toAst("`code`");
      expect(ast.type).toBe("root");
      expect(ast.children.length).toBeGreaterThan(0);
    });
  });

  describe("extractPlainText", () => {
    it("strips bold markers", () => {
      expect(converter.extractPlainText("Hello **world**!")).toBe(
        "Hello world!"
      );
    });

    it("strips italic markers", () => {
      expect(converter.extractPlainText("Hello *world*!")).toBe("Hello world!");
    });

    it("strips strikethrough markers", () => {
      expect(converter.extractPlainText("Hello ~~world~~!")).toBe(
        "Hello world!"
      );
    });

    it("extracts link text", () => {
      expect(
        converter.extractPlainText("Check [this](https://example.com)")
      ).toBe("Check this");
    });

    it("preserves inline code content", () => {
      expect(converter.extractPlainText("Use `const x = 1`")).toContain(
        "const x = 1"
      );
    });

    it("preserves code block content", () => {
      expect(converter.extractPlainText("```js\nconst x = 1;\n```")).toContain(
        "const x = 1;"
      );
    });

    it("returns plain text unchanged", () => {
      expect(converter.extractPlainText("Hello world")).toBe("Hello world");
    });

    it("returns empty string unchanged", () => {
      expect(converter.extractPlainText("")).toBe("");
    });

    it("strips all formatting from complex input", () => {
      const result = converter.extractPlainText(
        "**Bold** and *italic* with [link](https://x.com)"
      );
      expect(result).toContain("Bold");
      expect(result).toContain("italic");
      expect(result).toContain("link");
      expect(result).not.toContain("**");
      expect(result).not.toContain("](");
    });
  });
});

describe("truncateForTelegram", () => {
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

  it("drops a link destination from plain text when the cut would split it", () => {
    const text =
      "Read the docs (https://example.com/guide/getting-started) today";
    expect(truncateForTelegram(text, 40, "plain")).toBe("Read the docs...");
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

function plain(markdown: string): string {
  return markdownToTelegramPlainText(markdown).trim();
}

function plainAst(ast: Root): string {
  return astToTelegramPlainText(ast).trim();
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const nested of Object.values(value)) {
      deepFreeze(nested);
    }
    Object.freeze(value);
  }
  return value;
}

describe("plain-text fallback", () => {
  it("keeps the destination of a labeled link", () => {
    expect(plain("See [the docs](https://x.dev)")).toBe(
      "See the docs (https://x.dev)"
    );
    expect(plain("[**Bold** docs](https://x.dev)")).toBe(
      "Bold docs (https://x.dev)"
    );
    expect(plain("- [Guide](https://x.dev/guide)\n- Tips")).toBe(
      "Guide (https://x.dev/guide)\nTips"
    );
  });

  it("writes a link whose text is its address once", () => {
    expect(plain("Go to https://x.dev/a now")).toBe(
      "Go to https://x.dev/a now"
    );
    expect(plain("Go to <https://x.dev>")).toBe("Go to https://x.dev");
    expect(plain("Go to [https://x.dev](https://x.dev)")).toBe(
      "Go to https://x.dev"
    );
    expect(plain("Go to [](https://x.dev)")).toBe("Go to https://x.dev");
    expect(plain("Go to www.x.dev")).toBe("Go to www.x.dev");
    expect(plain("Email help@x.dev")).toBe("Email help@x.dev");
    expect(plain("Email <help@x.dev>")).toBe("Email help@x.dev");
  });

  it("keeps the destination when the text only resembles the address", () => {
    expect(plain("[localhost:3000](http://localhost:3000)")).toBe(
      "localhost:3000 (http://localhost:3000)"
    );
    expect(plain("[wiki](http://wiki)")).toBe("wiki (http://wiki)");
    expect(plain("[ftp.x.dev](http://ftp.x.dev)")).toBe(
      "ftp.x.dev (http://ftp.x.dev)"
    );
    expect(plain("[support](mailto:support)")).toBe("support (mailto:support)");
    expect(plain("[www.x.dev](https://www.x.dev)")).toBe(
      "www.x.dev (https://www.x.dev)"
    );
  });

  it("writes an uppercase www. or email address once", () => {
    expect(plain("Go to WWW.X.dev")).toBe("Go to WWW.X.dev");
    expect(plain("Email Help@X.dev")).toBe("Email Help@X.dev");
  });

  it("trims the link text before joining it with the destination", () => {
    expect(plain("[  spaced  ](https://x.dev)")).toBe("spaced (https://x.dev)");
    expect(plain("Go to [ ](https://x.dev) now")).toBe(
      "Go to https://x.dev now"
    );
  });

  it("keeps the destination of a reference-style link", () => {
    expect(plain("See [the docs][1] now\n\n[1]: https://x.dev")).toBe(
      "See the docs (https://x.dev) now"
    );
    expect(plain("See [Docs][] now\n\n[docs]: https://x.dev")).toBe(
      "See Docs (https://x.dev) now"
    );
    expect(
      plain("See [the docs] now\n\n[The Docs]: https://x.dev 'Title'")
    ).toBe("See the docs (https://x.dev) now");
    expect(plain("[1]: https://x.dev\n\nSee [the docs][1] now")).toBe(
      "See the docs (https://x.dev) now"
    );
  });

  it("resolves a reference to its own definition", () => {
    expect(
      plain(
        "[a][one] and [b][two]\n\n[one]: https://one.dev\n[two]: https://two.dev"
      )
    ).toBe("a (https://one.dev) and b (https://two.dev)");
    expect(
      plain("[a][1]\n\n[1]: https://first.dev\n[1]: https://second.dev")
    ).toBe("a (https://first.dev)");
    expect(plain("> [a][q]\n>\n> [q]: https://q.dev\n\nafter [b][q]")).toBe(
      "a (https://q.dev)\n\nafter b (https://q.dev)"
    );
  });

  it("writes a reference with no definition as its text", () => {
    const ast: Root = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "See " },
            {
              type: "linkReference",
              identifier: "missing",
              referenceType: "full",
              children: [{ type: "text", value: "the docs" }],
            },
            { type: "text", value: " and " },
            {
              type: "imageReference",
              identifier: "missing",
              referenceType: "full",
              alt: "logo",
            },
          ],
        },
      ],
    };
    expect(plainAst(ast)).toBe("See the docs and logo");
  });

  it("keeps the address of an image", () => {
    expect(plain("![logo](https://x.dev/a.png)")).toBe(
      "logo (https://x.dev/a.png)"
    );
    expect(plain("Look: ![](https://x.dev/a.png)")).toBe(
      "Look: https://x.dev/a.png"
    );
    expect(plain("![logo][img]\n\n[img]: https://x.dev/a.png")).toBe(
      "logo (https://x.dev/a.png)"
    );
  });

  it("writes an image with no alt text as its address", () => {
    const ast: Root = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "Look: " },
            { type: "image", url: "https://x.dev/a.png" },
            { type: "text", value: " and " },
            { type: "image", url: "https://x.dev/b.png", alt: null },
          ],
        },
      ],
    };
    expect(plainAst(ast)).toBe(
      "Look: https://x.dev/a.png and https://x.dev/b.png"
    );
  });

  it("writes a linked image as its alt text and the link destination", () => {
    expect(plain("[![logo](https://x.dev/a.png)](https://x.dev)")).toBe(
      "logo (https://x.dev)"
    );
  });

  it("leaves out a destination that can't be opened from a chat", () => {
    expect(plain("[see below](#section)")).toBe("see below");
    expect(plain("[the guide](/docs/guide)")).toBe("the guide");
    expect(plain("[the guide](docs/guide.md)")).toBe("the guide");
    expect(plain("![chart](/img/chart.png)")).toBe("chart");
    expect(plain("![dot](data:image/png;base64,iVBORw0KGgo=)")).toBe("dot");
    expect(plain("Back to top [](#top)")).toBe("Back to top");
    expect(plain("![dot](DATA:image/png;base64,iVBORw0KGgo=)")).toBe("dot");
  });

  it("keeps a destination with a scheme other than http", () => {
    expect(plain("[call us](tel:+15550100)")).toBe("call us (tel:+15550100)");
    expect(plain("[write us](mailto:help@x.dev)")).toBe(
      "write us (mailto:help@x.dev)"
    );
    expect(plain("[cdn](//cdn.x.dev/a.js)")).toBe("cdn (//cdn.x.dev/a.js)");
    expect(plain("[shout](HTTPS://X.DEV/A)")).toBe("shout (HTTPS://X.DEV/A)");
  });

  it("does not change the input AST", () => {
    const markdown = [
      "See [the docs](https://x.dev) and ![logo](https://x.dev/a.png)",
      "- [Guide][g]\n- **Bold** tip",
      "[g]: https://x.dev/guide",
    ].join("\n\n");
    const ast = parseMarkdown(markdown);
    const before = JSON.stringify(ast);
    // Module code is strict, so a write to the frozen AST throws.
    expect(plainAst(deepFreeze(ast))).toBe(
      [
        "See the docs (https://x.dev) and logo (https://x.dev/a.png)",
        "Guide (https://x.dev/guide)\nBold tip",
      ].join("\n\n")
    );
    expect(JSON.stringify(ast)).toBe(before);
  });

  it("renders an AST that holds values that can't be cloned", () => {
    const ast = parseMarkdown("See [the docs](https://x.dev) now");
    const paragraph = ast.children[0];
    if (paragraph?.type !== "paragraph") {
      throw new Error("Expected a paragraph");
    }
    const data = { render: () => "rendered" };
    paragraph.data = data;
    for (const child of paragraph.children) {
      child.data = data;
    }
    expect(plainAst(ast)).toBe("See the docs (https://x.dev) now");
    expect(paragraph.data).toBe(data);
  });
});
