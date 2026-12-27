import {
  plainTextCardContract,
  plainTextRenderingContract,
  renderPostableContract,
} from "@chat-adapter/tests";
import {
  Actions,
  Button,
  Card,
  CardLink,
  CardText,
  Divider,
  Field,
  Fields,
  Image,
  LinkButton,
  link,
  paragraph,
  root,
  Section,
  Table,
  text,
} from "chat";
import { describe, expect, it } from "vitest";
import { TikTokFormatConverter } from "./markdown";

const converter = new TikTokFormatConverter();

describe("TikTokFormatConverter", () => {
  plainTextRenderingContract({ name: "tiktok", converter });
  renderPostableContract({ name: "tiktok", converter, expectedBold: "bold" });
  plainTextCardContract({
    name: "tiktok",
    render: (card) => converter.renderPostable(card),
  });

  it("keeps comment markup literal and links only the URL", () => {
    const url = "https://chat-sdk.dev";
    const prefix = "#launch **today**\nSee (";
    expect(converter.toAst(`${prefix}${url}).`)).toEqual(
      root([paragraph([text(prefix), link(url, [text(url)]), text(").")])])
    );
  });

  it("keeps list numbering, indentation and linked image destinations", () => {
    expect(
      converter.fromMarkdown(
        "3. **Watch**\n   - [![clip](https://example.com/a.png)](https://example.com/video)\n     then reply\n4. Done"
      )
    ).toBe(
      "3. Watch\n   • clip (https://example.com/video)\n     then reply\n4. Done"
    );
  });

  it("keeps links in ASCII tables and skips empty quoted blocks", () => {
    expect(
      converter.fromMarkdown(
        "Details\n\n>\n\n---\n\n| A | B |\n| - | - |\n| 1 | [go](https://a.co) |"
      )
    ).toBe(
      "Details\n\n---\n\nA | B\n--|------------------\n1 | go (https://a.co)"
    );
  });

  it("renders card fields, images and links without markup or callback buttons", () => {
    const card = Card({
      title: "Order",
      subtitle: "Update",
      children: [
        CardText("Shipped", { style: "bold" }),
        Fields([Field({ label: "ID", value: "42" })]),
        Divider(),
        Section([
          Image({ url: "https://example.com/item.png", alt: "Item" }),
          CardLink({ label: "Help", url: "https://example.com/help" }),
          Actions([
            Button({ id: "cancel", label: "Cancel" }),
            LinkButton({ label: "Track", url: "https://example.com/track" }),
          ]),
        ]),
      ],
    });
    expect(converter.renderPostable({ card })).toBe(
      "Order\nUpdate\nShipped\nID: 42\n---\nItem (https://example.com/item.png)\nHelp (https://example.com/help)\nTrack (https://example.com/track)"
    );
  });

  it("renders card tables as ASCII unless the author supplies fallback text", () => {
    const card = Card({
      children: [Table({ headers: ["A", "B"], rows: [["1", "2"]] })],
    });
    expect(converter.renderPostable(card)).toBe("A | B\n--|--\n1 | 2");
    expect(converter.renderPostable({ card, fallbackText: "Totals" })).toBe(
      "Totals"
    );
  });
});
