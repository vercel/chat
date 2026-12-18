import {
  Card,
  CardLink,
  CardText,
  Field,
  Fields,
  Section,
  Table,
  TextInput,
} from "chat";
import { describe, expect, it } from "vitest";
import { cardToMarkdown } from "./markdown-card";

describe("cardToMarkdown", () => {
  it("escapes literal labels and values but preserves body Markdown and URLs", () => {
    const card = Card({
      title: "[build_1]",
      children: [
        Section([
          CardText("See **details**"),
          CardLink({ label: "Run *1*", url: "https://example.com/a_(b)" }),
        ]),
        Fields([Field({ label: "run_id", value: "a\\b" })]),
      ],
    });

    expect(cardToMarkdown(card)).toBe(
      [
        "**\\[build\\_1\\]**",
        "",
        "See **details**",
        "[Run \\*1\\*](https://example.com/a_(b))",
        "",
        "**run\\_id:** a\\\\b",
      ].join("\n")
    );
  });

  it("renders GFM tables and keeps fallback labels for form inputs", () => {
    const card = Card({
      children: [
        Table({ headers: ["Command"], rows: [["a | b"]] }),
        TextInput({ id: "notes", label: "Notes" }),
      ],
    });

    expect(cardToMarkdown(card)).toBe(
      "| Command |\n| --- |\n| a \\| b |\n\nNotes"
    );
  });
});
