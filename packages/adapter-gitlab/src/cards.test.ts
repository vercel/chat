import { readFileSync } from "node:fs";
import { markdownCardContract } from "@chat-adapter/tests";
import { initSync, render } from "@gitlab/glfm";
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
import { beforeAll, describe, expect, it } from "vitest";
import { cardToGitLabMarkdown } from "./cards";
import { GitLabFormatConverter } from "./markdown";

markdownCardContract({ name: "gitlab", render: cardToGitLabMarkdown });

describe("GitLab comments rendered by GLFM", () => {
  beforeAll(() => {
    const wasm = new URL(
      "glfm_markdown_bg.wasm",
      import.meta.resolve("@gitlab/glfm")
    );
    initSync({ module: readFileSync(wasm) });
  });

  it("preserves task items and fenced code from the AST", () => {
    const converter = new GitLabFormatConverter();
    const ast = converter.toAst("- [x] Ship\n\n```ts\nconst a = 1;\n```");
    const html = render(converter.renderPostable({ ast }), { tasklist: true });
    expect(html).toContain('<input type="checkbox" checked=""');
    expect(html).toContain('<code class="language-ts">const a = 1;\n</code>');
  });

  it.each([
    ["2026)final", "2026%29final"],
    ["a%20b?x=1&y=2#top", "a%20b?x=1&amp;y=2#top"],
    ["a\u2003b", "a%E2%80%83b"],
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
    const html = render(cardToGitLabMarkdown(card), {});
    expect(html.trim()).toBe(
      `<p><a href="https://example.com/${expected}">Report</a></p>`
    );
  });

  it("keeps escaped pipes, strikethrough, and the following paragraph distinct", () => {
    const card = Card({
      children: [
        Section([
          Table({ headers: ["Name", "Status"], rows: [["a | b", "~~old~~"]] }),
          CardText("After"),
        ]),
      ],
    });
    const html = render(cardToGitLabMarkdown(card), {
      table: true,
      strikethrough: true,
    });
    expect(html).toContain("<td>a | b</td>");
    expect(html).toContain("<td><del>old</del></td>");
    expect(html).toContain("</table>\n<p>After</p>");
  });

  it("percent-encodes characters that would end a link destination", () => {
    const card = Card({
      imageUrl: "https://example.com/my image.png",
      children: [
        CardLink({ url: "https://example.com/a_(b)", label: "Docs" }),
        Section([
          Image({ url: "https://example.com/<demo>.png", alt: "Demo" }),
          Actions([
            LinkButton({ url: "https://example.com/a b", label: "Open" }),
          ]),
        ]),
      ],
    });

    const markdown = cardToGitLabMarkdown(card);

    expect(markdown).toContain("![](https://example.com/my%20image.png)");
    expect(markdown).toContain("[Docs](https://example.com/a_%28b%29)");
    expect(markdown).toContain("![Demo](https://example.com/%3Cdemo%3E.png)");
    expect(markdown).toContain("[Open](https://example.com/a%20b)");

    const html = render(markdown, {});
    expect(html).toContain(
      '<img src="https://example.com/my%20image.png" alt=""'
    );
    expect(html).toContain('<a href="https://example.com/a_%28b%29">Docs</a>');
    expect(html).toContain(
      '<img src="https://example.com/%3Cdemo%3E.png" alt="Demo"'
    );
    expect(html).toContain('<a href="https://example.com/a%20b">Open</a>');
  });
});
