import { describe, expect, it } from "vitest";
import {
  cardToAdaptiveCard,
  cardToTeamsFallbackText,
  inputRequestToTeamsAdaptiveCard,
  parseTeamsInputResponse,
} from "./index";

describe("Teams card primitives", () => {
  it("converts plain card objects to Adaptive Cards", () => {
    const card = cardToAdaptiveCard({
      children: [
        { content: "Deploy :white_check_mark:", type: "text" },
        {
          children: [
            {
              id: "approve",
              label: "Approve",
              style: "primary",
              type: "button",
            },
            { label: "Logs", type: "link-button", url: "https://example.com" },
          ],
          type: "actions",
        },
      ],
      title: "Release",
      type: "card",
    });

    expect(card).toMatchObject({
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
      actions: [
        {
          data: { actionId: "approve" },
          style: "positive",
          title: "Approve",
          type: "Action.Submit",
        },
        {
          title: "Logs",
          type: "Action.OpenUrl",
          url: "https://example.com",
        },
      ],
      body: [
        { text: "Release", type: "TextBlock", weight: "Bolder" },
        { text: "Deploy ✅", type: "TextBlock" },
      ],
      type: "AdaptiveCard",
      version: "1.5",
    });
  });

  it("forwards the width hint and button tooltips", () => {
    const card = cardToAdaptiveCard({
      children: [
        {
          children: [
            {
              id: "approve",
              label: "Approve",
              tooltip: "Approve the request :white_check_mark:",
              type: "button",
            },
            {
              label: "Docs",
              tooltip: "Opens the docs",
              type: "link-button",
              url: "https://example.com",
            },
          ],
          type: "actions",
        },
      ],
      type: "card",
      width: "full",
    });

    expect(card.msteams).toEqual({ width: "full" });
    expect(card.actions).toEqual([
      expect.objectContaining({ tooltip: "Approve the request ✅" }),
      expect.objectContaining({ tooltip: "Opens the docs" }),
    ]);

    const plain = cardToAdaptiveCard({ children: [], type: "card" });
    expect(plain.msteams).toBeUndefined();
  });

  it("renders fallback text", () => {
    expect(
      cardToTeamsFallbackText({
        children: [{ content: "Body", type: "text" }],
        title: "Title",
        type: "card",
      })
    ).toBe("Title\n\nBody");
  });

  it("builds and parses input request cards", () => {
    const card = inputRequestToTeamsAdaptiveCard({
      options: [{ id: "approve", label: "Approve" }],
      prompt: "Approve?",
      requestId: "deploy",
    });

    expect(card.actions).toMatchObject([
      {
        data: { actionId: "input:deploy", value: "approve" },
        title: "Approve",
      },
    ]);
    expect(
      parseTeamsInputResponse({
        actionId: "input:deploy",
        value: "approve",
      })
    ).toEqual({ optionId: "approve", requestId: "deploy", value: "approve" });
  });

  it.each([
    "radio",
    "select",
  ] as const)("parses %s input values submitted under the action id", (display) => {
    const card = inputRequestToTeamsAdaptiveCard({
      display,
      options: [{ id: "approve", label: "Approve" }],
      prompt: "Approve?",
      requestId: "deploy",
    });

    expect(card.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "input:deploy",
          style: display === "radio" ? "expanded" : "compact",
          type: "Input.ChoiceSet",
        }),
      ])
    );
    expect(
      parseTeamsInputResponse({
        actionId: "input:deploy",
        value: { "input:deploy": "approve" },
      })
    ).toEqual({
      optionId: "approve",
      requestId: "deploy",
      value: "approve",
    });
  });

  it("parses freeform text submitted under the freeform input id", () => {
    const card = inputRequestToTeamsAdaptiveCard({
      allowFreeform: true,
      options: [{ id: "approve", label: "Approve" }],
      prompt: "Approve or explain?",
      requestId: "deploy",
    });

    expect(card.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "input-freeform",
          type: "Input.Text",
        }),
      ])
    );
    expect(
      parseTeamsInputResponse({
        actionId: "input:deploy",
        value: { "input-freeform": "Needs more testing" },
      })
    ).toEqual({ requestId: "deploy", value: "Needs more testing" });
  });

  it("converts every child type, style, and header element", () => {
    const card = cardToAdaptiveCard({
      children: [
        { content: "Bold", style: "bold", type: "text" },
        { content: "Muted", style: "muted", type: "text" },
        { alt: "Logo", type: "image", url: "https://example.com/logo.png" },
        { type: "divider" },
        {
          children: [
            { id: "deny", label: "Deny", style: "danger", type: "button" },
            {
              label: "Docs",
              style: "primary",
              type: "link-button",
              url: "https://example.com",
            },
          ],
          type: "actions",
        },
        {
          children: [
            {
              id: "env",
              label: "Environment",
              optional: true,
              options: [{ label: "Prod", value: "prod" }],
              placeholder: "Pick one",
              type: "select",
            },
            {
              id: "strategy",
              label: "Strategy",
              options: [{ label: "Blue/Green", value: "bg" }],
              type: "radio_select",
            },
          ],
          type: "actions",
        },
        { children: [{ label: "Owner", value: "Ada" }], type: "fields" },
        { label: "Runbook", type: "link", url: "https://example.com/runbook" },
        { headers: ["Name", "Status"], rows: [["api", "ok"]], type: "table" },
        { children: [{ content: "Nested", type: "text" }], type: "section" },
      ],
      imageUrl: "https://example.com/banner.png",
      subtitle: "Subtitle",
      title: "Everything",
      type: "card",
    });

    expect(card.body[0]).toMatchObject({
      text: "Everything",
      weight: "Bolder",
    });
    expect(card.body[1]).toMatchObject({ isSubtle: true, text: "Subtitle" });
    expect(card.body[2]).toMatchObject({
      size: "Stretch",
      type: "Image",
      url: "https://example.com/banner.png",
    });

    // Content follows the buttons, so they render in place, and only the
    // auto-injected Submit for the input-only group goes to the action bar.
    expect(card.actions).toEqual([
      expect.objectContaining({
        data: { actionId: "__auto_submit" },
        title: "Submit",
      }),
    ]);

    expect(card.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          altText: "Logo",
          size: "Auto",
          type: "Image",
        }),
        expect.objectContaining({ separator: true, type: "Container" }),
        {
          actions: [
            expect.objectContaining({
              style: "destructive",
              title: "Deny",
              type: "Action.Submit",
            }),
            expect.objectContaining({
              style: "positive",
              title: "Docs",
              type: "Action.OpenUrl",
              url: "https://example.com",
            }),
          ],
          type: "ActionSet",
        },
        expect.objectContaining({
          id: "env",
          isRequired: false,
          placeholder: "Pick one",
          style: "compact",
          type: "Input.ChoiceSet",
        }),
        expect.objectContaining({
          id: "strategy",
          isRequired: true,
          style: "expanded",
          type: "Input.ChoiceSet",
        }),
        expect.objectContaining({ type: "FactSet" }),
      ])
    );
  });

  it("renders a text color as the TextBlock color", () => {
    const card = cardToAdaptiveCard({
      children: [
        { color: "warning", content: "At risk", type: "text" },
        { content: "Plain", type: "text" },
      ],
      type: "card",
    });

    expect(card.body[0]).toEqual({
      color: "Warning",
      text: "At risk",
      type: "TextBlock",
      wrap: true,
    });
    expect(card.body[1]).not.toHaveProperty("color");
  });

  it("renders fallback text for every child type", () => {
    const text = cardToTeamsFallbackText({
      children: [
        { content: "Body", type: "text" },
        { alt: "Logo", type: "image", url: "https://example.com/logo.png" },
        { type: "image", url: "https://example.com/raw.png" },
        { type: "divider" },
        {
          children: [
            { id: "ok", label: "Approve", type: "button" },
            { label: "Docs", type: "link-button", url: "https://example.com" },
          ],
          type: "actions",
        },
        { children: [{ label: "Owner", value: "Ada" }], type: "fields" },
        { label: "Runbook", type: "link", url: "https://example.com/r" },
        { headers: ["A", "B"], rows: [["1", "2"]], type: "table" },
        { children: [{ content: "Nested", type: "text" }], type: "section" },
      ],
      subtitle: "Sub",
      title: "Title",
      type: "card",
    });

    expect(text).toContain("Title");
    expect(text).toContain("Sub");
    expect(text).toContain("Body");
    expect(text).toContain("Logo");
    expect(text).toContain("https://example.com/raw.png");
    expect(text).toContain("---");
    expect(text).toContain("Approve");
    expect(text).toContain("Owner: Ada");
    expect(text).toContain("Runbook: https://example.com/r");
    expect(text).toContain("A | B");
    expect(text).toContain("1 | 2");
    expect(text).toContain("Nested");
  });

  it("returns parse failures for unknown action ids", () => {
    expect(parseTeamsInputResponse({ actionId: "other:deploy" })).toBeNull();
    expect(parseTeamsInputResponse({})).toBeNull();
  });
});

