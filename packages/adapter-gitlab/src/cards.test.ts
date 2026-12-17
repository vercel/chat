import { markdownCardContract } from "@chat-adapter/tests";
import { Card, CardLink } from "chat";
import { describe, expect, it } from "vitest";
import { cardToGitLabMarkdown } from "./cards";

markdownCardContract({ name: "gitlab", render: cardToGitLabMarkdown });

describe("cardToGitLabMarkdown with CardLink", () => {
  it("percent-encodes characters that would end a link destination", () => {
    const card = Card({
      imageUrl: "https://example.com/my image.png",
      children: [CardLink({ url: "https://example.com/a_(b)", label: "Docs" })],
    });

    const markdown = cardToGitLabMarkdown(card);

    expect(markdown).toContain("![](https://example.com/my%20image.png)");
    expect(markdown).toContain("[Docs](https://example.com/a_%28b%29)");
  });
});
