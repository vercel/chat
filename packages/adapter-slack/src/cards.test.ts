import { ValidationError } from "@chat-adapter/shared";
import {
  Actions,
  Button,
  Card,
  CardLink,
  CardText,
  Chart,
  Divider,
  Field,
  Fields,
  Image,
  LinkButton,
  RadioSelect,
  Section,
  Select,
  SelectOption,
  Table,
  TextInput,
} from "chat";
import { describe, expect, it } from "vitest";
import { cardToSlackBlocks } from "./blocks";
import { cardToBlockKit, cardToFallbackText } from "./cards";

describe("cardToBlockKit", () => {
  it("converts a simple card with title", () => {
    const card = Card({ title: "Welcome" });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({
      type: "header",
      text: {
        type: "plain_text",
        text: "Welcome",
        emoji: true,
      },
    });
  });

  it("converts a card with title and subtitle", () => {
    const card = Card({
      title: "Order Update",
      subtitle: "Your order is on its way",
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe("header");
    expect(blocks[1]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "Your order is on its way" }],
    });
  });

  it("converts a card with header image", () => {
    const card = Card({
      title: "Product",
      imageUrl: "https://example.com/product.png",
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toEqual({
      type: "image",
      image_url: "https://example.com/product.png",
      alt_text: "Product",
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
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(3);

    // Regular text
    expect(blocks[0]).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: "Regular text" },
    });

    // Bold text
    expect(blocks[1]).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: "*Bold text*" },
    });

    // Muted text (uses context block)
    expect(blocks[2]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "Muted text" }],
    });
  });

  it("converts image elements", () => {
    const card = Card({
      children: [
        Image({ url: "https://example.com/img.png", alt: "My image" }),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({
      type: "image",
      image_url: "https://example.com/img.png",
      alt_text: "My image",
    });
  });

  it("converts divider elements", () => {
    const card = Card({
      children: [Divider()],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({ type: "divider" });
  });

  it("converts actions with buttons", () => {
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
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("actions");

    const elements = blocks[0].elements as Array<{
      type: string;
      text: { type: string; text: string; emoji: boolean };
      action_id: string;
      value?: string;
      style?: string;
    }>;
    expect(elements).toHaveLength(3);

    expect(elements[0]).toEqual({
      type: "button",
      text: { type: "plain_text", text: "Approve", emoji: true },
      action_id: "approve",
      style: "primary",
    });

    expect(elements[1]).toEqual({
      type: "button",
      text: { type: "plain_text", text: "Reject", emoji: true },
      action_id: "reject",
      value: "data-123",
      style: "danger",
    });

    expect(elements[2]).toEqual({
      type: "button",
      text: { type: "plain_text", text: "Skip", emoji: true },
      action_id: "skip",
    });
  });

  it("converts link buttons with url property", () => {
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
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("actions");

    const elements = blocks[0].elements as Array<{
      type: string;
      text: { type: string; text: string; emoji: boolean };
      action_id: string;
      url: string;
      style?: string;
    }>;
    expect(elements).toHaveLength(1);

    expect(elements[0].type).toBe("button");
    expect(elements[0].text).toEqual({
      type: "plain_text",
      text: "View Docs",
      emoji: true,
    });
    expect(elements[0].url).toBe("https://example.com/docs");
    expect(elements[0].style).toBe("primary");
  });

  it("uses custom link button action ids", () => {
    const card = Card({
      children: [
        Actions([
          LinkButton({
            id: "agent_slack_auth_signin",
            url: "https://vercel.com/oauth/authorize",
            label: "Sign in",
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    const elements = blocks[0].elements as Array<{ action_id: string }>;
    expect(elements[0].action_id).toBe("agent_slack_auth_signin");
  });

  describe.each([
    ["cardToBlockKit", cardToBlockKit],
    ["cardToSlackBlocks", cardToSlackBlocks],
  ] as const)("%s button labels", (_name, render) => {
    function renderButtons(approve?: string, open?: string) {
      const buttons = [
        Button({
          id: "approve",
          label: "Approve",
          value: "42",
          accessibilityLabel: approve,
          tooltip: "Confirm",
        }),
        LinkButton({
          url: "https://example.com/42",
          label: "Open",
          accessibilityLabel: open,
          tooltip: "Details",
        }),
      ];
      const [block] = render({
        type: "card",
        children: [{ type: "actions", children: buttons }],
      });
      return block.elements as unknown[];
    }

    it("keeps visible text, actions, and links intact", () => {
      expect(
        renderButtons("Approve deployment 42", "Open deployment 42")
      ).toMatchObject([
        {
          accessibility_label: "Approve deployment 42",
          text: { text: "Approve" },
          action_id: "approve",
          value: "42",
        },
        {
          accessibility_label: "Open deployment 42",
          text: { text: "Open" },
          action_id: "link-https://example.com/42",
          url: "https://example.com/42",
        },
      ]);
    });

    it.each([
      undefined,
      "",
      " \t\n",
    ])("omits blank or missing labels (%j)", (label) => {
      const buttons = renderButtons(label, label);
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button).not.toHaveProperty("accessibility_label");
      }
    });

    it.each([
      ["a".repeat(75), "a".repeat(75)],
      ["a".repeat(76), `${"a".repeat(74)}…`],
      [`${"a".repeat(73)}🚀b`, `${"a".repeat(73)}…`],
    ])("limits labels to 75 characters (%s)", (label, expected) => {
      expect(renderButtons(label, label)).toMatchObject([
        { accessibility_label: expected },
        { accessibility_label: expected },
      ]);
    });
  });

  it("preserves button visibility and sets disabled only when true", () => {
    const card = Card({
      children: [
        Actions([
          Button({
            id: "approve",
            label: "Approve",
            disabled: true,
            style: "primary",
            value: "42",
            visibleTo: ["U123"],
          }),
          LinkButton({
            url: "https://example.com",
            label: "Open",
            visibleTo: ["U123", "U456"],
          }),
          Button({ id: "everyone", label: "Everyone", disabled: false }),
          Button({ id: "empty", label: "Empty", visibleTo: [] }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    const elements = blocks[0].elements as Array<{
      visible_to_user_ids?: string[];
    }>;
    expect(elements[0]).toMatchObject({
      action_id: "approve",
      disabled: true,
      style: "primary",
      value: "42",
      visible_to_user_ids: ["U123"],
    });
    expect(elements[2]).not.toHaveProperty("disabled");
    expect(elements[3]).not.toHaveProperty("disabled");
    expect(elements[1].visible_to_user_ids).toEqual(["U123", "U456"]);
    expect(elements[2]).not.toHaveProperty("visible_to_user_ids");
    expect(elements[3]).not.toHaveProperty("visible_to_user_ids");
  });

  it("deduplicates visibleTo and throws ValidationError above Slack's 10-user limit", () => {
    const tenUsers = Array.from({ length: 10 }, (_, i) => `U${i + 1}`);
    const elevenWithDup = [...tenUsers, "U1"];
    const elevenUnique = [...tenUsers, "U11"];

    const card = Card({
      children: [
        Actions([
          Button({ id: "ten", label: "Ten", visibleTo: tenUsers }),
          Button({ id: "deduped", label: "Deduped", visibleTo: elevenWithDup }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);
    const elements = blocks[0].elements as Array<{
      visible_to_user_ids?: string[];
    }>;

    expect(elements[0].visible_to_user_ids).toEqual(tenUsers);
    expect(elements[1].visible_to_user_ids).toEqual(tenUsers);

    expect(() =>
      cardToBlockKit(
        Card({
          children: [
            Actions([
              Button({
                id: "eleven",
                label: "Eleven",
                visibleTo: elevenUnique,
              }),
            ]),
          ],
        })
      )
    ).toThrow("at most 10 unique user IDs");

    expect(() =>
      cardToBlockKit(
        Card({
          children: [
            Actions([
              LinkButton({
                url: "https://example.com",
                label: "Eleven Link",
                visibleTo: elevenUnique,
              }),
            ]),
          ],
        })
      )
    ).toThrow("at most 10 unique user IDs");
  });

  it("converts fields", () => {
    const card = Card({
      children: [
        Fields([
          Field({ label: "Status", value: "Active" }),
          Field({ label: "Priority", value: "High" }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("section");
    expect(blocks[0].fields).toEqual([
      { type: "mrkdwn", text: "*Status*\nActive" },
      { type: "mrkdwn", text: "*Priority*\nHigh" },
    ]);
  });

  it("flattens section children", () => {
    const card = Card({
      children: [Section([CardText("Inside section"), Divider()])],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe("section");
    expect(blocks[1].type).toBe("divider");
  });

  it("converts a complete card", () => {
    const card = Card({
      title: "Order #1234",
      subtitle: "Status update",
      children: [
        CardText("Your order has been shipped!"),
        Divider(),
        Fields([
          Field({ label: "Tracking", value: "ABC123" }),
          Field({ label: "ETA", value: "Dec 25" }),
        ]),
        Actions([
          Button({ id: "track", label: "Track Package", style: "primary" }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(6);
    expect(blocks[0].type).toBe("header");
    expect(blocks[1].type).toBe("context");
    expect(blocks[2].type).toBe("section");
    expect(blocks[3].type).toBe("divider");
    expect(blocks[4].type).toBe("section");
    expect(blocks[5].type).toBe("actions");
  });
});

describe("cardToBlockKit with text inputs", () => {
  it("renders the label as escaped mrkdwn with emoji converted", () => {
    const card = Card({
      children: [
        TextInput({
          id: "notes",
          label: "{{emoji:memo}} Notes <optional> & more",
        }),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toEqual([
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":memo: Notes &lt;optional&gt; &amp; more",
        },
      },
    ]);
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

    expect(text).toContain("*Order Update*");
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
    expect(text).toBe("*Simple Card*");
  });
});

describe("cardToBlockKit Slack length limits", () => {
  it("cuts a long header, section, and button label", () => {
    const card = Card({
      title: "q".repeat(400),
      children: [
        CardText("b".repeat(5000)),
        Actions([Button({ id: "ask", label: "c".repeat(80) })]),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0]).toEqual({
      type: "header",
      text: {
        type: "plain_text",
        text: `${"q".repeat(149)}…`,
        emoji: true,
      },
    });
    expect(blocks[1]).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: `${"b".repeat(2999)}…` },
    });
    expect(blocks[2]).toEqual({
      type: "actions",
      elements: [
        {
          type: "button",
          text: {
            type: "plain_text",
            text: `${"c".repeat(74)}…`,
            emoji: true,
          },
          action_id: "ask",
        },
      ],
    });
  });

  it("leaves a header that already fits", () => {
    const title = "q".repeat(150);
    const blocks = cardToBlockKit(Card({ title }));

    expect(blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: title, emoji: true },
    });
  });

  it("backs up one unit when the cut would split an emoji", () => {
    const title = `${"q".repeat(148)}🙂tail`;
    const blocks = cardToBlockKit(Card({ title }));

    expect(blocks[0]).toEqual({
      type: "header",
      text: {
        type: "plain_text",
        text: `${"q".repeat(148)}…`,
        emoji: true,
      },
    });
  });
});

describe("cardToBlockKit Slack length limits for other fields", () => {
  const sectionText = (block: unknown) =>
    (block as { text: { text: string } }).text.text;

  it("keeps the closing asterisk when cutting bold text", () => {
    const blocks = cardToBlockKit(
      Card({ children: [CardText("b".repeat(5000), { style: "bold" })] })
    );

    expect(sectionText(blocks[0])).toBe(`*${"b".repeat(2997)}…*`);
  });

  it("cuts muted text in the context element", () => {
    const blocks = cardToBlockKit(
      Card({ children: [CardText("m".repeat(5000), { style: "muted" })] })
    );

    expect(blocks[0]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: `${"m".repeat(2999)}…` }],
    });
  });

  it("cuts the subtitle context element", () => {
    const blocks = cardToBlockKit(Card({ subtitle: "s".repeat(5000) }));

    expect(blocks[0]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: `${"s".repeat(2999)}…` }],
    });
  });

  it("cuts header image and image element alt text", () => {
    const blocks = cardToBlockKit(
      Card({
        title: "t".repeat(2500),
        imageUrl: "https://example.com/hero.png",
        children: [
          Image({ url: "https://example.com/img.png", alt: "a".repeat(2500) }),
        ],
      })
    );

    expect(blocks[1]).toMatchObject({
      type: "image",
      alt_text: `${"t".repeat(1999)}…`,
    });
    expect(blocks[2]).toMatchObject({
      type: "image",
      alt_text: `${"a".repeat(1999)}…`,
    });
  });

  it("cuts a long field label and value to the per-field limit", () => {
    const blocks = cardToBlockKit(
      Card({
        children: [
          Fields([
            Field({ label: "L".repeat(3000), value: "V".repeat(3000) }),
            Field({ label: "L".repeat(3000), value: "short" }),
          ]),
        ],
      })
    );
    const fields = (blocks[0] as { fields: { text: string }[] }).fields;

    expect(fields[0].text).toBe(`*${"L".repeat(998)}…*\n${"V".repeat(997)}…`);
    expect(fields[0].text).toHaveLength(2000);
    expect(fields[1].text).toBe(`*${"L".repeat(1991)}…*\nshort`);
    expect(fields[1].text).toHaveLength(2000);
  });

  it("cuts only the link label so the whole link fits", () => {
    const url = `https://example.com/${"p".repeat(980)}`;
    const blocks = cardToBlockKit(
      Card({ children: [CardLink({ url, label: "l".repeat(5000) })] })
    );
    const text = sectionText(blocks[0]);

    expect(text).toHaveLength(3000);
    expect(text.startsWith(`<${url}|`)).toBe(true);
    expect(text.endsWith("…>")).toBe(true);
  });

  it("cuts select option text, description, and placeholder", () => {
    const blocks = cardToBlockKit(
      Card({
        children: [
          Actions([
            Select({
              id: "pick",
              label: "Pick",
              placeholder: "p".repeat(200),
              initialOption: "a",
              options: [
                SelectOption({
                  label: "o".repeat(100),
                  value: "a",
                  description: "d".repeat(100),
                }),
              ],
            }),
          ]),
        ],
      })
    );
    const select = (
      blocks[0] as {
        elements: {
          placeholder: { text: string };
          options: unknown[];
          initial_option: unknown;
        }[];
      }
    ).elements[0];

    expect(select.placeholder.text).toBe(`${"p".repeat(149)}…`);
    expect(select.options[0]).toEqual({
      text: { type: "plain_text", text: `${"o".repeat(74)}…` },
      value: "a",
      description: { type: "plain_text", text: `${"d".repeat(74)}…` },
    });
    expect(select.initial_option).toEqual(select.options[0]);
  });

  it("cuts radio option text and description", () => {
    const blocks = cardToBlockKit(
      Card({
        children: [
          Actions([
            RadioSelect({
              id: "plan",
              label: "Plan",
              initialOption: "a",
              options: [
                SelectOption({
                  label: "o".repeat(100),
                  value: "a",
                  description: "d".repeat(100),
                }),
              ],
            }),
          ]),
        ],
      })
    );
    const radio = (
      blocks[0] as {
        elements: { options: unknown[]; initial_option: unknown }[];
      }
    ).elements[0];

    expect(radio.options[0]).toEqual({
      text: { type: "mrkdwn", text: `${"o".repeat(74)}…` },
      value: "a",
      description: { type: "mrkdwn", text: `${"d".repeat(74)}…` },
    });
    expect(radio.initial_option).toEqual(radio.options[0]);
  });

  it("cuts a text input label without splitting an HTML entity", () => {
    const blocks = cardToBlockKit(
      Card({ children: [TextInput({ id: "q", label: "<".repeat(1000) })] })
    );

    expect(sectionText(blocks[0])).toBe(`${"&lt;".repeat(749)}…`);
  });

  it("backs up before an unclosed mention or link", () => {
    const blocks = cardToBlockKit(
      Card({
        children: [CardText(`${"x".repeat(2990)} <https://example.com|docs>`)],
      })
    );

    expect(sectionText(blocks[0])).toBe(`${"x".repeat(2990)} …`);
  });

  it("backs up before the link when the cut lands in an entity inside it", () => {
    const head = "x".repeat(2980);
    const blocks = cardToBlockKit(
      Card({
        children: [CardText(`${head} <https://e.co?a=1&amp;b=2|docs>`)],
      })
    );

    expect(sectionText(blocks[0])).toBe(`${head} …`);
  });

  it("closes an open code fence when the closing fence fits", () => {
    const head = `\`\`\`\n${"c".repeat(2900)}`;
    const blocks = cardToBlockKit(
      Card({
        children: [
          CardText(`${head} <https://example.com/${"u".repeat(200)}>`),
        ],
      })
    );

    expect(sectionText(blocks[0])).toBe(`${head} …\n\`\`\``);
  });

  it("cuts further to close an open code fence", () => {
    const content = `\`\`\`\n${"c".repeat(5000)}`;
    const blocks = cardToBlockKit(Card({ children: [CardText(content)] }));

    const text = sectionText(blocks[0]);
    expect(text).toBe(`${content.slice(0, 2995)}…\n\`\`\``);
    expect(text).toHaveLength(3000);
  });

  it("keeps text after a stray < that starts no Slack token", () => {
    const content = `if x < 5 then ${"y".repeat(5000)}`;
    const blocks = cardToBlockKit(Card({ children: [CardText(content)] }));

    expect(sectionText(blocks[0])).toBe(`${content.slice(0, 2999)}…`);
  });
});

describe("cardToBlockKit Slack item count limits", () => {
  it.each([
    [25, [25]],
    [26, [25, 1]],
    [51, [25, 25, 1]],
  ])("renders %i actions in blocks of %j", (count, sizes) => {
    const ids = Array.from({ length: count }, (_, i) => `b${i}`);
    const blocks = cardToBlockKit(
      Card({
        children: [
          Actions(ids.map((id) => Button({ id, label: id }))),
          Divider(),
        ],
      })
    );

    const groups = blocks.slice(0, -1).map((block) => {
      expect(block.type).toBe("actions");
      return (block.elements as { action_id: string }[]).map(
        (element) => element.action_id
      );
    });
    expect(groups.map((group) => group.length)).toEqual(sizes);
    expect(groups.flat()).toEqual(ids);
    expect(blocks.at(-1)).toEqual({ type: "divider" });
  });

  it.each([
    [10, [10]],
    [11, [10, 1]],
    [21, [10, 10, 1]],
  ])("renders %i fields in blocks of %j", (count, sizes) => {
    const labels = Array.from({ length: count }, (_, i) => `L${i}`);
    const blocks = cardToBlockKit(
      Card({
        children: [
          Section([
            Fields(labels.map((label) => Field({ label, value: "v" }))),
          ]),
          Divider(),
        ],
      })
    );

    const groups = blocks.slice(0, -1).map((block) => {
      expect(block.type).toBe("section");
      return (block.fields as { text: string }[]).map((field) => field.text);
    });
    expect(groups.map((group) => group.length)).toEqual(sizes);
    expect(groups.flat()).toEqual(labels.map((label) => `*${label}*\nv`));
    expect(blocks.at(-1)).toEqual({ type: "divider" });
  });
});

describe("cardToBlockKit with select elements", () => {
  it("keeps all 100 select options in order and rejects longer lists", () => {
    const options = Array.from({ length: 100 }, (_, i) =>
      SelectOption({ label: `Item ${i + 1}`, value: `v${i + 1}` })
    );
    const render = () => {
      const select = Select({
        id: "category",
        label: "Category",
        initialOption: "v100",
        options,
      });
      return cardToBlockKit(Card({ children: [Actions([select])] }));
    };

    const expected = options.map(({ label, value }) => ({
      text: { type: "plain_text", text: label },
      value,
    }));
    expect(render()[0].elements).toMatchObject([
      {
        options: expected,
        initial_option: expected[99],
        show_search_input: true,
      },
    ]);

    options.push(SelectOption({ label: "Item 101", value: "v101" }));
    expect(render).toThrow(ValidationError);
    expect(render).toThrow(
      'Slack supports at most 100 options in select "category" (got 101)'
    );
  });

  it("converts actions with select element", () => {
    const card = Card({
      children: [
        Actions([
          Select({
            id: "priority",
            label: "Priority",
            placeholder: "Select priority",
            options: [
              SelectOption({ label: "High", value: "high" }),
              SelectOption({ label: "Medium", value: "medium" }),
              SelectOption({ label: "Low", value: "low" }),
            ],
            initialOption: "medium",
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("actions");

    const elements = blocks[0].elements as Array<{
      type: string;
      action_id: string;
      placeholder?: { type: string; text: string };
      options: Array<{ text: { type: string; text: string }; value: string }>;
      initial_option?: { text: { type: string; text: string }; value: string };
    }>;
    expect(elements).toHaveLength(1);

    expect(elements[0].type).toBe("static_select");
    expect(elements[0].action_id).toBe("priority");
    expect(elements[0].placeholder).toEqual({
      type: "plain_text",
      text: "Select priority",
    });
    expect(elements[0].options).toHaveLength(3);
    expect(elements[0].options[0]).toEqual({
      text: { type: "plain_text", text: "High" },
      value: "high",
    });
    expect(elements[0].initial_option).toEqual({
      text: { type: "plain_text", text: "Medium" },
      value: "medium",
    });
  });

  it("converts actions with mixed buttons and selects", () => {
    const card = Card({
      children: [
        Actions([
          Select({
            id: "status",
            label: "Status",
            options: [
              SelectOption({ label: "Open", value: "open" }),
              SelectOption({ label: "Closed", value: "closed" }),
            ],
          }),
          Button({ id: "submit", label: "Submit", style: "primary" }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    const elements = blocks[0].elements as Array<{
      type: string;
      action_id: string;
    }>;
    expect(elements).toHaveLength(2);
    expect(elements[0].type).toBe("static_select");
    expect(elements[0].action_id).toBe("status");
    expect(elements[1].type).toBe("button");
    expect(elements[1].action_id).toBe("submit");
  });

  it("converts select without placeholder or initial option", () => {
    const card = Card({
      children: [
        Actions([
          Select({
            id: "category",
            label: "Category",
            options: [
              SelectOption({ label: "Bug", value: "bug" }),
              SelectOption({ label: "Feature", value: "feature" }),
            ],
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    const elements = blocks[0].elements as Array<{
      type: string;
      action_id: string;
      placeholder?: unknown;
      initial_option?: unknown;
    }>;
    expect(elements[0].type).toBe("static_select");
    expect(elements[0].placeholder).toBeUndefined();
    expect(elements[0].initial_option).toBeUndefined();
  });
});

describe("cardToBlockKit with radio select elements", () => {
  it("converts actions with radio select element", () => {
    const card = Card({
      children: [
        Actions([
          RadioSelect({
            id: "plan",
            label: "Choose Plan",
            options: [
              SelectOption({ label: "Basic", value: "basic" }),
              SelectOption({ label: "Pro", value: "pro" }),
              SelectOption({ label: "Enterprise", value: "enterprise" }),
            ],
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("actions");

    const elements = blocks[0].elements as Array<{
      type: string;
      action_id: string;
      options: Array<{ text: { type: string; text: string }; value: string }>;
    }>;
    expect(elements).toHaveLength(1);
    expect(elements[0].type).toBe("radio_buttons");
    expect(elements[0].action_id).toBe("plan");
    expect(elements[0].options).toHaveLength(3);
  });

  it("uses mrkdwn type for radio select labels", () => {
    const card = Card({
      children: [
        Actions([
          RadioSelect({
            id: "option",
            label: "Choose",
            options: [SelectOption({ label: "Option A", value: "a" })],
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    const elements = blocks[0].elements as Array<{
      options: Array<{ text: { type: string; text: string } }>;
    }>;
    expect(elements[0].options[0].text.type).toBe("mrkdwn");
    expect(elements[0].options[0].text.text).toBe("Option A");
  });

  it("limits radio select options to 10", () => {
    const options = Array.from({ length: 15 }, (_, i) =>
      SelectOption({ label: `Option ${i + 1}`, value: `opt${i + 1}` })
    );
    const card = Card({
      children: [
        Actions([
          RadioSelect({
            id: "many_options",
            label: "Many Options",
            options,
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    const elements = blocks[0].elements as Array<{
      options: unknown[];
    }>;
    expect(elements[0].options).toHaveLength(10);
  });
});

describe("cardToBlockKit with select option descriptions", () => {
  it("includes description in select options with plain_text type", () => {
    const card = Card({
      children: [
        Actions([
          Select({
            id: "plan",
            label: "Plan",
            options: [
              SelectOption({
                label: "Basic",
                value: "basic",
                description: "For individuals",
              }),
              SelectOption({
                label: "Pro",
                value: "pro",
                description: "For teams",
              }),
            ],
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    const elements = blocks[0].elements as Array<{
      options: Array<{
        text: { type: string; text: string };
        value: string;
        description?: { type: string; text: string };
      }>;
    }>;
    expect(elements[0].options[0].description).toEqual({
      type: "plain_text",
      text: "For individuals",
    });
    expect(elements[0].options[1].description).toEqual({
      type: "plain_text",
      text: "For teams",
    });
  });

  it("includes description in radio select options with mrkdwn type", () => {
    const card = Card({
      children: [
        Actions([
          RadioSelect({
            id: "plan",
            label: "Plan",
            options: [
              SelectOption({
                label: "Basic",
                value: "basic",
                description: "For *individuals*",
              }),
              SelectOption({
                label: "Pro",
                value: "pro",
                description: "For _teams_",
              }),
            ],
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    const elements = blocks[0].elements as Array<{
      options: Array<{
        text: { type: string; text: string };
        value: string;
        description?: { type: string; text: string };
      }>;
    }>;
    expect(elements[0].options[0].description).toEqual({
      type: "mrkdwn",
      text: "For *individuals*",
    });
    expect(elements[0].options[1].description).toEqual({
      type: "mrkdwn",
      text: "For _teams_",
    });
  });

  it("omits description when not provided", () => {
    const card = Card({
      children: [
        Actions([
          Select({
            id: "category",
            label: "Category",
            options: [
              SelectOption({ label: "Bug", value: "bug" }),
              SelectOption({ label: "Feature", value: "feature" }),
            ],
          }),
        ]),
      ],
    });
    const blocks = cardToBlockKit(card);

    const elements = blocks[0].elements as Array<{
      options: Array<{
        description?: unknown;
      }>;
    }>;
    expect(elements[0].options[0].description).toBeUndefined();
    expect(elements[0].options[1].description).toBeUndefined();
  });
});

describe("markdown bold to Slack mrkdwn conversion", () => {
  it("converts **bold** to *bold* in CardText content", () => {
    const card = Card({
      children: [CardText("The **domain** is example.com")],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0]).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: "The *domain* is example.com" },
    });
  });

  it("converts multiple **bold** segments in one CardText", () => {
    const card = Card({
      children: [
        CardText("**Project**: my-app, **Status**: active, **Branch**: main"),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0].text.text).toBe(
      "*Project*: my-app, *Status*: active, *Branch*: main"
    );
  });

  it("converts **bold** across multiple lines", () => {
    const card = Card({
      children: [
        CardText(
          "**Domain**: example.com\n**Project**: my-app\n**Status**: deployed"
        ),
      ],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0].text.text).toBe(
      "*Domain*: example.com\n*Project*: my-app\n*Status*: deployed"
    );
  });

  it("preserves existing single *asterisk* formatting", () => {
    const card = Card({
      children: [CardText("Already *bold* in Slack format")],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0].text.text).toBe("Already *bold* in Slack format");
  });

  it("handles text with no markdown formatting", () => {
    const card = Card({
      children: [CardText("Plain text with no formatting")],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0].text.text).toBe("Plain text with no formatting");
  });

  it("converts **bold** in muted style CardText", () => {
    const card = Card({
      children: [CardText("Info about **thing**", { style: "muted" })],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "Info about *thing*" }],
    });
  });

  it("converts **bold** in field values", () => {
    const card = Card({
      children: [Fields([Field({ label: "Status", value: "**Active**" })])],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0].fields[0].text).toContain("*Active*");
    expect(blocks[0].fields[0].text).not.toContain("**Active**");
  });

  it("does not convert empty double asterisks", () => {
    const card = Card({
      children: [CardText("text **** more")],
    });
    const blocks = cardToBlockKit(card);

    // **** has nothing between them, regex requires .+ so no conversion
    expect(blocks[0].text.text).toBe("text **** more");
  });

  it("handles **bold** at start and end of content", () => {
    const card = Card({
      children: [CardText("**Start** and **end**")],
    });
    const blocks = cardToBlockKit(card);

    expect(blocks[0].text.text).toBe("*Start* and *end*");
  });
});

describe("cardToBlockKit with CardLink", () => {
  it("converts CardLink to a mrkdwn section block with Slack link syntax", () => {
    const card = Card({
      children: [CardLink({ url: "https://example.com", label: "Click here" })],
    });

    const blocks = cardToBlockKit(card);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "<https://example.com|Click here>",
      },
    });
  });

  it("converts CardLink alongside other children", () => {
    const card = Card({
      title: "Test",
      children: [
        CardText("Hello"),
        CardLink({ url: "https://example.com", label: "Link" }),
      ],
    });

    const blocks = cardToBlockKit(card);

    // header + text section + link section
    expect(blocks).toHaveLength(3);
    expect(blocks[2]).toEqual({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "<https://example.com|Link>",
      },
    });
  });

  it("converts a card with table element to a Block Kit data table", () => {
    const card = Card({
      children: [
        Table({
          headers: ["Name", "Age"],
          rows: [
            ["Alice", "30"],
            ["Bob", "25"],
          ],
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("data_table");
    expect(blocks[0].caption).toBe("Table");
    expect(blocks[0].page_size).toBeUndefined();
    // First row is headers, subsequent rows are data
    expect(blocks[0].rows).toEqual([
      [
        { type: "raw_text", text: "Name" },
        { type: "raw_text", text: "Age" },
      ],
      [
        { type: "raw_text", text: "Alice" },
        { type: "raw_text", text: "30" },
      ],
      [
        { type: "raw_text", text: "Bob" },
        { type: "raw_text", text: "25" },
      ],
    ]);
  });

  it("falls back to ASCII for second table in same card", () => {
    const card = Card({
      children: [
        Table({
          headers: ["A"],
          rows: [["1"]],
        }),
        Table({
          headers: ["B"],
          rows: [["2"]],
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe("data_table");
    // Second table falls back to ASCII in a section block
    expect(blocks[1].type).toBe("section");
    expect(blocks[1].text.text).toContain("```");
  });

  it("replaces empty table cells with a space to satisfy Slack API", () => {
    const card = Card({
      children: [
        Table({
          headers: ["Kind", ""],
          rows: [
            ["FORM", "Form Submission"],
            ["and more...", ""],
          ],
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    const tableBlock = blocks[0];
    expect(tableBlock.type).toBe("data_table");
    // Every cell must have non-empty text (Slack rejects empty strings)
    for (const row of tableBlock.rows) {
      for (const cell of row) {
        expect(cell.text.length).toBeGreaterThan(0);
      }
    }
    // Empty cells become a space
    expect(tableBlock.rows[0][1].text).toBe(" "); // empty header
    expect(tableBlock.rows[2][1].text).toBe(" "); // empty data cell
  });
});

describe("cardToBlockKit with data tables", () => {
  it("passes caption and clamped page_size through", () => {
    const card = Card({
      children: [
        Table({
          headers: ["Name"],
          rows: [["Ada"]],
          caption: "People",
          pageSize: 250,
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0].type).toBe("data_table");
    expect(blocks[0].caption).toBe("People");
    expect(blocks[0].page_size).toBe(100);
  });

  it("renders header-only tables as a plain table block", () => {
    const card = Card({
      children: [Table({ headers: ["Name", "Age"], rows: [] })],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0].type).toBe("table");
    expect(blocks[0].rows).toEqual([
      [
        { type: "raw_text", text: "Name" },
        { type: "raw_text", text: "Age" },
      ],
    ]);
  });

  it("falls back to ASCII when combined cells exceed 10,000 characters", () => {
    const bigCell = "x".repeat(5001);
    const card = Card({
      children: [Table({ headers: ["A"], rows: [[bigCell], [bigCell]] })],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0].type).toBe("section");
    expect(blocks[0].text.text).toContain("```");
  });

  it("truncates ASCII fallback to Slack's 3,000-char section limit", () => {
    const bigCell = "x".repeat(5001);
    const card = Card({
      children: [Table({ headers: ["A"], rows: [[bigCell], [bigCell]] })],
    });

    const text = (cardToBlockKit(card)[0] as { text: { text: string } }).text
      .text;
    expect(text.length).toBeLessThanOrEqual(3000);
    // Closing code fence survives truncation
    expect(text.endsWith("\n```")).toBe(true);
  });
});

describe("cardToBlockKit with charts", () => {
  it("converts a pie chart to a data_visualization block", () => {
    const card = Card({
      children: [
        Chart({
          title: "Candy Bars",
          chart: {
            type: "pie",
            segments: [
              { label: "Kit Kat", value: 45 },
              { label: "Twix", value: 28 },
            ],
          },
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({
      type: "data_visualization",
      title: "Candy Bars",
      chart: {
        type: "pie",
        segments: [
          { label: "Kit Kat", value: 45 },
          { label: "Twix", value: 28 },
        ],
      },
    });
  });

  it("converts a bar chart with axis config and normalizes point order", () => {
    const card = Card({
      children: [
        Chart({
          title: "DAU",
          chart: {
            type: "bar",
            categories: ["Mon", "Tue"],
            xLabel: "Day",
            yLabel: "Users",
            series: [
              {
                name: "Mobile",
                data: [
                  { label: "Tue", value: 60 },
                  { label: "Mon", value: 50 },
                ],
              },
            ],
          },
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0]).toEqual({
      type: "data_visualization",
      title: "DAU",
      chart: {
        type: "bar",
        series: [
          {
            name: "Mobile",
            data: [
              { label: "Mon", value: 50 },
              { label: "Tue", value: 60 },
            ],
          },
        ],
        axis_config: {
          categories: ["Mon", "Tue"],
          x_label: "Day",
          y_label: "Users",
        },
      },
    });
  });

  it("omits axis labels that are not provided", () => {
    const card = Card({
      children: [
        Chart({
          title: "Sales",
          chart: {
            type: "line",
            categories: ["W1"],
            series: [{ name: "A", data: [{ label: "W1", value: 1 }] }],
          },
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0].chart).toEqual({
      type: "line",
      series: [{ name: "A", data: [{ label: "W1", value: 1 }] }],
      axis_config: { categories: ["W1"] },
    });
  });

  it("falls back to text when a pie segment value is not positive", () => {
    const card = Card({
      children: [
        Chart({
          title: "Bad Pie",
          chart: {
            type: "pie",
            segments: [{ label: "Zero", value: 0 }],
          },
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0].type).toBe("section");
    expect(blocks[0].text.text).toContain("Bad Pie");
    expect(blocks[0].text.text).toContain("```");
  });

  it("falls back to text when a series misses a category", () => {
    const card = Card({
      children: [
        Chart({
          title: "Gaps",
          chart: {
            type: "area",
            categories: ["Mon", "Tue"],
            series: [{ name: "A", data: [{ label: "Mon", value: 1 }] }],
          },
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0].type).toBe("section");
    expect(blocks[0].text.text).toContain("```");
  });

  it("falls back to text when the title exceeds 50 characters", () => {
    const card = Card({
      children: [
        Chart({
          title: "t".repeat(51),
          chart: {
            type: "pie",
            segments: [{ label: "A", value: 1 }],
          },
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0].type).toBe("section");
  });

  it("falls back to text when there are more than 12 segments", () => {
    const card = Card({
      children: [
        Chart({
          title: "Too Many",
          chart: {
            type: "pie",
            segments: Array.from({ length: 13 }, (_, i) => ({
              label: `S${i}`,
              value: i + 1,
            })),
          },
        }),
      ],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks[0].type).toBe("section");
  });

  it("falls back to text from the third chart in one message", () => {
    const pie = (title: string) =>
      Chart({
        title,
        chart: { type: "pie", segments: [{ label: "A", value: 1 }] },
      });
    const card = Card({
      children: [pie("One"), pie("Two"), pie("Three")],
    });

    const blocks = cardToBlockKit(card);
    expect(blocks.map((b) => b.type)).toEqual([
      "data_visualization",
      "data_visualization",
      "section",
    ]);
    expect(blocks[2].text.text).toContain("Three");
  });

  it("includes chart data in card fallback text", () => {
    const card = Card({
      title: "Report",
      children: [
        Chart({
          title: "Candy Bars",
          chart: {
            type: "pie",
            segments: [{ label: "Kit Kat", value: 45 }],
          },
        }),
      ],
    });

    const text = cardToFallbackText(card);
    expect(text).toContain("Candy Bars");
    expect(text).toContain("Kit Kat");
  });
});

describe("portable Section layouts", () => {
  it("falls back vertically for unknown literal JSON layout hints", () => {
    const stacked = Card({
      children: [
        Section([Section([CardText("First")]), Section([CardText("Second")])]),
      ],
    });
    const future = JSON.parse(JSON.stringify(stacked));
    future.children[0].layout = "grid";
    expect(cardToBlockKit(future)).toEqual(cardToBlockKit(stacked));
  });

  it("renders column hints in the runtime converter", () => {
    const blocks = cardToBlockKit(
      Card({
        children: [
          Section([Section([CardText("One")]), Section([CardText("Two")])], {
            layout: "columns",
          }),
        ],
      })
    );
    expect(blocks).toMatchObject([
      {
        type: "layout",
        rows: [
          {
            items: [
              { block: { type: "section", text: { text: "One" } } },
              { block: { type: "section", text: { text: "Two" } } },
            ],
          },
        ],
      },
    ]);
  });

  it("falls back when a column renders as no block or several", () => {
    const fields = (count: number) =>
      Section([
        Fields(
          Array.from({ length: count }, (_, i) =>
            Field({ label: `Label ${i}`, value: `Value ${i}` })
          )
        ),
      ]);
    const columns = [fields(0), fields(11)];
    expect(
      cardToBlockKit(
        Card({ children: [Section(columns, { layout: "columns" })] })
      )
    ).toEqual(cardToBlockKit(Card({ children: columns })));
  });

  it("keeps disabled buttons when columns fall back to stacked sections", () => {
    const item = Section([
      Actions([Button({ id: "approve", label: "Approve", disabled: true })]),
    ]);
    const blocks = cardToBlockKit(
      Card({ children: [Section([item], { layout: "columns" })] })
    );
    expect(blocks).toMatchObject([
      { type: "actions", elements: [{ action_id: "approve", disabled: true }] },
    ]);
  });

  it("retains carousel buttons and falls back for radio controls", () => {
    const item = Section([
      CardText("Item", { style: "bold" }),
      Actions([
        Button({
          disabled: true,
          id: "approve",
          label: "Approve",
          value: "item-1",
          visibleTo: ["U123"],
        }),
      ]),
    ]);
    const blocks = cardToBlockKit(
      Card({ children: [Section([item], { layout: "carousel" })] })
    );
    expect(blocks).toMatchObject([
      {
        type: "carousel",
        elements: [
          {
            type: "card",
            actions: [
              {
                action_id: "approve",
                disabled: true,
                value: "item-1",
                visible_to_user_ids: ["U123"],
              },
            ],
          },
        ],
      },
    ]);
    const selection = Section([
      Actions([
        RadioSelect({
          id: "priority",
          label: "Priority",
          options: [{ label: "High", value: "high" }],
        }),
      ]),
    ]);
    expect(
      cardToBlockKit(
        Card({ children: [Section([selection], { layout: "carousel" })] })
      )
    ).toEqual(cardToBlockKit(Card({ children: [selection] })));
  });
});