describe("Teams card primitives tables", () => {
  const cell = (text: string, options: Record<string, unknown> = {}) => ({
    items: [{ text, type: "TextBlock", wrap: true, ...options }],
    type: "TableCell",
  });

  it("renders tables as the Adaptive Card Table element", () => {
    const card = cardToAdaptiveCard({
      children: [
        {
          align: ["left", "right"],
          gridStyle: "emphasis",
          headers: ["Name", "Score"],
          rows: [["Ada :white_check_mark:", "10"], ["Bob"]],
          type: "table",
          verticalAlign: "top",
          widths: [3, 1],
        },
      ],
      type: "card",
    });

    expect(card.body[0]).toEqual({
      columns: [
        { horizontalCellContentAlignment: "Left", width: 3 },
        { horizontalCellContentAlignment: "Right", width: 1 },
      ],
      firstRowAsHeaders: true,
      gridStyle: "emphasis",
      rows: [
        {
          cells: [
            cell("Name", { weight: "Bolder" }),
            cell("Score", { weight: "Bolder" }),
          ],
          type: "TableRow",
        },
        { cells: [cell("Ada ✅"), cell("10")], type: "TableRow" },
        { cells: [cell("Bob"), cell("")], type: "TableRow" },
      ],
      showGridLines: true,
      type: "Table",
      verticalCellContentAlignment: "Top",
    });
  });

  it("omits the header row of a headerless table and honours gridLines", () => {
    const card = cardToAdaptiveCard({
      children: [
        { gridLines: false, headers: [], rows: [["a", "b"]], type: "table" },
      ],
      type: "card",
    });

    expect(card.body[0]).toMatchObject({
      columns: [{ width: 1 }, { width: 1 }],
      firstRowAsHeaders: false,
      rows: [{ cells: [cell("a"), cell("b")], type: "TableRow" }],
      showGridLines: false,
      type: "Table",
    });
  });

  it("emits no element for a table with no columns", () => {
    const card = cardToAdaptiveCard({
      children: [{ headers: [], rows: [[]], type: "table" }],
      type: "card",
    });

    expect(card.body).toEqual([]);
  });

  it("falls back to weight 1 for a width that is not a positive integer", () => {
    const card = cardToAdaptiveCard({
      children: [
        {
          headers: ["A", "B", "C", "D"],
          rows: [],
          type: "table",
          widths: [0, -1, 1.5, 2],
        },
      ],
      type: "card",
    });

    expect(card.body[0]).toMatchObject({
      columns: [{ width: 1 }, { width: 1 }, { width: 1 }, { width: 2 }],
    });
  });
  it("renders a text input as a required single-line Input.Text by default", () => {
    const card = cardToAdaptiveCard({
      children: [{ id: "notes", label: "Notes", type: "text_input" }],
      type: "card",
    });

    expect(card.body[0]).toEqual({
      id: "notes",
      isMultiline: false,
      isRequired: true,
      label: "Notes",
      type: "Input.Text",
    });
  });

  it("carries multiline, placeholder, maxLength and the initial value", () => {
    const card = cardToAdaptiveCard({
      children: [
        {
          id: "notes",
          initialValue: "draft",
          label: "Notes",
          maxLength: 500,
          multiline: true,
          optional: true,
          placeholder: "Type...",
          type: "text_input",
        },
      ],
      type: "card",
    });

    expect(card.body[0]).toEqual({
      id: "notes",
      isMultiline: true,
      isRequired: false,
      label: "Notes",
      maxLength: 500,
      placeholder: "Type...",
      type: "Input.Text",
      value: "draft",
    });
  });

  it("falls back to the text input label", () => {
    expect(
      cardToTeamsFallbackText({
        children: [{ id: "notes", label: "Notes", type: "text_input" }],
        title: "Feedback",
        type: "card",
      })
    ).toBe("Feedback\n\nNotes");
  });
});

