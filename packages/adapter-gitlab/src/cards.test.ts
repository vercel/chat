import { markdownCardContract } from "@chat-adapter/tests";
import { Actions, Card, CardLink, Image, LinkButton, Section } from "chat";
import { describe, expect, it } from "vitest";
import { cardToGitLabMarkdown } from "./cards";

markdownCardContract({ name: "gitlab", render: cardToGitLabMarkdown });

describe("cardToGitLabMarkdown", () => {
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
  });
});
