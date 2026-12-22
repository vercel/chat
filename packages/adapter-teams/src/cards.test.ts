import { ValidationError } from "@chat-adapter/shared";
import type { ITable, ITextBlock, ITextInput } from "@microsoft/teams.cards";
import {
  Actions,
  Button,
  Card,
  type CardElement,
  CardLink,
  CardText,
  Divider,
  Field,
  Fields,
  Image,
  LinkButton,
  Modal,
  RadioSelect,
  Section,
  Select,
  SelectOption,
  Table,
  type TableOptions,
  TextInput,
  type TextInputOptions,
  type TextOptions,
} from "chat";
import { describe, expect, it } from "vitest";
import {
  cardToAdaptiveCard,
  cardToFallbackText,
  prepareTeamsMessage,
} from "./cards";
import {
  cardToAdaptiveCard as primitivesCardToAdaptiveCard,
  type TeamsCardElement,
} from "./cards-primitives";
import { modalToAdaptiveCard } from "./modals";

describe("cardToAdaptiveCard", () => {
  it("creates a valid adaptive card structure", () => {
    const card = Card({ title: "Test" });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.type).toBe("AdaptiveCard");
    expect(adaptive.$schema).toBe(
      "http://adaptivecards.io/schemas/adaptive-card.json"
    );
    expect(adaptive.version).toBe("1.5");
    expect(adaptive.body).toBeInstanceOf(Array);
  });

  it("converts a card with title", () => {
    const card = Card({ title: "Welcome Message" });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0]).toMatchObject({
      type: "TextBlock",
      text: "Welcome Message",
      weight: "Bolder",
      size: "Large",
      wrap: true,
    });
  });

  it("converts a card with title and subtitle", () => {
    const card = Card({
      title: "Order Update",
      subtitle: "Your package is on its way",
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(2);
    expect(adaptive.body[1]).toMatchObject({
      type: "TextBlock",
      text: "Your package is on its way",
      isSubtle: true,
      wrap: true,
    });
  });

  it("converts a card with header image", () => {
    const card = Card({
      title: "Product",
      imageUrl: "https://example.com/product.png",
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(2);
    expect(adaptive.body[1]).toMatchObject({
      type: "Image",
      url: "https://example.com/product.png",
      size: "Stretch",
    });
  });

  it("converts text elements", () => {
    const card = Card({
      children: [
        CardText("Regular text"),
        CardText("Bold text", { style: "bold" }),
        CardText("Muted text", { style: "muted" }),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(3);

    expect(adaptive.body[0]).toMatchObject({
      type: "TextBlock",
      text: "Regular text",
      wrap: true,
    });

    expect(adaptive.body[1]).toMatchObject({
      type: "TextBlock",
      text: "Bold text",
      wrap: true,
      weight: "Bolder",
    });

    expect(adaptive.body[2]).toMatchObject({
      type: "TextBlock",
      text: "Muted text",
      wrap: true,
      isSubtle: true,
    });
  });

  it("converts image elements", () => {
    const card = Card({
      children: [
        Image({ url: "https://example.com/img.png", alt: "My image" }),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0]).toMatchObject({
      type: "Image",
      url: "https://example.com/img.png",
      altText: "My image",
      size: "Auto",
    });
  });

  it("converts divider elements", () => {
    const card = Card({
      children: [Divider()],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0]).toMatchObject({
      type: "Container",
      separator: true,
      items: [],
    });
  });

  it("converts actions with buttons to card-level actions", () => {
    const card = Card({
      children: [
        Actions([
          Button({ id: "approve", label: "Approve", style: "primary" }),
          Button({
            id: "reject",
            label: "Reject",
            style: "danger",
            value: "data-123",
          }),
          Button({ id: "skip", label: "Skip" }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    // Actions should be at the card level, not in body
    expect(adaptive.body).toHaveLength(0);
    expect(adaptive.actions).toHaveLength(3);

    expect(adaptive.actions?.[0]).toMatchObject({
      type: "Action.Submit",
      title: "Approve",
      data: { actionId: "approve", value: undefined },
      style: "positive",
    });

    expect(adaptive.actions?.[1]).toMatchObject({
      type: "Action.Submit",
      title: "Reject",
      data: { actionId: "reject", value: "data-123" },
      style: "destructive",
    });

    expect(adaptive.actions?.[2]).toMatchObject({
      type: "Action.Submit",
      title: "Skip",
      data: { actionId: "skip", value: undefined },
    });
  });

  it("converts link buttons to Action.OpenUrl", () => {
    const card = Card({
      children: [
        Actions([
          LinkButton({
            url: "https://example.com/docs",
            label: "View Docs",
            style: "primary",
          }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.actions).toHaveLength(1);
    expect(adaptive.actions?.[0]).toMatchObject({
      type: "Action.OpenUrl",
      title: "View Docs",
      url: "https://example.com/docs",
      style: "positive",
    });
  });

  it("converts fields to FactSet", () => {
    const card = Card({
      children: [
        Fields([
          Field({ label: "Status", value: "Active" }),
          Field({ label: "Priority", value: "High" }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0]).toMatchObject({
      type: "FactSet",
      facts: [
        { title: "Status", value: "Active" },
        { title: "Priority", value: "High" },
      ],
    });
  });

  it("wraps section children in a Container", () => {
    const card = Card({
      children: [Section([CardText("Inside section")])],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0].type).toBe("Container");
    expect((adaptive.body[0] as { items: unknown[] }).items).toHaveLength(1);
  });

  it("converts a complete card", () => {
    const card = Card({
      title: "Order #1234",
      subtitle: "Status update",
      children: [
        CardText("Your order has been shipped!"),
        Fields([
          Field({ label: "Tracking", value: "ABC123" }),
          Field({ label: "ETA", value: "Dec 25" }),
        ]),
        Actions([
          Button({ id: "track", label: "Track Package", style: "primary" }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    // Title, subtitle, text, fields in body
    expect(adaptive.body).toHaveLength(4);
    expect(adaptive.body[0].type).toBe("TextBlock"); // title
    expect(adaptive.body[1].type).toBe("TextBlock"); // subtitle
    expect(adaptive.body[2].type).toBe("TextBlock"); // text
    expect(adaptive.body[3].type).toBe("FactSet"); // fields

    // Actions at card level
    expect(adaptive.actions).toHaveLength(1);
    expect(adaptive.actions?.[0].title).toBe("Track Package");
  });
});

describe("cardToFallbackText", () => {
  it("generates fallback text for a card", () => {
    const card = Card({
      title: "Order Update",
      subtitle: "Status changed",
      children: [
        CardText("Your order is ready"),
        Fields([
          Field({ label: "Order ID", value: "#1234" }),
          Field({ label: "Status", value: "Ready" }),
        ]),
        Actions([
          Button({ id: "pickup", label: "Schedule Pickup" }),
          Button({ id: "delay", label: "Delay" }),
        ]),
      ],
    });

    const text = cardToFallbackText(card);

    expect(text).toContain("**Order Update**");
    expect(text).toContain("Status changed");
    expect(text).toContain("Your order is ready");
    expect(text).toContain("Order ID: #1234");
    expect(text).toContain("Status: Ready");
    // Actions excluded from fallback — interactive elements aren't meaningful in notifications
    expect(text).not.toContain("[Schedule Pickup]");
    expect(text).not.toContain("[Delay]");
  });

  it("handles card with only title", () => {
    const card = Card({ title: "Simple Card" });
    const text = cardToFallbackText(card);
    expect(text).toBe("**Simple Card**");
  });
});

describe("cardToAdaptiveCard with modal buttons", () => {
  it("adds msteams task/fetch hint for actionType modal", () => {
    const card = Card({
      children: [
        Actions([
          Button({ id: "open-dialog", label: "Open", actionType: "modal" }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.actions).toHaveLength(1);
    expect(adaptive.actions?.[0]).toMatchObject({
      type: "Action.Submit",
      title: "Open",
      data: {
        actionId: "open-dialog",
        msteams: { type: "task/fetch" },
      },
    });
  });

  it("lets a dialog button skip the card's input validation", () => {
    const card = Card({
      children: [
        TextInput({ id: "reason", label: "Reason" }),
        Actions([
          Button({ id: "deny", label: "Deny" }),
          Button({ id: "details", label: "Details", actionType: "modal" }),
        ]),
      ],
    });
    const [deny, details] = cardToAdaptiveCard(card).actions ?? [];

    expect(details).toMatchObject({ associatedInputs: "none" });
    expect(JSON.parse(JSON.stringify(deny))).not.toHaveProperty(
      "associatedInputs"
    );
  });
});

describe("cardToAdaptiveCard with select and radio_select in Actions", () => {
  it("converts Select to compact ChoiceSetInput in body", () => {
    const card = Card({
      children: [
        Actions([
          Select({
            id: "color",
            label: "Pick a color",
            options: [
              SelectOption({ label: "Red", value: "red" }),
              SelectOption({ label: "Blue", value: "blue" }),
            ],
            placeholder: "Choose...",
          }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0]).toMatchObject({
      type: "Input.ChoiceSet",
      id: "color",
      label: "Pick a color",
      style: "compact",
      isRequired: true,
      placeholder: "Choose...",
    });
    const choiceSet = adaptive.body[0] as {
      choices: { title: string; value: string }[];
    };
    expect(choiceSet.choices).toHaveLength(2);
    expect(choiceSet.choices[0]).toMatchObject({
      title: "Red",
      value: "red",
    });

    // Auto-injects submit button since there are no explicit buttons
    expect(adaptive.actions).toHaveLength(1);
    expect(adaptive.actions?.[0]).toMatchObject({
      type: "Action.Submit",
      title: "Submit",
      data: { actionId: "__auto_submit" },
    });
  });

  it("converts RadioSelect to expanded ChoiceSetInput in body", () => {
    const card = Card({
      children: [
        Actions([
          RadioSelect({
            id: "plan",
            label: "Choose Plan",
            options: [
              SelectOption({ label: "Free", value: "free" }),
              SelectOption({ label: "Pro", value: "pro" }),
            ],
          }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0]).toMatchObject({
      type: "Input.ChoiceSet",
      id: "plan",
      label: "Choose Plan",
      style: "expanded",
      isRequired: true,
    });

    // Auto-injects submit button
    expect(adaptive.actions).toHaveLength(1);
    expect(adaptive.actions?.[0]).toMatchObject({
      type: "Action.Submit",
      data: { actionId: "__auto_submit" },
    });
  });

  it("does NOT auto-inject submit when buttons are present", () => {
    const card = Card({
      children: [
        Actions([
          Select({
            id: "color",
            label: "Color",
            options: [SelectOption({ label: "Red", value: "red" })],
          }),
          Button({ id: "submit", label: "Submit", style: "primary" }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    // Select goes to body, button goes to actions
    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0]).toMatchObject({
      type: "Input.ChoiceSet",
      id: "color",
    });
    expect(adaptive.actions).toHaveLength(1);
    expect(adaptive.actions?.[0]).toMatchObject({
      type: "Action.Submit",
      title: "Submit",
    });
  });
});

describe("cardToAdaptiveCard with Actions among body content", () => {
  const radio = (id: string) =>
    RadioSelect({
      id,
      label: "Status",
      options: [
        SelectOption({ label: "On track", value: "on" }),
        SelectOption({ label: "At risk", value: "risk" }),
      ],
    });

  // `withSeparator` builds the divider Container, and the library leaves
  // `undefined` fields on its objects, so compare the serialized card.
  const toJson = (value: unknown) => JSON.parse(JSON.stringify(value));
  const bodyTypes = (card: { body: { type: string }[] }) =>
    card.body.map((element) => element.type);

  it("keeps trailing buttons in the card's action bar", () => {
    const adaptive = cardToAdaptiveCard(
      Card({
        children: [
          CardText("Deploy v2.4.1?"),
          Actions([Button({ id: "approve", label: "Approve" })]),
          Actions([Button({ id: "deny", label: "Deny" })]),
        ],
      })
    );

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.actions).toHaveLength(2);
    expect(adaptive.actions?.[0]).toMatchObject({
      type: "Action.Submit",
      data: { actionId: "approve" },
    });
  });

  it("renders each Actions in place as an ActionSet once content follows a button", () => {
    const adaptive = toJson(
      cardToAdaptiveCard(
        Card({
          children: [
            CardText("Goal 1", { style: "bold" }),
            Actions([
              Button({ id: "on", label: "On track", value: "g1" }),
              Button({ id: "risk", label: "At risk", value: "g1" }),
            ]),
            Divider(),
            CardText("Goal 2", { style: "bold" }),
            Actions([Button({ id: "on", label: "On track", value: "g2" })]),
          ],
        })
      )
    );

    expect(adaptive.actions).toBeUndefined();
    expect(bodyTypes(adaptive)).toEqual([
      "TextBlock",
      "ActionSet",
      "Container",
      "TextBlock",
      "ActionSet",
    ]);
    expect(adaptive.body[1].actions).toEqual([
      expect.objectContaining({
        type: "Action.Submit",
        title: "On track",
        data: { actionId: "on", value: "g1" },
      }),
      expect.objectContaining({
        type: "Action.Submit",
        title: "At risk",
        data: { actionId: "risk", value: "g1" },
      }),
    ]);
    // The last item's buttons render in place too, so every item looks the same.
    expect(adaptive.body[4].actions).toEqual([
      expect.objectContaining({ data: { actionId: "on", value: "g2" } }),
    ]);
  });

  it("renders an ActionSet inside the section that holds it", () => {
    const adaptive = toJson(
      cardToAdaptiveCard(
        Card({
          children: [
            Section([
              CardText("Goal 1"),
              Actions([Button({ id: "done", label: "Done" })]),
            ]),
            Section([CardText("Goal 2")]),
          ],
        })
      )
    );

    expect(adaptive.actions).toBeUndefined();
    expect(adaptive.body[0]).toMatchObject({
      type: "Container",
      items: [
        { type: "TextBlock", text: "Goal 1" },
        {
          type: "ActionSet",
          actions: [{ type: "Action.Submit", title: "Done" }],
        },
      ],
    });
  });

  it("keeps a group's inputs in place, followed by its buttons", () => {
    const adaptive = toJson(
      cardToAdaptiveCard(
        Card({
          children: [
            Actions([Button({ id: "save", label: "Save" }), radio("goal-1")]),
            CardText("Next goal"),
          ],
        })
      )
    );

    expect(adaptive.actions).toBeUndefined();
    expect(bodyTypes(adaptive)).toEqual([
      "Input.ChoiceSet",
      "ActionSet",
      "TextBlock",
    ]);
  });

  it("treats an input after a button as content", () => {
    const adaptive = toJson(
      cardToAdaptiveCard(
        Card({
          children: [
            Actions([Button({ id: "refresh", label: "Refresh" })]),
            Actions([radio("goal-1")]),
          ],
        })
      )
    );

    expect(bodyTypes(adaptive)).toEqual(["ActionSet", "Input.ChoiceSet"]);
    // The auto-injected Submit goes to the action bar, below the input it sends.
    expect(adaptive.actions).toEqual([
      expect.objectContaining({ data: { actionId: "__auto_submit" } }),
    ]);
  });

  it("ignores an empty section or a table with no columns after a button", () => {
    const card: TeamsCardElement = {
      children: [
        {
          children: [{ id: "ok", label: "OK", type: "button" }],
          type: "actions",
        },
        { children: [], type: "section" },
        { headers: [], rows: [], type: "table" },
      ],
      type: "card",
    };

    for (const adaptive of [
      toJson(primitivesCardToAdaptiveCard(card)),
      toJson(cardToAdaptiveCard(card as CardElement)),
    ]) {
      expect(adaptive.body).toHaveLength(0);
      expect(adaptive.actions).toHaveLength(1);
    }
  });

  it("drops a section left empty when its buttons move to the action bar", () => {
    const card: TeamsCardElement = {
      children: [
        { content: "Deploy v2.4.1?", type: "text" },
        {
          children: [
            {
              children: [{ id: "ok", label: "OK", type: "button" }],
              type: "actions",
            },
          ],
          type: "section",
        },
      ],
      type: "card",
    };

    for (const adaptive of [
      toJson(primitivesCardToAdaptiveCard(card)),
      toJson(cardToAdaptiveCard(card as CardElement)),
    ]) {
      expect(bodyTypes(adaptive)).toEqual(["TextBlock"]);
      expect(adaptive.actions).toHaveLength(1);
    }
  });

  it("renders a LinkButton-only group in place when content follows it", () => {
    const card: TeamsCardElement = {
      children: [
        {
          children: [
            {
              label: "Open",
              type: "link-button",
              url: "https://example.com/g1",
            },
          ],
          type: "actions",
        },
        { content: "Details", type: "text" },
      ],
      type: "card",
    };

    for (const adaptive of [
      toJson(primitivesCardToAdaptiveCard(card)),
      toJson(cardToAdaptiveCard(card as CardElement)),
    ]) {
      expect(adaptive.actions).toBeUndefined();
      expect(bodyTypes(adaptive)).toEqual(["ActionSet", "TextBlock"]);
      expect(adaptive.body[0].actions).toEqual([
        expect.objectContaining({
          title: "Open",
          type: "Action.OpenUrl",
          url: "https://example.com/g1",
        }),
      ]);
    }
  });

  it("keeps a dialog button's associatedInputs when it renders in place", () => {
    const adaptive = toJson(
      cardToAdaptiveCard(
        Card({
          children: [
            Actions([
              Button({ id: "why", label: "Explain", actionType: "modal" }),
            ]),
            CardText("Details"),
          ],
        })
      )
    );

    expect(adaptive.body[0].actions[0]).toMatchObject({
      associatedInputs: "none",
      data: { actionId: "why", msteams: { type: "task/fetch" } },
    });
  });

  it("adds one auto-injected Submit for several groups of inputs", () => {
    const adaptive = toJson(
      cardToAdaptiveCard(
        Card({
          children: [
            CardText("Goal 1", { style: "bold" }),
            Actions([radio("goal-1")]),
            Divider(),
            CardText("Goal 2", { style: "bold" }),
            Actions([radio("goal-2")]),
            Divider(),
          ],
        })
      )
    );

    expect(bodyTypes(adaptive)).toEqual([
      "TextBlock",
      "Input.ChoiceSet",
      "Container",
      "TextBlock",
      "Input.ChoiceSet",
      "Container",
    ]);
    expect(adaptive.actions).toEqual([
      expect.objectContaining({
        type: "Action.Submit",
        title: "Submit",
        data: { actionId: "__auto_submit" },
      }),
    ]);
  });

  it("still adds the auto-injected Submit when another group has buttons", () => {
    const adaptive = cardToAdaptiveCard(
      Card({
        children: [
          Actions([radio("goal-1")]),
          Actions([Button({ id: "skip", label: "Skip" })]),
        ],
      })
    );

    expect(
      toJson(adaptive.actions).map((action: { data: unknown }) => action.data)
    ).toEqual([{ actionId: "__auto_submit" }, { actionId: "skip" }]);
  });

  it("preserves an explicit dialog button with the auto-submit ID", () => {
    const card = Card({
      children: [
        Actions([radio("goal-1")]),
        Actions([radio("goal-2")]),
        Actions([
          Button({
            id: "__auto_submit",
            label: "Explain",
            actionType: "modal",
          }),
        ]),
      ],
    });

    expect(toJson(cardToAdaptiveCard(card)).actions).toMatchObject([
      { title: "Submit", data: { actionId: "__auto_submit" } },
      {
        title: "Explain",
        associatedInputs: "none",
        data: { actionId: "__auto_submit", msteams: { type: "task/fetch" } },
      },
    ]);
    // The cards subpath has no dialog metadata, but it keeps the button too.
    expect(
      toJson(
        primitivesCardToAdaptiveCard(card as unknown as TeamsCardElement)
      ).actions.map((action: { title: string }) => action.title)
    ).toEqual(["Submit", "Explain"]);
  });

  it("emits the same card as the cards subpath", () => {
    const radioJson = (id: string) => ({
      id,
      label: "Status",
      options: [{ label: "On track", value: "on" }],
      type: "radio_select" as const,
    });
    const card: TeamsCardElement = {
      children: [
        { content: "Goal 1", style: "bold", type: "text" },
        {
          children: [
            { id: "on", label: "On track", type: "button", value: "g1" },
            {
              label: "Open",
              type: "link-button",
              url: "https://example.com/g1",
            },
          ],
          type: "actions",
        },
        { type: "divider" },
        {
          children: [{ children: [radioJson("goal-2")], type: "actions" }],
          type: "section",
        },
        { children: [radioJson("goal-3")], type: "actions" },
      ],
      type: "card",
    };

    const primitives = toJson(primitivesCardToAdaptiveCard(card));
    const full = toJson(cardToAdaptiveCard(card as CardElement));

    // The library stamps its own defaults (spacing, isVisible, …) on every
    // element, so match on the subpath's keys, then pin what the subpath emits
    // for the elements this rule produces: `toMatchObject` alone would pass if
    // the subpath dropped a key from both sides.
    expect(full).toMatchObject(primitives);
    expect(bodyTypes(primitives)).toEqual([
      "TextBlock",
      "ActionSet",
      "Container",
      "Container",
      "Input.ChoiceSet",
    ]);
    expect(primitives.body[1]).toEqual({
      actions: [
        {
          data: { actionId: "on", value: "g1" },
          title: "On track",
          type: "Action.Submit",
        },
        {
          title: "Open",
          type: "Action.OpenUrl",
          url: "https://example.com/g1",
        },
      ],
      type: "ActionSet",
    });
    expect(primitives.actions).toEqual([
      {
        data: { actionId: "__auto_submit" },
        title: "Submit",
        type: "Action.Submit",
      },
    ]);
  });

  it("counts only buttons and link buttons as buttons", () => {
    const card = {
      children: [
        { children: [{ type: "unknown" }], type: "actions" },
        { content: "Below", type: "text" },
        {
          children: [{ id: "ok", label: "OK", type: "button" }],
          type: "actions",
        },
      ],
      type: "card",
    } as unknown as TeamsCardElement;

    for (const adaptive of [
      toJson(primitivesCardToAdaptiveCard(card)),
      toJson(cardToAdaptiveCard(card as unknown as CardElement)),
    ]) {
      expect(adaptive.body).toHaveLength(1);
      expect(adaptive.actions).toEqual([
        expect.objectContaining({ data: { actionId: "ok" } }),
      ]);
    }
  });
});

describe("cardToAdaptiveCard with text color", () => {
  const renderText = (
    content: string,
    options?: TextOptions
  ): Record<string, unknown> =>
    JSON.parse(
      JSON.stringify(
        cardToAdaptiveCard(Card({ children: [CardText(content, options)] }))
      )
    ).body[0];

  it.each([
    ["default", "Default"],
    ["accent", "Accent"],
    ["good", "Good"],
    ["warning", "Warning"],
    ["attention", "Attention"],
  ] as const)("renders %s as the TextBlock color %s", (color, expected) => {
    expect(renderText("Status", { color })).toMatchObject({
      type: "TextBlock",
      text: "Status",
      color: expected,
    });
  });

  it("combines a color with a style", () => {
    expect(
      renderText("Off track", { color: "attention", style: "bold" })
    ).toMatchObject({ weight: "Bolder", color: "Attention" });
    expect(
      renderText("Note", { color: "accent", style: "muted" })
    ).toMatchObject({ isSubtle: true, color: "Accent" });
  });

  it("leaves color off a TextBlock without one", () => {
    expect(renderText("Plain")).not.toHaveProperty("color");
  });

  it.each([
    "red",
    "__proto__",
    "toString",
    "constructor",
  ])("drops an unknown color %s on both converters", (value) => {
    const color = value as TextOptions["color"];
    const primitives = primitivesCardToAdaptiveCard({
      children: [{ color, content: "Status", type: "text" }],
      type: "card",
    }).body[0] as Record<string, unknown>;

    expect(Object.keys(primitives)).not.toContain("color");
    expect(Object.keys(renderText("Status", { color }))).not.toContain("color");
  });

  // `Object.hasOwn` coerces its key, and `["good"]` coerces to "good".
  it("drops a color that isn't a string on both converters", () => {
    const color = ["good"] as unknown as TextOptions["color"];
    const primitives = primitivesCardToAdaptiveCard({
      children: [{ color, content: "Status", type: "text" }],
      type: "card",
    }).body[0] as Record<string, unknown>;

    expect(Object.keys(primitives)).not.toContain("color");
    expect(Object.keys(renderText("Status", { color }))).not.toContain("color");
  });

  it.each([
    "default",
    "accent",
    "good",
    "warning",
    "attention",
  ] as const)("emits the same %s TextBlock as the cards subpath", (color) => {
    const primitives = primitivesCardToAdaptiveCard({
      children: [{ color, content: "Status", style: "bold", type: "text" }],
      type: "card",
    }).body[0] as Record<string, unknown>;
    const sdk = renderText("Status", { color, style: "bold" });

    // Pin the key set the subpath owns, as the Input.Text parity test does, so
    // a dropped `color` fails instead of vanishing from both sides.
    expect(Object.keys(primitives).sort()).toEqual([
      "color",
      "text",
      "type",
      "weight",
      "wrap",
    ]);
    expect(
      Object.fromEntries(Object.keys(primitives).map((key) => [key, sdk[key]]))
    ).toEqual(primitives);
    // Everything else the full adapter emits must be a library default, so an
    // SDK-only style field such as `isSubtle` fails here too.
    expect(
      Object.keys(sdk)
        .filter((key) => !(key in primitives))
        .sort()
    ).toEqual([
      "height",
      "isSortKey",
      "isVisible",
      "requires",
      "separator",
      "spacing",
    ]);
  });
});

describe("cardToAdaptiveCard with CardLink", () => {
  it("converts CardLink to a TextBlock with markdown link", () => {
    const card = Card({
      children: [CardLink({ url: "https://example.com", label: "Click here" })],
    });

    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.body).toHaveLength(1);
    expect(adaptive.body[0]).toMatchObject({
      type: "TextBlock",
      text: "[Click here](https://example.com)",
      wrap: true,
    });
  });
});

describe("cardToAdaptiveCard with Teams-specific hints", () => {
  it("sets msteams width when the card asks for full width", () => {
    const adaptive = cardToAdaptiveCard(Card({ title: "Wide", width: "full" }));

    expect(adaptive.msteams).toEqual({ width: "full" });
  });

  it("leaves msteams unset by default", () => {
    const adaptive = cardToAdaptiveCard(Card({ title: "Default" }));

    expect(adaptive.msteams).toBeUndefined();
  });

  it("forwards button tooltips to the actions", () => {
    const card = Card({
      children: [
        Actions([
          Button({
            id: "approve",
            label: "Approve",
            tooltip: "Approve the request",
          }),
          LinkButton({
            url: "https://example.com/docs",
            label: "View Docs",
            tooltip: "Opens the docs",
          }),
        ]),
      ],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.actions?.[0]).toMatchObject({
      type: "Action.Submit",
      tooltip: "Approve the request",
    });
    expect(adaptive.actions?.[1]).toMatchObject({
      type: "Action.OpenUrl",
      tooltip: "Opens the docs",
    });
  });

  it("leaves tooltip unset when none is given", () => {
    const card = Card({
      children: [Actions([Button({ id: "ok", label: "OK" })])],
    });
    const adaptive = cardToAdaptiveCard(card);

    expect(adaptive.actions?.[0]?.tooltip).toBeUndefined();
  });
});

describe("cardToAdaptiveCard with Table", () => {
  const renderTable = (options: TableOptions): ITable =>
    cardToAdaptiveCard(Card({ children: [Table(options)] })).body[0] as ITable;

  const cellTexts = (table: ITable, rowIndex: number): string[] =>
    (table.rows?.[rowIndex].cells ?? []).map(
      (cell) => (cell.items[0] as ITextBlock).text
    );

  it("renders a native Table with grid lines and a bold header row by default", () => {
    const table = renderTable({
      headers: ["Name", "Score"],
      rows: [
        ["Alice", "98"],
        ["Bob", "87"],
      ],
    });

    expect(table).toMatchObject({
      type: "Table",
      showGridLines: true,
      firstRowAsHeaders: true,
    });
    expect(table.gridStyle).toBeUndefined();
    expect(table.horizontalCellContentAlignment).toBeUndefined();
    expect(table.verticalCellContentAlignment).toBeUndefined();
    expect(table.columns).toHaveLength(2);
    expect(table.rows).toHaveLength(3);
    expect(table.rows?.[0]).toMatchObject({
      type: "TableRow",
      cells: [
        {
          type: "TableCell",
          items: [
            { type: "TextBlock", text: "Name", weight: "Bolder", wrap: true },
          ],
        },
        {
          type: "TableCell",
          items: [
            { type: "TextBlock", text: "Score", weight: "Bolder", wrap: true },
          ],
        },
      ],
    });
    expect(table.rows?.[1]).toMatchObject({
      type: "TableRow",
      cells: [
        { items: [{ type: "TextBlock", text: "Alice", wrap: true }] },
        { items: [{ type: "TextBlock", text: "98", wrap: true }] },
      ],
    });
    expect(
      (table.rows?.[1].cells?.[0].items[0] as ITextBlock).weight
    ).toBeUndefined();
  });

  it("weights every column 1 unless widths says otherwise", () => {
    expect(renderTable({ headers: ["A", "B"], rows: [] }).columns).toEqual([
      { width: 1 },
      { width: 1 },
    ]);
    expect(
      renderTable({ headers: ["A", "B", "C"], rows: [], widths: [3, 1] })
        .columns
    ).toEqual([{ width: 3 }, { width: 1 }, { width: 1 }]);
  });

  it("falls back to weight 1 for a width that is not a positive integer", () => {
    expect(
      renderTable({
        headers: ["A", "B", "C", "D", "E"],
        rows: [],
        widths: [0, -1, 1.5, Number.NaN, 2],
      }).columns
    ).toEqual([
      { width: 1 },
      { width: 1 },
      { width: 1 },
      { width: 1 },
      { width: 2 },
    ]);
  });

  it("maps per-column align onto the column definitions", () => {
    const table = renderTable({
      headers: ["A", "B", "C"],
      rows: [["1", "2", "3"]],
      align: ["left", "center", "right"],
    });

    expect(
      table.columns?.map((column) => column.horizontalCellContentAlignment)
    ).toEqual(["Left", "Center", "Right"]);
    expect(table.horizontalCellContentAlignment).toBeUndefined();
  });

  it.each([
    ["top", "Top"],
    ["center", "Center"],
    ["bottom", "Bottom"],
  ] as const)("maps verticalAlign %s to %s", (verticalAlign, expected) => {
    expect(
      renderTable({ headers: ["A"], rows: [], verticalAlign })
        .verticalCellContentAlignment
    ).toBe(expected);
  });

  it("omits the header row and the header flag for a headerless table", () => {
    const table = renderTable({ headers: [], rows: [["Alice", "98"]] });

    expect(table.firstRowAsHeaders).toBe(false);
    expect(table.columns).toHaveLength(2);
    expect(table.rows).toHaveLength(1);
    expect(cellTexts(table, 0)).toEqual(["Alice", "98"]);
    expect(
      (table.rows?.[0].cells?.[0].items[0] as ITextBlock).weight
    ).toBeUndefined();
  });

  it("emits no element for a table with no columns", () => {
    const render = (rows: string[][]) =>
      cardToAdaptiveCard(Card({ children: [Table({ headers: [], rows })] }))
        .body;

    expect(render([])).toEqual([]);
    expect(render([[]])).toEqual([]);
  });

  it("turns grid lines off on request", () => {
    expect(
      renderTable({ headers: ["A"], rows: [], gridLines: false }).showGridLines
    ).toBe(false);
  });

  it("passes gridStyle through", () => {
    expect(
      renderTable({ headers: ["A"], rows: [], gridStyle: "emphasis" }).gridStyle
    ).toBe("emphasis");
  });

  it("pads a ragged row with empty cells", () => {
    const table = renderTable({
      headers: ["A", "B", "C"],
      rows: [["1"], ["1", "2", "3", "4"]],
    });

    expect(table.columns).toHaveLength(4);
    expect(cellTexts(table, 0)).toEqual(["A", "B", "C", ""]);
    expect(cellTexts(table, 1)).toEqual(["1", "", "", ""]);
    expect(cellTexts(table, 2)).toEqual(["1", "2", "3", "4"]);
  });

  it("converts emoji placeholders in headers and cells", () => {
    const table = renderTable({
      headers: ["Status {{emoji:check}}"],
      rows: [["Done {{emoji:check}}"]],
    });

    expect(cellTexts(table, 0)).toEqual(["Status ✅"]);
    expect(cellTexts(table, 1)).toEqual(["Done ✅"]);
  });

  it("keeps the ASCII fallback text", () => {
    const text = cardToFallbackText(
      Card({
        children: [
          Table({
            headers: ["Name", "Score"],
            rows: [["Alice", "98"]],
            widths: [3, 1],
            gridStyle: "emphasis",
          }),
        ],
      })
    );

    expect(text).toContain("Name  | Score\n------|------\nAlice | 98");
  });

  // The two converters are independent implementations by design — the
  // primitives subpath may not import `@microsoft/teams.cards`. These cases
  // are what stops them drifting, so they exercise every option that differs
  // between them, not just the common path.
  it.each<{ name: string; options: TableOptions }>([
    {
      name: "a ragged table with alignment, widths and a grid style",
      options: {
        headers: ["Name", "Score"],
        rows: [["Alice", "98"], ["Bob"]],
        align: ["left", "right"],
        widths: [3, 1],
        gridStyle: "emphasis",
        verticalAlign: "center",
      },
    },
    {
      name: "a borderless table",
      options: {
        headers: ["Name"],
        rows: [["Alice"]],
        gridLines: false,
      },
    },
    {
      name: "a headerless table",
      options: {
        headers: [],
        rows: [["Alice", "98"]],
      },
    },
  ])("emits the same Table as the cards subpath for $name", ({ options }) => {
    const primitives = primitivesCardToAdaptiveCard({
      children: [{ ...options, type: "table" }],
      type: "card",
    }).body[0] as Record<string, unknown>;

    expect(JSON.parse(JSON.stringify(renderTable(options)))).toMatchObject(
      primitives
    );
  });
});

describe("cardToAdaptiveCard with TextInput", () => {
  const renderInput = (options: TextInputOptions): ITextInput =>
    cardToAdaptiveCard(Card({ children: [TextInput(options)] }))
      .body[0] as ITextInput;

  it("renders a required single-line Input.Text by default", () => {
    expect(renderInput({ id: "notes", label: "Notes" })).toMatchObject({
      type: "Input.Text",
      id: "notes",
      label: "Notes",
      isMultiline: false,
      isRequired: true,
    });
  });

  it("carries multiline, placeholder, maxLength and the initial value", () => {
    expect(
      renderInput({
        id: "notes",
        label: "Notes",
        multiline: true,
        optional: true,
        placeholder: "Type...",
        maxLength: 500,
        initialValue: "draft",
      })
    ).toMatchObject({
      type: "Input.Text",
      isMultiline: true,
      isRequired: false,
      placeholder: "Type...",
      maxLength: 500,
      value: "draft",
    });
  });

  it("converts emoji placeholders in the label", () => {
    expect(
      renderInput({ id: "notes", label: "Notes {{emoji:check}}" }).label
    ).toBe("Notes ✅");
  });

  it("maps the same fields as the dialog converter", () => {
    const options: TextInputOptions = {
      id: "notes",
      label: "Notes",
      multiline: true,
      optional: true,
      placeholder: "Type...",
      maxLength: 500,
      initialValue: "draft",
    };
    const inDialog = modalToAdaptiveCard(
      Modal({
        callbackId: "cb",
        title: "Feedback",
        children: [TextInput(options)],
      }),
      "ctx",
      "cb"
    ).body?.[0] as ITextInput;

    expect(renderInput(options)).toEqual(inDialog);
  });

  it.each([
    "actionId",
    "value",
    "msteams",
  ])("refuses a card input with the reserved ID %s", (id) => {
    expect(() => renderInput({ id, label: "Notes" })).toThrow(ValidationError);
    expect(() => renderInput({ id, label: "Notes" })).toThrow(
      `can't use the ID "${id}"`
    );
    expect(() =>
      primitivesCardToAdaptiveCard({
        children: [{ id, label: "Notes", type: "text_input" }],
        type: "card",
      })
    ).toThrow(`can't use the ID "${id}"`);
  });

  it("still lets a dialog input use an ID a card reserves", () => {
    const inDialog = modalToAdaptiveCard(
      Modal({
        callbackId: "cb",
        title: "Feedback",
        children: [TextInput({ id: "value", label: "Value" })],
      }),
      "ctx",
      "cb"
    ).body?.[0] as ITextInput;

    expect(inDialog).toMatchObject({ type: "Input.Text", id: "value" });
  });

  it("keeps a zero maxLength and empty strings on both subpaths", () => {
    const options: TextInputOptions = {
      id: "notes",
      label: "Notes",
      maxLength: 0,
      placeholder: "",
      initialValue: "",
    };
    const primitives = primitivesCardToAdaptiveCard({
      children: [{ ...options, type: "text_input" }],
      type: "card",
    }).body[0];

    const expected = { maxLength: 0, placeholder: "", value: "" };
    expect(primitives).toMatchObject(expected);
    expect(JSON.parse(JSON.stringify(renderInput(options)))).toMatchObject(
      expected
    );
  });

  it("falls back to the input label", () => {
    const text = cardToFallbackText(
      Card({
        title: "Feedback",
        children: [TextInput({ id: "notes", label: "Notes" })],
      })
    );

    expect(text).toContain("Notes");
  });

  it("emits the same Input.Text as the dependency-free cards subpath", () => {
    const options: TextInputOptions = {
      id: "notes",
      label: "Notes",
      multiline: true,
      optional: true,
      placeholder: "Type...",
      maxLength: 500,
      initialValue: "draft",
    };
    const primitives = primitivesCardToAdaptiveCard({
      children: [{ ...options, type: "text_input" }],
      type: "card",
    }).body[0] as Record<string, unknown>;
    const sdk = JSON.parse(JSON.stringify(renderInput(options))) as Record<
      string,
      unknown
    >;

    // The library builder stamps its own defaults (height, isVisible, …) that
    // the plain-object subpath does not, so pin the key set this subpath owns
    // rather than comparing whole objects — a `toMatchObject(primitives)` would
    // pass even if the subpath silently dropped one of them.
    expect(Object.keys(primitives).sort()).toEqual([
      "id",
      "isMultiline",
      "isRequired",
      "label",
      "maxLength",
      "placeholder",
      "type",
      "value",
    ]);
    const shared = Object.fromEntries(
      Object.keys(primitives).map((key) => [key, sdk[key]])
    );
    expect(shared).toEqual(primitives);
  });
});

describe("portable section layouts", () => {
  it.each([
    ["SDK", cardToAdaptiveCard],
    ["primitives", primitivesCardToAdaptiveCard],
  ] as const)("%s preserves button order before native columns and fallback", (_, render) => {
    const row = (id: string) => Actions([Button({ id, label: id })]);
    const columns = [Section([row("A2")]), Section([row("A3")])];
    const renderColumns = (children: typeof columns) =>
      render(
        Card({
          children: [row("A1"), Section(children, { layout: "columns" })],
        })
      );
    const submit = (actionId: string) => ({ data: { actionId } });
    const actionSet = (id: string) => ({
      type: "ActionSet",
      actions: [submit(id)],
    });

    const native = renderColumns(columns);
    expect(native.actions ?? []).toEqual([]);
    expect(native.body).toMatchObject([
      actionSet("A1"),
      {
        type: "ColumnSet",
        columns: [{ items: [actionSet("A2")] }, { items: [actionSet("A3")] }],
      },
    ]);

    const fallback = renderColumns([...columns, Section([])]);
    expect(fallback.body).toEqual([]);
    expect(fallback.actions).toMatchObject([
      submit("A1"),
      submit("A2"),
      submit("A3"),
    ]);
  });

  it("keeps buttons and input controls within their native column", () => {
    const card = Card({
      children: [
        Section(
          [
            Section([
              CardText("Choose a deployment"),
              Actions([
                Select({
                  id: "environment",
                  label: "Environment",
                  initialOption: "production",
                  options: [
                    SelectOption({ label: "Production", value: "production" }),
                  ],
                }),
                Button({ id: "deploy", label: "Deploy", value: "web" }),
              ]),
              CardText("This follows the controls"),
            ]),
            Section([
              CardText("Documentation"),
              Actions([
                LinkButton({
                  label: "Open docs",
                  url: "https://example.com/docs",
                }),
              ]),
            ]),
          ],
          { layout: "columns" }
        ),
      ],
    });
    const native = cardToAdaptiveCard(card);
    expect(native.actions ?? []).toEqual([]);
    expect(native.body).toMatchObject([
      {
        type: "ColumnSet",
        columns: [
          {
            type: "Column",
            width: "stretch",
            items: [
              { type: "TextBlock", text: "Choose a deployment" },
              {
                type: "Input.ChoiceSet",
                id: "environment",
                value: "production",
              },
              {
                type: "ActionSet",
                actions: [
                  {
                    type: "Action.Submit",
                    data: { actionId: "deploy", value: "web" },
                  },
                ],
              },
              { type: "TextBlock", text: "This follows the controls" },
            ],
          },
          {
            type: "Column",
            items: [
              { type: "TextBlock", text: "Documentation" },
              {
                type: "ActionSet",
                actions: [
                  { type: "Action.OpenUrl", url: "https://example.com/docs" },
                ],
              },
            ],
          },
        ],
      },
    ]);
    expect(JSON.parse(JSON.stringify(native))).toMatchObject(
      JSON.parse(JSON.stringify(primitivesCardToAdaptiveCard(card)))
    );
  });

  it.each([
    Section([]),
    Actions([]),
    Table({ headers: [], rows: [] }),
  ])("stacks the whole group if a column converts to nothing ($type)", (empty) => {
    const columns = [Section([empty]), Section([CardText("Visible")])];
    const native = Card({
      children: [Section(columns, { layout: "columns" })],
    });
    const stacked = Card({ children: [Section(columns)] });
    for (const render of [cardToAdaptiveCard, primitivesCardToAdaptiveCard]) {
      expect(render(native)).toEqual(render(stacked));
      expect(JSON.stringify(render(native))).toContain("Visible");
    }
  });

  it("uses up to three native columns and keeps wider groups in source order", () => {
    const labels = ["One", "Two", "Three", "Four"];
    const sections = labels.map((label) =>
      Section([CardText(label), Actions([Button({ id: label, label })])])
    );
    for (const render of [cardToAdaptiveCard, primitivesCardToAdaptiveCard]) {
      const renderColumns = (count: number) =>
        render(
          Card({
            children: [
              Section(sections.slice(0, count), { layout: "columns" }),
            ],
          })
        );
      expect(renderColumns(3).body).toMatchObject([
        {
          type: "ColumnSet",
          columns: [{ type: "Column" }, { type: "Column" }, { type: "Column" }],
        },
      ]);
      expect(renderColumns(4)).toMatchObject({
        body: [
          {
            type: "Container",
            items: labels.map((actionId) => ({
              items: [
                { text: actionId },
                { type: "ActionSet", actions: [{ data: { actionId } }] },
              ],
            })),
          },
        ],
      });
    }
  });

  it("flattens descendant layout hints without moving inline actions", () => {
    const card = Card({
      children: [
        Section(
          [
            Section([
              Section(
                [
                  Section([CardText("Nested column")]),
                  Section([CardText("Another nested column")]),
                ],
                { layout: "columns" }
              ),
              Section(
                [
                  CardText("Before"),
                  Actions([
                    Button({ id: "choose", label: "Choose", value: "chosen" }),
                  ]),
                  CardText("After"),
                ],
                { layout: "columns" }
              ),
              CardText("Last"),
            ]),
          ],
          { layout: "columns" }
        ),
      ],
    });
    for (const render of [cardToAdaptiveCard, primitivesCardToAdaptiveCard]) {
      const output = render(card);
      expect(output.actions ?? []).toEqual([]);
      expect(output.body).toMatchObject([
        {
          type: "ColumnSet",
          columns: [
            {
              items: [
                { type: "TextBlock", text: "Nested column" },
                { type: "TextBlock", text: "Another nested column" },
                { type: "TextBlock", text: "Before" },
                {
                  type: "ActionSet",
                  actions: [{ data: { actionId: "choose", value: "chosen" } }],
                },
                { type: "TextBlock", text: "After" },
                { type: "TextBlock", text: "Last" },
              ],
            },
          ],
        },
      ]);
    }
  });

  it.each([
    true,
    false,
  ])("keeps one automatic submit in the action bar (native: %s)", (native) => {
    const choice = (id: string) =>
      RadioSelect({
        id,
        label: "Choose",
        options: [SelectOption({ label: "Yes", value: "yes" })],
      });
    const card = Card({
      children: [
        Section(
          [
            Section([Actions([choice("in-column")])]),
            ...(native ? [] : [Section([])]),
          ],
          { layout: "columns" }
        ),
        Actions([choice("outside-column")]),
      ],
    });

    for (const render of [cardToAdaptiveCard, primitivesCardToAdaptiveCard]) {
      const output = render(card);
      expect(output.body).toMatchObject([
        native
          ? {
              type: "ColumnSet",
              columns: [
                { items: [{ id: "in-column", type: "Input.ChoiceSet" }] },
              ],
            }
          : {
              type: "Container",
              items: [
                { items: [{ id: "in-column", type: "Input.ChoiceSet" }] },
              ],
            },
        { id: "outside-column", type: "Input.ChoiceSet" },
      ]);
      expect(output.actions).toMatchObject([
        { type: "Action.Submit", data: { actionId: "__auto_submit" } },
      ]);
    }
  });

  it("stacks carousel groups without requiring a newer Teams host", () => {
    const card = Card({
      children: [
        Section(
          [
            Section([
              CardText("First"),
              Actions([Button({ id: "first", label: "Choose first" })]),
            ]),
            Section([
              CardText("Second"),
              Actions([Button({ id: "second", label: "Choose second" })]),
            ]),
          ],
          { layout: "carousel" }
        ),
      ],
    });
    const rendered = cardToAdaptiveCard(card);
    expect(JSON.stringify(rendered)).not.toContain('"Carousel"');
    expect(rendered.body).toMatchObject([
      {
        type: "Container",
        items: [
          ...["first", "second"].map((actionId) => ({
            type: "Container",
            items: [
              { type: "TextBlock" },
              { type: "ActionSet", actions: [{ data: { actionId } }] },
            ],
          })),
        ],
      },
    ]);
    expect(rendered.actions ?? []).toEqual([]);
    expect(JSON.parse(JSON.stringify(rendered))).toMatchObject(
      JSON.parse(JSON.stringify(primitivesCardToAdaptiveCard(card)))
    );
  });

  it("stacks mixed column children without dropping buttons", () => {
    const rendered = cardToAdaptiveCard(
      Card({
        children: [
          Section(
            [
              CardText("Before"),
              Actions([Button({ id: "choose", label: "Choose" })]),
              CardText("After"),
            ],
            { layout: "columns" }
          ),
        ],
      })
    );
    expect(rendered.body).toMatchObject([
      {
        type: "Container",
        items: [
          { text: "Before" },
          { type: "ActionSet", actions: [{ data: { actionId: "choose" } }] },
          { text: "After" },
        ],
      },
    ]);
    expect(rendered.actions ?? []).toEqual([]);
  });
});

describe("prepareTeamsMessage", () => {
  it("passes a null message through instead of probing it for a card", () => {
    expect(prepareTeamsMessage(null as never)).toEqual({
      files: [],
      message: null,
    });
  });
});