describe("portable column primitives", () => {
  it("preserves inline actions and their input controls", () => {
    const rendered = cardToAdaptiveCard({
      type: "card",
      children: [
        {
          type: "section",
          layout: "columns",
          children: [
            {
              type: "section",
              children: [
                { type: "text", content: "Choose" },
                {
                  type: "actions",
                  children: [
                    {
                      type: "select",
                      id: "choice",
                      label: "Choice",
                      options: [{ label: "One", value: "one" }],
                    },
                    {
                      type: "button",
                      id: "submit",
                      label: "Submit",
                      value: "first",
                    },
                  ],
                },
                { type: "text", content: "After" },
              ],
            },
          ],
        },
      ],
    });
    expect(rendered.body).toMatchObject([
      {
        type: "ColumnSet",
        columns: [
          {
            type: "Column",
            width: "stretch",
            items: [
              { type: "TextBlock", text: "Choose" },
              { type: "Input.ChoiceSet", id: "choice" },
              {
                type: "ActionSet",
                actions: [
                  {
                    type: "Action.Submit",
                    data: { actionId: "submit", value: "first" },
                  },
                ],
              },
              { type: "TextBlock", text: "After" },
            ],
          },
        ],
      },
    ]);
    expect(rendered.actions).toBeUndefined();
  });
});
