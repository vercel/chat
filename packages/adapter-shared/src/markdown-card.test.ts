import {
  Card,
  CardLink,
  CardText,
  Chart,
  Divider,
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

  it.each([
    ["a divider", Divider(), "---"],
    [
      "a table",
      Table({ headers: ["Env"], rows: [["prod"]] }),
      "| Env |\n| --- |\n| prod |",
    ],
    [
      "a chart",
      Chart({
        title: "Builds",
        chart: { type: "pie", segments: [{ label: "ok", value: 1 }] },
      }),
      "Builds\nLabel | Value\n------|------\nok    | 1",
    ],
    [
      "a nested section",
      Section([Table({ headers: ["Env"], rows: [["prod"]] })]),
      "| Env |\n| --- |\n| prod |",
    ],
  ] as const)("separates %s from the text around it in a section", (_name, child, rendered) => {
    const card = Card({
      children: [Section([CardText("Before"), child, CardText("After")])],
    });

    expect(cardToMarkdown(card)).toBe(`Before\n\n${rendered}\n\nAfter`);
  });
});
