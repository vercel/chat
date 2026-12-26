import { readFile } from "node:fs/promises";
import { markdownCardContract } from "@chat-adapter/tests";
import {
  Actions,
  Card,
  CardLink,
  CardText,
  Image,
  LinkButton,
  Section,
  Table,
} from "chat";
import { init, render } from "gfm-wasm";
import { beforeAll, describe, expect, it } from "vitest";
import { renderGitHubComment } from "./cards";
import { GitHubFormatConverter } from "./markdown";

const converter = new GitHubFormatConverter();
markdownCardContract({
  name: "github",
  render: (card) => renderGitHubComment(card, converter),
});

describe("GitHub comments rendered by cmark-gfm", () => {
  beforeAll(async () => {
    const wasm = new URL(import.meta.resolve("gfm-wasm/wasm"));
    await init(await readFile(wasm));
  });

  it("preserves nested emphasis, task items, and inline code from the AST", () => {
    const ast = converter.toAst(
      "**Build _passed_**\n\n- [x] Ship\n\n> Try `x * y`"
    );
    const html = render(renderGitHubComment({ ast }, converter));
    expect(html).toContain("<strong>Build <em>passed</em></strong>");
    expect(html).toContain('<input type="checkbox" checked=""');
    expect(html).toContain("<blockquote>\n<p>Try <code>x * y</code></p>");
  });

  it.each([
    ["2026)final", "2026)final"],
    ["(draft", "(draft"],
    ["a_(b)/c%20d?x=1&y=2#top", "a_(b)/c%20d?x=1&amp;y=2#top"],
    ["a b/<draft>", "a%20b/%3Cdraft%3E"],
    ["end\\", "end%5C"],
    ["?q=1&copy;", "?q=1&amp;copy;"],
    ["a&#41;b", "a&amp;#41;b"],
    ["a\u0000b\u007f", "a%00b%7F"],
  ])("keeps the full link destination for %j", (path, expected) => {
    const card = Card({
      children: [
        CardLink({ label: "Report", url: `https://example.com/${path}` }),
      ],
    });
    const html = render(renderGitHubComment(card, converter));
    expect(html.trim()).toBe(
      `<p><a href="https://example.com/${expected}">Report</a></p>`
    );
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
    const html = render(renderGitHubComment(card, converter));
    expect(html).toContain(
      '<img src="https://example.com/cover%201.png" alt=""'
    );
    expect(html).toContain(
      '<img src="https://example.com/plot)1.png" alt="Chart"'
    );
    expect(html).toContain('<a href="https://example.com/(run">Run [1]</a>');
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
    const html = render(renderGitHubComment(card, converter));
    expect(html).toContain("<strong>Build [42]</strong>");
    expect(html).toContain("<td>a | b</td>");
    expect(html).toContain("</table>\n<p>Run <code>a*b</code></p>");
  });
});
