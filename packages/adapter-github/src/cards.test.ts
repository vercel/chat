import { markdownCardContract } from "@chat-adapter/tests";
import {
  Actions,
  blockquote,
  Card,
  CardLink,
  CardText,
  emphasis,
  Image,
  inlineCode,
  LinkButton,
  paragraph,
  parseMarkdown,
  Section,
  strong,
  Table,
  text,
} from "chat";
import { describe, expect, it } from "vitest";
import { renderGitHubComment } from "./cards";
import { GitHubFormatConverter } from "./markdown";

const converter = new GitHubFormatConverter();
markdownCardContract({
  name: "github",
  render: (card) => renderGitHubComment(card, converter),
});

describe("GitHub comment Markdown", () => {
  it("preserves nested emphasis, task items, and inline code from the AST", () => {
    const ast = converter.toAst(
      "**Build _passed_**\n\n- [x] Ship\n\n> Try `x * y`"
    );
    const markdown = renderGitHubComment({ ast }, converter);
    expect(parseMarkdown(markdown).children).toMatchObject([
      paragraph([strong([text("Build "), emphasis([text("passed")])])]),
      { type: "list", children: [{ type: "listItem", checked: true }] },
      blockquote([paragraph([text("Try "), inlineCode("x * y")])]),
    ]);
  });

  it.each([
    ["2026)final", "2026)final"],
    ["(draft", "(draft"],
    ["a_(b)/c%20d?x=1&y=2#top", "a_(b)/c%20d?x=1&y=2#top"],
    ["a b/<draft>", "a%20b/%3Cdraft%3E"],
    ["end\\", "end%5C"],
    ["a\\)b", "a%5C)b"],
    ["?q=1&copy;", "?q=1&copy;"],
    ["a&#41;b", "a&#41;b"],
    ["a\u0000b\u007f", "a%00b%7F"],
  ])("keeps the full link destination for %j", (path, expected) => {
    const card = Card({
      children: [
        CardLink({ label: "Report", url: `https://example.com/${path}` }),
      ],
    });
    const markdown = renderGitHubComment(card, converter);
    // An unescaped ')' can leave a valid link followed by stray text.
    expect(parseMarkdown(markdown).children).toMatchObject([
      {
        type: "paragraph",
        children: [
          {
            type: "link",
            url: `https://example.com/${expected}`,
            children: [text("Report")],
          },
        ],
      },
    ]);
  });

  it("keeps image and button destinations inside nested sections", () => {
    const card = Card({
      imageUrl: "https://example.com/cover 1.png",
      children: [
        Section([
          Image({ alt: "Chart", url: "https://example.com/plot)1.png" }),
          Actions([
            LinkButton({ label: "Run [1]", url: "https://example.com/(run" }),
          ]),
        ]),
      ],
    });
    const markdown = renderGitHubComment(card, converter);
    expect(parseMarkdown(markdown).children).toMatchObject([
      {
        type: "paragraph",
        children: [
          { type: "image", url: "https://example.com/cover%201.png", alt: "" },
        ],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "image",
            url: "https://example.com/plot)1.png",
            alt: "Chart",
          },
          text("\n"),
          {
            type: "link",
            url: "https://example.com/(run",
            children: [text("Run [1]")],
          },
        ],
      },
    ]);
  });

  it("keeps a literal pipe in one cell and closes the table before the next paragraph", () => {
    const card = Card({
      title: "Build [42]",
      children: [
        Section([
          Table({ headers: ["Command"], rows: [["a | b"]] }),
          CardText("Run `a*b`"),
        ]),
      ],
    });
    const markdown = renderGitHubComment(card, converter);
    const [title, table, after] = parseMarkdown(markdown).children;
    expect(title).toMatchObject(paragraph([strong([text("Build [42]")])]));
    expect(table).toMatchObject({
      type: "table",
      children: [
        { children: [{ children: [text("Command")] }] },
        { children: [{ children: [text("a | b")] }] },
      ],
    });
    expect(after).toMatchObject(paragraph([text("Run "), inlineCode("a*b")]));
  });
});
