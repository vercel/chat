/**
 * Tests for shared card utility functions.
 */
import {
  Actions,
  Button,
  Card,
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
import {
  cardToFallbackText,
  createEmojiConverter,
  escapeTableCell,
  findCardActions,
  mapButtonStyle,
  renderGfmTable,
  truncateWithEllipsis,
} from "./card-utils";

describe("findCardActions", () => {
  it("finds top-level actions", () => {
    const actions = Actions([Button({ id: "ok", label: "OK" })]);
    const card = Card({ children: [CardText("Hi"), actions] });
    expect(findCardActions(card.children)).toBe(actions);
  });

  it("finds actions nested in a section", () => {
    const actions = Actions([Button({ id: "ok", label: "OK" })]);
    const card = Card({ children: [Section([CardText("Hi"), actions])] });
    expect(findCardActions(card.children)).toBe(actions);
  });

  it("keeps searching after a section without actions", () => {
    const actions = Actions([Button({ id: "ok", label: "OK" })]);
    const card = Card({ children: [Section([CardText("Hi")]), actions] });
    expect(findCardActions(card.children)).toBe(actions);
  });

  it("returns the first actions in depth-first order", () => {
    const nested = Actions([Button({ id: "nested", label: "Nested" })]);
    const later = Actions([Button({ id: "later", label: "Later" })]);
    const card = Card({ children: [Section([CardText("Hi"), nested]), later] });
    expect(findCardActions(card.children)).toBe(nested);
  });

  it("returns null without actions", () => {
    const card = Card({ children: [Section([CardText("Hi")])] });
    expect(findCardActions(card.children)).toBeNull();
  });
});

describe("truncateWithEllipsis", () => {
  it("keeps text within the limit", () => {
    expect(truncateWithEllipsis("hello", 5)).toBe("hello");
  });

  it("cuts long text and ends with an ellipsis", () => {
    expect(truncateWithEllipsis("hello world", 6)).toBe("hello\u2026");
  });

  it("keeps a surrogate pair only when both halves fit before the ellipsis", () => {
    expect(truncateWithEllipsis("A🚀BC", 3)).toBe("A…");
    expect(truncateWithEllipsis("A🚀BC", 4)).toBe("A🚀…");
  });

  it("reserves space for the ellipsis only when it fits", () => {
    expect(truncateWithEllipsis("abc", -1)).toBe("");
    expect(truncateWithEllipsis("abc", 0)).toBe("");
    expect(truncateWithEllipsis("abc", 1)).toBe("…");
  });
});

describe("createEmojiConverter", () => {
  it("creates a Slack emoji converter", () => {
    const convert = createEmojiConverter("slack");
    // Uses {{emoji:name}} format
    expect(convert("{{emoji:wave}} Hello")).toBe(":wave: Hello");
    expect(convert("{{emoji:fire}}")).toBe(":fire:");
  });

  it("creates a Teams emoji converter", () => {
    const convert = createEmojiConverter("teams");
    expect(convert("{{emoji:wave}} Hello")).toBe("👋 Hello");
  });

  it("creates a GChat emoji converter", () => {
    const convert = createEmojiConverter("gchat");
    expect(convert("{{emoji:wave}} Hello")).toBe("👋 Hello");
  });

  it("returns text unchanged when no emoji placeholders", () => {
    const convert = createEmojiConverter("slack");
    expect(convert("Hello world")).toBe("Hello world");
  });
});

describe("mapButtonStyle", () => {
  describe("Slack", () => {
    it("maps primary to primary", () => {
      expect(mapButtonStyle("primary", "slack")).toBe("primary");
    });

    it("maps danger to danger", () => {
      expect(mapButtonStyle("danger", "slack")).toBe("danger");
    });

    it("returns undefined for undefined style", () => {
      expect(mapButtonStyle(undefined, "slack")).toBeUndefined();
    });
  });

  describe("Teams", () => {
    it("maps primary to positive", () => {
      expect(mapButtonStyle("primary", "teams")).toBe("positive");
    });

    it("maps danger to destructive", () => {
      expect(mapButtonStyle("danger", "teams")).toBe("destructive");
    });

    it("returns undefined for undefined style", () => {
      expect(mapButtonStyle(undefined, "teams")).toBeUndefined();
    });
  });

  describe("GChat", () => {
    it("maps primary to primary", () => {
      expect(mapButtonStyle("primary", "gchat")).toBe("primary");
    });

    it("maps danger to danger", () => {
      expect(mapButtonStyle("danger", "gchat")).toBe("danger");
    });
  });
});

describe("cardToFallbackText", () => {
  it("converts emoji in a text input's label", () => {
    const card = Card({
      children: [TextInput({ id: "notes", label: "{{emoji:memo}} Notes" })],
    });
    expect(cardToFallbackText(card, { platform: "slack" })).toBe(
      ":memo: Notes"
    );
  });

  it("converts emoji in table headers and cells before aligning columns", () => {
    const card = Card({
      children: [
        Table({
          headers: ["{{emoji:fire}} Job", "State"],
          rows: [["build", "{{emoji:wave}} ok"]],
        }),
      ],
    });
    expect(cardToFallbackText(card, { platform: "slack" })).toBe(
      ":fire: Job | State\n-----------|----------\nbuild      | :wave: ok"
    );
  });

  it("converts emoji in pie chart title and segment labels before aligning columns", () => {
    const card = Card({
      children: [
        Chart({
          title: "{{emoji:fire}} Builds",
          chart: {
            type: "pie",
            segments: [
              { label: "{{emoji:fire}} ok", value: 1 },
              { label: "fail", value: 2 },
            ],
          },
        }),
      ],
    });
    expect(cardToFallbackText(card, { platform: "slack" })).toBe(
      ":fire: Builds\nLabel     | Value\n----------|------\n:fire: ok | 1\nfail      | 2"
    );
  });

  it("converts emoji in series chart title, headers, and categories before aligning columns", () => {
    const card = Card({
      children: [
        Chart({
          title: "{{emoji:fire}} Runs",
          chart: {
            type: "bar",
            xLabel: "{{emoji:wave}} Env",
            categories: ["{{emoji:fire}} prod", "dev"],
            series: [
              {
                name: "{{emoji:wave}} Ok",
                data: [
                  { label: "{{emoji:fire}} prod", value: 10 },
                  { label: "dev", value: 2 },
                ],
              },
            ],
          },
        }),
      ],
    });
    expect(cardToFallbackText(card, { platform: "slack" })).toBe(
      ":fire: Runs\n:wave: Env  | :wave: Ok\n------------|----------\n:fire: prod | 10\ndev         | 2"
    );
  });

  it("formats title with bold", () => {
    const card = Card({ title: "Test Title" });
    expect(cardToFallbackText(card)).toBe("*Test Title*");
  });

  it("formats title and subtitle", () => {
    const card = Card({ title: "Title", subtitle: "Subtitle" });
    expect(cardToFallbackText(card)).toBe("*Title*\nSubtitle");
  });

  it("uses double asterisks for markdown bold format", () => {
    const card = Card({ title: "Title" });
    expect(cardToFallbackText(card, { boldFormat: "**" })).toBe("**Title**");
  });

  it("uses double line breaks when specified", () => {
    const card = Card({
      title: "Title",
      subtitle: "Subtitle",
    });
    expect(cardToFallbackText(card, { lineBreak: "\n\n" })).toBe(
      "*Title*\n\nSubtitle"
    );
  });

  it("formats text children", () => {
    const card = Card({
      title: "Card",
      children: [CardText("Some content")],
    });
    expect(cardToFallbackText(card)).toBe("*Card*\nSome content");
  });

  it("formats fields", () => {
    // Fields takes an array directly, not an options object
    const card = Card({
      children: [
        Fields([
          Field({ label: "Name", value: "John" }),
          Field({ label: "Age", value: "30" }),
        ]),
      ],
    });
    expect(cardToFallbackText(card)).toBe("Name: John\nAge: 30");
  });

  it("formats fields as label-value pairs", () => {
    const card = Card({
      children: [Fields([Field({ label: "Key", value: "Value" })])],
    });
    expect(cardToFallbackText(card, { boldFormat: "**" })).toBe("Key: Value");
  });

  it("excludes actions from fallback text", () => {
    // Fallback text powers notifications + screen readers — actions are interactive-only
    // and have no meaning there. See: https://docs.slack.dev/reference/methods/chat.postMessage
    const card = Card({
      children: [
        Actions([
          Button({ id: "ok", label: "OK" }),
          Button({ id: "cancel", label: "Cancel" }),
        ]),
      ],
    });
    expect(cardToFallbackText(card)).toBe("");
  });

  it("formats dividers as horizontal rules", () => {
    const card = Card({
      title: "Title",
      children: [Divider(), CardText("After divider")],
    });
    expect(cardToFallbackText(card)).toBe("*Title*\n---\nAfter divider");
  });

  it("converts emoji placeholders when platform specified", () => {
    const card = Card({
      title: "{{emoji:wave}} Welcome",
      children: [CardText("{{emoji:fire}} Hot stuff")],
    });
    const result = cardToFallbackText(card, { platform: "slack" });
    expect(result).toBe("*:wave: Welcome*\n:fire: Hot stuff");
  });

  it("leaves emoji placeholders when no platform specified", () => {
    const card = Card({
      title: "{{emoji:wave}} Welcome",
    });
    const result = cardToFallbackText(card);
    expect(result).toBe("*{{emoji:wave}} Welcome*");
  });

  it("handles complex card with all elements", () => {
    const card = Card({
      title: "Order #123",
      subtitle: "Your order is confirmed",
      children: [
        CardText("Thank you for your purchase!"),
        Divider(),
        Fields([
          Field({ label: "Status", value: "Processing" }),
          Field({ label: "Total", value: "$99.99" }),
        ]),
        Actions([
          Button({ id: "view", label: "View Order", style: "primary" }),
          Button({ id: "cancel", label: "Cancel", style: "danger" }),
        ]),
      ],
    });

    const result = cardToFallbackText(card, {
      boldFormat: "**",
      lineBreak: "\n\n",
    });

    expect(result).toContain("**Order #123**");
    expect(result).toContain("Your order is confirmed");
    expect(result).toContain("Thank you for your purchase!");
    expect(result).toContain("---");
    expect(result).toContain("Status: Processing");
    expect(result).toContain("Total: $99.99");
    // Actions excluded from fallback — interactive elements aren't meaningful in notifications
    expect(result).not.toContain("[View Order]");
    expect(result).not.toContain("[Cancel]");
  });

  it("handles empty card", () => {
    const card = Card({});
    expect(cardToFallbackText(card)).toBe("");
  });

  it("handles card with only children", () => {
    const card = Card({
      children: [CardText("Just text")],
    });
    expect(cardToFallbackText(card)).toBe("Just text");
  });
});

describe("escapeTableCell", () => {
  it("escapes pipe characters", () => {
    expect(escapeTableCell("a|b")).toBe("a\\|b");
  });

  it("escapes multiple pipes", () => {
    expect(escapeTableCell("a|b|c")).toBe("a\\|b\\|c");
  });

  it("escapes backslashes before pipes", () => {
    expect(escapeTableCell("a\\|b")).toBe("a\\\\\\|b");
  });

  it("escapes standalone backslashes", () => {
    expect(escapeTableCell("a\\b")).toBe("a\\\\b");
  });

  it("replaces newlines with spaces", () => {
    expect(escapeTableCell("line1\nline2")).toBe("line1 line2");
  });

  it("handles text with no special characters", () => {
    expect(escapeTableCell("hello")).toBe("hello");
  });

  it("handles empty string", () => {
    expect(escapeTableCell("")).toBe("");
  });
});

describe("renderGfmTable", () => {
  it("renders a basic table", () => {
    const table = Table({
      headers: ["Name", "Age"],
      rows: [
        ["Alice", "30"],
        ["Bob", "25"],
      ],
    });
    expect(renderGfmTable(table)).toEqual([
      "| Name | Age |",
      "| --- | --- |",
      "| Alice | 30 |",
      "| Bob | 25 |",
    ]);
  });

  it("writes column alignment and leaves unspecified columns at the default", () => {
    const table = Table({
      headers: ["Name", "State", "Time", "Notes"],
      rows: [["api", "ok", "12", "none"]],
      align: ["left", "center", "right"],
    });
    expect(renderGfmTable(table)).toEqual([
      "| Name | State | Time | Notes |",
      "| :--- | :---: | ---: | --- |",
      "| api | ok | 12 | none |",
    ]);
  });

  it("replaces each line break in headers and cells with one space", () => {
    const table = Table({
      headers: ["First\r\nname", "Notes"],
      rows: [["Ada\rLovelace", "a|b\nc\r\nd"]],
    });
    expect(renderGfmTable(table)).toEqual([
      "| First name | Notes |",
      "| --- | --- |",
      "| Ada Lovelace | a\\|b c d |",
    ]);
  });

  it("escapes pipes in cell values", () => {
    const table = Table({
      headers: ["Command", "Description"],
      rows: [["a|b", "pipes|here"]],
    });
    expect(renderGfmTable(table)).toEqual([
      "| Command | Description |",
      "| --- | --- |",
      "| a\\|b | pipes\\|here |",
    ]);
  });

  it("escapes backslashes in cell values", () => {
    const table = Table({
      headers: ["Path"],
      rows: [["C:\\Users\\test"]],
    });
    const lines = renderGfmTable(table);
    expect(lines[2]).toBe("| C:\\\\Users\\\\test |");
  });

  it("handles empty rows", () => {
    const table = Table({
      headers: ["A", "B"],
      rows: [],
    });
    expect(renderGfmTable(table)).toEqual(["| A | B |", "| --- | --- |"]);
  });
});
