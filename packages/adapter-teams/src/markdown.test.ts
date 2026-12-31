import {
  markdownBlocksContract,
  markdownExtractionContract,
  renderPostableContract,
} from "@chat-adapter/tests";
import { parseMarkdown, toPlainText } from "chat";
import { describe, expect, it, vi } from "vitest";
import { TeamsFormatConverter } from "./markdown";

describe("TeamsFormatConverter", () => {
  const converter = new TeamsFormatConverter();

  markdownBlocksContract({
    name: "teams",
    converter,
    preserveCodeLanguage: true,
    blankQuote: ">",
    bullet: "-",
  });
  markdownExtractionContract({ name: "teams", converter });
  renderPostableContract({
    name: "teams",
    converter,
    expectedBold: "**bold**",
  });

  const image = "https://example.com/a.png";
  it.each([
    [`See ![chart](${image}) now`, `See [chart](${image}) now`],
    [`![](${image})`, image],
    [`[![chart](${image})](https://x.test)`, "[chart](https://x.test)"],
    [`![a \\] b](${image})`, `[a \\] b](${image})`],
  ])("renders the image in %s", (markdown, expected) => {
    expect(converter.renderPostable({ markdown })).toBe(expected);
  });

  describe("fromAst (AST -> Teams format)", () => {
    it("should convert bold", () => {
      const ast = converter.toAst("**bold text**");
      const result = converter.fromAst(ast);
      expect(result).toContain("**bold text**");
    });

    it("should convert italic", () => {
      const ast = converter.toAst("_italic text_");
      const result = converter.fromAst(ast);
      expect(result).toContain("_italic text_");
    });

    it("should convert strikethrough", () => {
      const ast = converter.toAst("~~strikethrough~~");
      const result = converter.fromAst(ast);
      expect(result).toContain("~~strikethrough~~");
    });

    it("should convert links to markdown format", () => {
      const ast = converter.toAst("[link text](https://example.com)");
      const result = converter.fromAst(ast);
      expect(result).toContain("[link text](https://example.com)");
    });

    it("should quote every list item inside a blockquote", () => {
      const ast = converter.toAst(
        [
          "> Thanks for asking.",
          ">",
          "> You can change the default region in your settings.",
          ">",
          "> 1. Open **Settings**.",
          "> 2. Pick a region under **Region**.",
          "> 3. Click **Save**.",
          ">",
          "> New projects use the new region.",
        ].join("\n")
      );
      const result = converter.fromAst(ast);
      expect(result).toBe(
        [
          "> Thanks for asking.",
          ">",
          "> You can change the default region in your settings.",
          ">",
          "> 1. Open **Settings**.",
          "> 2. Pick a region under **Region**.",
          "> 3. Click **Save**.",
          ">",
          "> New projects use the new region.",
        ].join("\n")
      );
      const reparsed = converter.toAst(result);
      expect(reparsed.children).toHaveLength(1);
      expect(reparsed.children[0]).toMatchObject({
        type: "blockquote",
        children: [
          { type: "paragraph" },
          { type: "paragraph" },
          { type: "list", ordered: true, children: [{}, {}, {}] },
          { type: "paragraph" },
        ],
      });
    });

    it("should keep a quote under an ordered item that doesn't start at 1", () => {
      const markdown = "- parent\n\n  10. > first\n      >\n      > second";
      const result = converter.fromMarkdown(markdown);
      expect(result).toBe(markdown);
      expect(converter.toAst(result).children[0]).toMatchObject({
        type: "list",
        children: [
          {
            type: "listItem",
            children: [
              { type: "paragraph" },
              {
                type: "list",
                start: 10,
                children: [{ children: [{ type: "blockquote" }] }],
              },
            ],
          },
        ],
      });
    });

    it("should keep a multi-line blockquote inside its list item", () => {
      const ast = converter.toAst("- > first line\n  >\n  > second line");
      const result = converter.fromAst(ast);
      expect(result).toBe("- > first line\n  >\n  > second line");
      expect(converter.toAst(result).children).toMatchObject([
        {
          type: "list",
          children: [
            {
              type: "listItem",
              children: [
                {
                  type: "blockquote",
                  children: [{ type: "paragraph" }, { type: "paragraph" }],
                },
              ],
            },
          ],
        },
      ]);
    });

    it("should keep every line of a code block inside its list item", () => {
      const markdown = "- item\n\n  ```\n  x\n  ```\n- next";
      const result = converter.fromMarkdown(markdown);
      expect(result).toBe(markdown);
      expect(converter.toAst(result).children[0]).toMatchObject({
        type: "list",
        children: [
          { type: "listItem", children: [{}, { type: "code", value: "x" }] },
          { type: "listItem" },
        ],
      });
    });

    it("should preserve @mentions as text", () => {
      const ast = converter.toAst("Hello @someone");
      const result = converter.fromAst(ast);
      expect(result).toBe("Hello @someone");
    });

    it("should not turn email addresses into mentions", () => {
      const result = converter.renderPostable({
        raw: "email user@example.com",
      });
      expect(result).toContain("user@example.com");
      expect(result).not.toContain("<at>example</at>");
    });

    it("should not mangle an @handle inside a url", () => {
      const result = converter.renderPostable({
        raw: "see https://github.com/@vercel",
      });
      expect(result).toContain("https://github.com/@vercel");
      expect(result).not.toContain("<at>vercel</at>");
    });
  });

  describe("toAst (Teams HTML -> AST)", () => {
    it("should convert <at> mentions to @mentions", () => {
      const text = converter.extractPlainText("<at>John</at> said hi");
      expect(text).toContain("@John");
    });

    it("should convert <b> tags to bold", () => {
      const ast = converter.toAst("<b>bold</b>");
      expect(ast.type).toBe("root");
      const result = converter.fromAst(ast);
      expect(result).toContain("**bold**");
    });

    it("should convert <strong> tags to bold", () => {
      const ast = converter.toAst("<strong>bold</strong>");
      const result = converter.fromAst(ast);
      expect(result).toContain("**bold**");
    });

    it("should convert <i> tags to italic", () => {
      const ast = converter.toAst("<i>italic</i>");
      const result = converter.fromAst(ast);
      expect(result).toContain("_italic_");
    });

    it("should convert <em> tags to italic", () => {
      const ast = converter.toAst("<em>italic</em>");
      const result = converter.fromAst(ast);
      expect(result).toContain("_italic_");
    });

    it("should convert <s> tags to strikethrough", () => {
      const ast = converter.toAst("<s>struck</s>");
      const result = converter.fromAst(ast);
      expect(result).toContain("~~struck~~");
    });

    it("should convert <a> tags to links", () => {
      const ast = converter.toAst('<a href="https://example.com">link</a>');
      const result = converter.fromAst(ast);
      expect(result).toContain("[link](https://example.com)");
    });

    it("should convert <code> tags to inline code", () => {
      const ast = converter.toAst("<code>const x</code>");
      const result = converter.fromAst(ast);
      expect(result).toContain("`const x`");
    });

    it("should convert <pre> tags to code blocks", () => {
      const ast = converter.toAst("<pre>const x = 1;</pre>");
      const result = converter.fromAst(ast);
      expect(result).toContain("```");
      expect(result).toContain("const x = 1;");
    });

    it("should strip remaining HTML tags", () => {
      const text = converter.extractPlainText("<div><span>hello</span></div>");
      expect(text).toBe("hello");
    });

    it("should decode HTML entities", () => {
      const text = converter.extractPlainText(
        "&lt;b&gt;not bold&lt;/b&gt; &amp; &quot;quoted&quot;"
      );
      expect(text).toContain("<b>");
      expect(text).toContain("&");
      expect(text).toContain('"quoted"');
    });
  });

  describe("renderPostable", () => {
    it("should preserve @mentions in plain strings", () => {
      const result = converter.renderPostable("Hello @user");
      expect(result).toBe("Hello @user");
    });

    it("should preserve @mentions in raw messages", () => {
      const result = converter.renderPostable({ raw: "Hello @user" });
      expect(result).toBe("Hello @user");
    });

    it.each([
      "Hi @Alex Smith, meet @someone",
      "[user@example.com](mailto:user@example.com) and [@someone](https://example.com/@someone)",
      "Use `@someone` or **@Alex Smith**",
      "```text\n@Alex Smith\n```",
    ])("preserves names and formatting in %j", (text) => {
      for (const message of [
        text,
        { raw: text },
        { markdown: text },
        { ast: converter.toAst(text) },
      ]) {
        expect(converter.renderPostable(message)).toBe(text);
      }
    });

    it("preserves explicit mention markup in raw text", () => {
      const text = "Hi <at>Alex Smith</at>";
      expect(converter.renderPostable(text)).toBe(text);
      expect(converter.renderPostable({ raw: text })).toBe(text);
    });

    it("decodes incoming full-name mentions without recreating markup", () => {
      const ast = converter.toAst("Hi <at>Alex Smith</at>");
      expect(converter.fromAst(ast)).toBe("Hi @Alex Smith");
    });

    it("should render markdown messages", () => {
      const result = converter.renderPostable({
        markdown: "Hello **world**",
      });
      expect(result).toContain("**world**");
    });

    it("should render AST messages", () => {
      const ast = converter.toAst("Hello **world**");
      const result = converter.renderPostable({ ast });
      expect(result).toContain("**world**");
    });
  });

  describe("table rendering", () => {
    it("should render markdown tables as GFM tables", () => {
      const result = converter.fromMarkdown(
        "| Name | Age |\n|------|-----|\n| Alice | 30 |"
      );
      expect(result).toContain("| Name | Age |");
      expect(result).toContain("| --- | --- |");
      expect(result).toContain("| Alice | 30 |");
    });

    it("should render tables with pipe syntax", () => {
      const result = converter.fromMarkdown("| A | B |\n|---|---|\n| 1 | 2 |");
      expect(result).toContain("|");
      expect(result).not.toContain("```");
    });
  });

  describe("HTML conversion", () => {
    it.each([
      ["<at>John</at> said hi", "@John said hi"],
      ["<b>bold</b>", "**bold**"],
      ["<strong>bold</strong>", "**bold**"],
      ["<i>italic</i>", "_italic_"],
      ["<em>italic</em>", "_italic_"],
      ["<s>struck</s>", "~~struck~~"],
      ['<a href="https://example.com">link</a>', "[link](https://example.com)"],
      ["<code>const x</code>", "`const x`"],
      ["<pre>const x = 1;</pre>", "```\nconst x = 1;\n```"],
      ["<div><span>hello</span></div>", "hello"],
      ["Hi <at>Alex Smith</at>", "Hi @Alex Smith"],
      ["<at>Chat SDK Demo</at> test", "@Chat SDK Demo test"],
      [
        '<p><span itemtype="http://schema.skype.com/Mention" itemscope="" itemid="0">Chat SDK Demo</span>&nbsp;AI What is love?</p>',
        "Chat SDK Demo&nbsp;AI What is love?",
      ],
      [
        '<p><span itemtype="http://schema.skype.com/Mention" itemscope="" itemid="0">Chat SDK Demo</span>&nbsp;test</p>',
        "Chat SDK Demo&nbsp;test",
      ],
      ["<p>test</p>", "test"],
      ["<p>Who are you?</p>", "Who are you?"],
      [
        '<a href="https://example.com/docs?a=1&amp;b=2" title="Docs" target="_blank" rel="noreferrer noopener">the docs</a>',
        "[the docs](https://example.com/docs?a=1&b=2)",
      ],
      [
        '<p>See <a href="https://a.example">A</a> and <a class="x" href="https://b.example">B</a>.</p>',
        "See [A](https://a.example) and [B](https://b.example).",
      ],
      [
        '<A HREF="https://example.com/UPPER">Upper</A>',
        "[Upper](https://example.com/UPPER)",
      ],
      [
        '<a\nhref="https://example.com/newline">wrapped</a>',
        "[wrapped](https://example.com/newline)",
      ],
      [
        '<a data-href="https://first.example" href="https://second.example">two hrefs</a>',
        "[two hrefs](https://second.example)",
      ],
      [
        '<at>Bot</at> please check <a href="https://github.com/vercel/chat/pull/1">PR #1</a> &amp; <b>merge</b>',
        "@Bot please check [PR #1](https://github.com/vercel/chat/pull/1) & **merge**",
      ],
      [
        `${"<a b".repeat(500)} href="https://example.com">t</a>`,
        "[t](https://example.com)",
      ],
      ["a <<b>> c", "a > c"],
      ["&amp;lt;b&amp;gt;", "&lt;b&gt;"],
    ])("should convert %j to %j", (html, markdown) => {
      expect(converter.toAst(html)).toEqual(parseMarkdown(markdown));
    });
  });

  describe("plain text for skipped messages", () => {
    class SkipAllConverter extends TeamsFormatConverter {
      protected override maxIncomingParseLength = 0;
    }
    const skipping = new SkipAllConverter();

    it.each([
      "<at>John</at> said hi",
      "<b>bold</b> and <i>italic</i>",
      '<p>See <a href="https://a.example">A</a> and <a class="x" href="https://b.example">B</a>.</p>',
      '<p><span itemtype="http://schema.skype.com/Mention" itemscope="" itemid="0">Chat SDK Demo</span>&nbsp;test</p>',
      "<pre>const x = 1;</pre>",
      "Tom &amp; Jerry &lt;x&gt; &quot;q&quot; &#39;s&#39;",
    ])("should match the parsed plain text for %j", (html) => {
      expect(skipping.parseIncoming(html).text).toBe(
        toPlainText(converter.toAst(html))
      );
    });

    it.each([
      ["<at>Bot</at> hi", "@Bot hi"],
      ["Tom &amp; Jerry &lt;3", "Tom & Jerry <3"],
      ["a&nbsp;b", "a\u00a0b"],
      ["&amp;lt;b&amp;gt;", "&lt;b&gt;"],
      ["<p>a</p><p>b</p>", "a\nb"],
      ["<p>a</p>\n<p>b</p>", "a\n\nb"],
      ["line<br>break<br/>again", "line\nbreak\nagain"],
      ["<ul><li>one</li><li>two</li></ul>", "one\ntwo"],
      ["<div>x</div>\n\n\n<div>y</div>", "x\n\ny"],
      ["keep **markdown** as typed", "keep **markdown** as typed"],
      ["a < b > c", "a  c"],
    ])("should render %j as %j", (html, plain) => {
      const result = skipping.parseIncoming(html);
      expect(result.text).toBe(plain);
      expect(result.formatted).toEqual({
        type: "root",
        children: [
          { type: "paragraph", children: [{ type: "text", value: plain }] },
        ],
      });
    });

    it("preserves explicit link destinations in formatted when parsing is skipped", () => {
      const html = '<p>see <a href="https://example.com/docs">the docs</a></p>';
      const result = skipping.parseIncoming(html);
      expect(result.text).toBe("see the docs");
      expect(result.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: "see " },
              {
                type: "link",
                url: "https://example.com/docs",
                children: [{ type: "text", value: "the docs" }],
              },
            ],
          },
        ],
      });
    });

    it("preserves uppercase link schemes when parsing is skipped", () => {
      const html =
        '<p>see <a href="HTTPS://example.com/DOCS">the docs</a> or <a href="MAILTO:hi@example.com">email</a></p>';
      const result = skipping.parseIncoming(html);
      expect(result.text).toBe("see the docs or email");
      expect(result.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: "see " },
              {
                type: "link",
                url: "HTTPS://example.com/DOCS",
                children: [{ type: "text", value: "the docs" }],
              },
              { type: "text", value: " or " },
              {
                type: "link",
                url: "MAILTO:hi@example.com",
                children: [{ type: "text", value: "email" }],
              },
            ],
          },
        ],
      });
    });

    it("preserves multiple links and decodes entities in link URLs when over budget", () => {
      const html = `<p>See <a href="https://a.example?x=1&amp;y=2">A</a> and <a class="x" href="https://b.example">B</a>.</p>${"[1] ".repeat(130)}`;
      const result = converter.parseIncoming(html);
      expect(result.text).toContain("See A and B.");
      const paragraph = result.formatted.children[0];
      expect(paragraph?.type).toBe("paragraph");
      if (paragraph?.type === "paragraph") {
        const links = paragraph.children.filter((node) => node.type === "link");
        expect(links).toEqual([
          {
            type: "link",
            url: "https://a.example?x=1&y=2",
            children: [{ type: "text", value: "A" }],
          },
          {
            type: "link",
            url: "https://b.example",
            children: [{ type: "text", value: "B" }],
          },
        ]);
      }
    });

    it("falls back to a single text node when incomingFallbackText is overridden", () => {
      class RedactingConverter extends TeamsFormatConverter {
        protected override maxIncomingParseLength = 0;
        protected override incomingFallbackText(teamsText: string): string {
          return super.incomingFallbackText(teamsText);
        }
      }
      const redacting = new RedactingConverter();
      expect(
        redacting.parseIncoming(
          '<p>see <a href="https://example.com">link</a></p>'
        )
      ).toEqual({
        text: "see link",
        formatted: {
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: "see link" }],
            },
          ],
        },
      });
    });

    it.each([
      [
        "bold",
        '<p>see <a href="https://example.com/docs"><b>the docs</b></a></p>',
        "the docs",
      ],
      [
        "strong",
        '<p>see <a href="https://example.com/docs"><strong>the docs</strong></a></p>',
        "the docs",
      ],
      [
        "em",
        '<p>see <a href="https://example.com/docs"><em>the docs</em></a></p>',
        "the docs",
      ],
      [
        "s",
        '<p>see <a href="https://example.com/docs"><s>the docs</s></a></p>',
        "the docs",
      ],
      [
        "at mention",
        '<p>see <a href="https://example.com/docs"><at>Bot</at></a></p>',
        "@Bot",
      ],
    ])("preserves link node for formatted %s label", (_kind, html, label) => {
      const result = skipping.parseIncoming(html);
      expect(result.text).toBe(`see ${label}`);
      expect(toPlainText(result.formatted)).toBe(result.text);
      expect(result.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: "see " },
              {
                type: "link",
                url: "https://example.com/docs",
                children: [{ type: "text", value: label }],
              },
            ],
          },
        ],
      });
    });

    it("keeps the destination across nested formatting and line breaks", () => {
      const result = skipping.parseIncoming(
        '<a href="https://example.com"><span><b><i>read</i></b></span><br>more</a>'
      );
      expect(result.text).toBe("read\nmore");
      expect(result.formatted.children).toEqual([
        {
          type: "paragraph",
          children: [
            {
              type: "link",
              url: "https://example.com",
              children: [{ type: "text", value: "read\nmore" }],
            },
          ],
        },
      ]);
    });

    it("keeps text and a valid anchor after an unclosed destination", () => {
      const result = skipping.parseIncoming(
        '<a href="x > keep <a href="https://example.com">docs</a>'
      );
      expect(result.text).toBe(" keep docs");
      expect(result.formatted.children).toMatchObject([
        {
          type: "paragraph",
          children: [
            { type: "text", value: " keep " },
            {
              type: "link",
              url: "https://example.com",
              children: [{ type: "text", value: "docs" }],
            },
          ],
        },
      ]);
    });

    it.each([
      [
        '<a href="x> hello "world" <p>one</p><p>two</p>',
        ' hello "world" one\ntwo\n',
      ],
      ['<a href="https://first.example/x>hi" <p>one</p>', 'hi" one\n'],
      ['<a href="https://first.example/x>hi" one ', 'hi" one '],
    ])("keeps text and the next destination after %s", (prefix, expected) => {
      const result = skipping.parseIncoming(
        `${prefix}<a href="https://second.example">docs</a>`
      );
      expect(result.text).toBe(`${expected}docs`);
      expect(result.formatted.children).toEqual([
        {
          type: "paragraph",
          children: [
            { type: "text", value: expected },
            {
              type: "link",
              url: "https://second.example",
              children: [{ type: "text", value: "docs" }],
            },
          ],
        },
      ]);
    });

    it("reads a quoted greater-than sign only within the actual anchor", () => {
      const result = skipping.parseIncoming(
        `<a title='see href="https://first.example"' href="https://second.example/a>b" target="_blank">docs</a>`
      );
      expect(result.formatted.children).toMatchObject([
        {
          type: "paragraph",
          children: [{ type: "link", url: "https://second.example/a>b" }],
        },
      ]);
    });

    it.each([
      [
        '<p>First</p><p><a href="https://example.com">\n</a></p><p>Second</p>',
        "First\n\nSecond",
      ],
      [
        '<p>First</p><a href="https://example.com"><br></a><p>Second</p>',
        "First\n\nSecond",
      ],
      ['<a href="https://example.com">\n\n</a>', ""],
    ])("keeps blank labels in plain text: %s", (html, expected) => {
      const result = skipping.parseIncoming(html);
      expect(result.text).toBe(expected);
      expect(result.formatted.children).toEqual([
        { type: "paragraph", children: [{ type: "text", value: expected }] },
      ]);
    });

    it("moves boundary newlines outside a link but keeps internal breaks", () => {
      const result = skipping.parseIncoming(
        '<p>First</p><a href="https://example.com">\nread<br>more\n</a><p>Second</p>'
      );
      expect(result.text).toBe("First\n\nread\nmore\nSecond");
      expect(result.formatted.children).toEqual([
        {
          type: "paragraph",
          children: [
            { type: "text", value: "First\n\n" },
            {
              type: "link",
              url: "https://example.com",
              children: [{ type: "text", value: "read\nmore" }],
            },
            { type: "text", value: "\nSecond" },
          ],
        },
      ]);
    });

    it("coalesces runs of blank links and alternating text over budget", () => {
      const blank = '<a href="https://example.com">\n</a>';
      const result = converter.parseIncoming(
        `first\n${blank.repeat(2048)}${`item\n\n${blank}`.repeat(2048)}last`
      );
      const expected = `first\n\n${"item\n\n".repeat(2048)}last`;
      expect(result.text).toBe(expected);
      expect(result.formatted.children).toEqual([
        { type: "paragraph", children: [{ type: "text", value: expected }] },
      ]);
    });

    it.each([
      '<a data-href="https://example.com">label</a>',
      '<a data-href="https://example.com" href=">label</a>',
      `<a title='see href="https://example.com"' href=">label</a>`,
      "<a title='see href=\"https://example.com\"'>label</a>",
      '<a href="https://?">label</a>',
      '<a href="https://example.com/a&nbsp;b">label</a>',
      '<a href="data:text/plain,hi">label</a>',
    ])("keeps invalid or missing destinations as text: %s", (html) => {
      expect(skipping.parseIncoming(html).formatted.children).toEqual([
        { type: "paragraph", children: [{ type: "text", value: "label" }] },
      ]);
    });

    it("handles newlines inside and across link boundaries", () => {
      const bounded = skipping.parseIncoming(
        '<p><a href="https://example.com">\nfoo\n</a></p>'
      );
      expect(bounded.text).toBe("foo");
      expect(toPlainText(bounded.formatted)).toBe("foo");
      expect(bounded.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "link",
                url: "https://example.com",
                children: [{ type: "text", value: "foo" }],
              },
            ],
          },
        ],
      });

      const across = skipping.parseIncoming(
        '<p>a</p>\n\n<a href="https://example.com">\nfoo</a>'
      );
      expect(across.text).toBe("a\n\nfoo");
      expect(toPlainText(across.formatted)).toBe(across.text);

      const inside = skipping.parseIncoming(
        '<a href="https://example.com">a\n\n\nb</a>'
      );
      expect(inside.text).toBe("a\n\nb");
      expect(toPlainText(inside.formatted)).toBe(inside.text);

      const trailingEmpty = skipping.parseIncoming(
        '<p>First</p><p><a href="https://example.com">\n</a></p>'
      );
      expect(trailingEmpty.text).toBe("First");
      expect(trailingEmpty.formatted).toEqual({
        type: "root",
        children: [
          { type: "paragraph", children: [{ type: "text", value: "First" }] },
        ],
      });
    });

    it("accepts mailto: and tel: links and keeps unsafe or malformed hrefs as merged plain text", () => {
      const safe = skipping.parseIncoming(
        '<a href="mailto:user@example.com">email</a> or <a href="tel:+15551234567">call</a>'
      );
      expect(toPlainText(safe.formatted)).toBe(safe.text);
      expect(safe.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "link",
                url: "mailto:user@example.com",
                children: [{ type: "text", value: "email" }],
              },
              { type: "text", value: " or " },
              {
                type: "link",
                url: "tel:+15551234567",
                children: [{ type: "text", value: "call" }],
              },
            ],
          },
        ],
      });

      for (const [html, expectedText] of [
        [
          'before <a href="javascript:alert(1)">click</a> after',
          "before click after",
        ],
        ['before <a href="   ">blank</a> after', "before blank after"],
        [
          'before <a href="https://example.com/a b">spaced</a> after',
          "before spaced after",
        ],
        [`${'<a href="'.repeat(1850)}">t</a>`, "t"],
      ]) {
        const result = converter.parseIncoming(
          html.length > 16_384 ? html : `${html}${"[1] ".repeat(130)}`
        );
        expect(result.text).toContain(expectedText);
        expect(toPlainText(result.formatted)).toBe(result.text);
        const paragraph = result.formatted.children[0];
        expect(paragraph?.type).toBe("paragraph");
        if (paragraph?.type === "paragraph") {
          expect(paragraph.children).toHaveLength(1);
          expect(paragraph.children[0]?.type).toBe("text");
        }
      }
    });

    it("does not call toAst when over budget and falls back on RangeError and maxIncomingAstDepth", () => {
      const toAstSpy = vi.spyOn(converter, "toAst");
      try {
        const overBudget = converter.parseIncoming(
          `<p>see <a href="https://example.com/docs">docs</a></p>${"[1] ".repeat(130)}`
        );
        expect(toAstSpy).not.toHaveBeenCalled();
        expect(toPlainText(overBudget.formatted)).toBe(overBudget.text);
      } finally {
        toAstSpy.mockRestore();
      }

      class ThrowingConverter extends TeamsFormatConverter {
        override toAst(): ReturnType<TeamsFormatConverter["toAst"]> {
          throw new RangeError("Maximum call stack size exceeded");
        }
      }
      const throwing = new ThrowingConverter();
      const rangeResult = throwing.parseIncoming(
        '<p>see <a href="https://example.com/docs">docs</a></p>'
      );
      expect(toPlainText(rangeResult.formatted)).toBe(rangeResult.text);
      expect(rangeResult.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: "see " },
              {
                type: "link",
                url: "https://example.com/docs",
                children: [{ type: "text", value: "docs" }],
              },
            ],
          },
        ],
      });

      class ShallowDepthConverter extends TeamsFormatConverter {
        protected override maxIncomingAstDepth = 1;
      }
      const shallow = new ShallowDepthConverter();
      const depthResult = shallow.parseIncoming(
        '<p>see <a href="https://example.com/docs">docs</a></p>'
      );
      expect(toPlainText(depthResult.formatted)).toBe(depthResult.text);
      expect(depthResult.formatted).toEqual(rangeResult.formatted);
    });
  });
});
