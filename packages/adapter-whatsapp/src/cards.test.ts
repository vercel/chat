import { plainTextCardContract } from "@chat-adapter/tests";
import type { CardElement } from "chat";
import { describe, expect, it } from "vitest";
import {
  cardToPlainText,
  cardToWhatsApp,
  cardToWhatsAppText,
  decodeWhatsAppCallbackData,
  encodeWhatsAppCallbackData,
} from "./cards";

describe("cardToWhatsAppText", () => {
  it("should render a simple card with title", () => {
    const card: CardElement = {
      type: "card",
      title: "Hello World",
      children: [],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toBe("*Hello World*");
  });

  it("should render card with title and subtitle", () => {
    const card: CardElement = {
      type: "card",
      title: "Order #1234",
      subtitle: "Status update",
      children: [],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toBe("*Order #1234*\nStatus update");
  });

  it("should render card with text content", () => {
    const card: CardElement = {
      type: "card",
      title: "Notification",
      children: [
        {
          type: "text",
          content: "Your order has been shipped!",
        },
      ],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toBe("*Notification*\n\nYour order has been shipped!");
  });

  it("should render card with fields using WhatsApp bold", () => {
    const card: CardElement = {
      type: "card",
      title: "Order Details",
      children: [
        {
          type: "fields",
          children: [
            { type: "field", label: "Order ID", value: "12345" },
            { type: "field", label: "Status", value: "Shipped" },
          ],
        },
      ],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toContain("*Order ID:* 12345");
    expect(result).toContain("*Status:* Shipped");
  });

  it("should render card with link buttons as text with URLs", () => {
    const card: CardElement = {
      type: "card",
      title: "Actions",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com/track",
              label: "Track Order",
            },
            {
              type: "link-button",
              url: "https://example.com/help",
              label: "Get Help",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toContain("Track Order: https://example.com/track");
    expect(result).toContain("Get Help: https://example.com/help");
  });

  it("should render card with action buttons as bracketed text", () => {
    const card: CardElement = {
      type: "card",
      title: "Approve?",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "button",
              id: "approve",
              label: "Approve",
              style: "primary",
            },
            {
              type: "button",
              id: "reject",
              label: "Reject",
              style: "danger",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toContain("[Approve]");
    expect(result).toContain("[Reject]");
  });

  it("should render card with image URL", () => {
    const card: CardElement = {
      type: "card",
      title: "Image Card",
      children: [
        {
          type: "image",
          url: "https://example.com/image.png",
          alt: "Example image",
        },
      ],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toContain("Example image: https://example.com/image.png");
  });

  it("should render card with divider", () => {
    const card: CardElement = {
      type: "card",
      children: [
        { type: "text", content: "Before" },
        { type: "divider" },
        { type: "text", content: "After" },
      ],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toContain("---");
  });

  it("should render card with section", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "section",
          children: [{ type: "text", content: "Section content" }],
        },
      ],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toContain("Section content");
  });

  it("should handle text with different styles", () => {
    const card: CardElement = {
      type: "card",
      children: [
        { type: "text", content: "Normal text" },
        { type: "text", content: "Bold text", style: "bold" },
        { type: "text", content: "Muted text", style: "muted" },
      ],
    };
    const result = cardToWhatsAppText(card);
    expect(result).toContain("Normal text");
    expect(result).toContain("*Bold text*");
    expect(result).toContain("_Muted text_");
  });

  it("should render tables, charts, and inline links", () => {
    const result = cardToWhatsAppText({
      type: "card",
      title: "Report",
      children: [
        { type: "table", headers: ["Name", "Age"], rows: [["Ada", "36"]] },
        {
          type: "chart",
          title: "Split",
          chart: { type: "pie", segments: [{ label: "A", value: 1 }] },
        },
        {
          type: "section",
          children: [
            { type: "link", label: "Docs", url: "https://example.com/docs" },
          ],
        },
      ],
    });
    expect(result).toBe(
      [
        "*Report*",
        "",
        "```",
        "Name | Age",
        "-----|----",
        "Ada  | 36",
        "```",
        "",
        "```",
        "Split",
        "Label | Value",
        "------|------",
        "A     | 1",
        "```",
        "",
        "Docs: https://example.com/docs",
      ].join("\n")
    );
  });

  it("should leave out a table with no columns", () => {
    const result = cardToWhatsAppText({
      type: "card",
      children: [
        { type: "table", headers: [], rows: [] },
        { type: "text", content: "No results" },
      ],
    });
    expect(result).toBe("No results");
  });
});

describe("cardToWhatsApp", () => {
  it("should produce interactive message for card with 1-3 buttons", () => {
    const card: CardElement = {
      type: "card",
      title: "Choose an action",
      children: [
        { type: "text", content: "What would you like to do?" },
        {
          type: "actions",
          children: [
            { type: "button", id: "btn_yes", label: "Yes" },
            { type: "button", id: "btn_no", label: "No" },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("interactive");
    if (result.type === "interactive") {
      expect(result.interactive.type).toBe("button");
      expect(result.interactive.header?.text).toBe("Choose an action");
      expect("buttons" in result.interactive.action).toBe(true);
      if ("buttons" in result.interactive.action) {
        expect(result.interactive.action.buttons).toHaveLength(2);
        expect(result.interactive.action.buttons[0].reply.id).toBe(
          encodeWhatsAppCallbackData("btn_yes", undefined)
        );
        expect(result.interactive.action.buttons[1].reply.id).toBe(
          encodeWhatsAppCallbackData("btn_no", undefined)
        );
      }
    }
  });

  it("should truncate to first 3 buttons when more than 3 are provided", () => {
    const card: CardElement = {
      type: "card",
      title: "Too many buttons",
      children: [
        {
          type: "actions",
          children: [
            { type: "button", id: "btn_1", label: "One" },
            { type: "button", id: "btn_2", label: "Two" },
            { type: "button", id: "btn_3", label: "Three" },
            { type: "button", id: "btn_4", label: "Four" },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("interactive");
    const interactive = result as {
      interactive: { action: { buttons: unknown[] } };
    };
    expect(interactive.interactive.action.buttons).toHaveLength(3);
  });

  it("should produce CTA URL interactive for a single link button", () => {
    const card: CardElement = {
      type: "card",
      title: "Links only",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com",
              label: "Visit",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("interactive");
    if (result.type === "interactive") {
      expect(result.interactive.type).toBe("cta_url");
      expect(result.interactive.header).toEqual({
        type: "text",
        text: "Links only",
      });
      expect(result.interactive.body.text).toBe("Open link");
      expect(result.interactive.action).toEqual({
        name: "cta_url",
        parameters: {
          display_text: "Visit",
          url: "https://example.com",
        },
      });
    }
  });

  it("should include body text from card content for CTA URL messages", () => {
    const card: CardElement = {
      type: "card",
      title: "Workshop dates",
      subtitle: "Dates subject to change",
      children: [
        {
          type: "text",
          content: "Tap the button below to see available dates.",
        },
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com/dates",
              label: "See Dates",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("interactive");
    if (result.type === "interactive") {
      expect(result.interactive.type).toBe("cta_url");
      expect(result.interactive.body.text).toContain("Dates subject to change");
      expect(result.interactive.body.text).toContain(
        "Tap the button below to see available dates."
      );
      if (result.interactive.type === "cta_url") {
        expect(result.interactive.action.parameters.display_text).toBe(
          "See Dates"
        );
        expect(result.interactive.action.parameters.url).toBe(
          "https://example.com/dates"
        );
      }
    }
  });

  it.each([
    [20, "x".repeat(20)],
    [21, `${"x".repeat(19)}…`],
  ])("should fit a %i-char CTA URL button label into 20 chars", (length, expected) => {
    const result = cardToWhatsApp({
      type: "card",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com",
              label: "x".repeat(length),
            },
          ],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "interactive",
      interactive: {
        type: "cta_url",
        action: { parameters: { display_text: expected } },
      },
    });
  });

  it("should fall back to text for multiple link buttons", () => {
    const card: CardElement = {
      type: "card",
      title: "Links only",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com",
              label: "Visit",
            },
            {
              type: "link-button",
              url: "https://example.com/help",
              label: "Help",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("text");
  });

  it("should not promote to cta_url when allowCtaUrl is false", () => {
    const card: CardElement = {
      type: "card",
      title: "Links only",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com",
              label: "Visit",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card, { allowCtaUrl: false });
    expect(result.type).toBe("text");
    if (result.type === "text") {
      expect(result.text).toContain("Visit: https://example.com");
    }
  });

  it("should fall back to text when the link URL is not http(s)", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "mailto:hi@example.com",
              label: "Email us",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("text");
    if (result.type === "text") {
      expect(result.text).toContain("Email us: mailto:hi@example.com");
    }
  });

  it("should fall back to text when the link label is blank", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com",
              label: "   ",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("text");
  });

  it("should fall back to text when the card has a header image URL", () => {
    const card: CardElement = {
      type: "card",
      title: "Receipt",
      imageUrl: "https://cdn.example.com/receipt.png",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com/track",
              label: "Track",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("text");
    if (result.type === "text") {
      expect(result.text).toContain("https://cdn.example.com/receipt.png");
    }
  });

  it("should fall back to text when the card contains an image element", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "image",
          url: "https://cdn.example.com/photo.png",
          alt: "Photo",
        },
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com",
              label: "Visit",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("text");
    if (result.type === "text") {
      expect(result.text).toContain("https://cdn.example.com/photo.png");
    }
  });

  it("should fall back to text when the card contains a table", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "table",
          headers: ["Item", "Qty"],
          rows: [["Widget", "2"]],
        },
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com",
              label: "Visit",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result).toEqual({
      type: "text",
      text: "```\nItem   | Qty\n-------|----\nWidget | 2\n```\n\nVisit: https://example.com",
    });
  });

  it("should fall back to text when a select accompanies the link button", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "select",
              id: "size",
              label: "Size",
              options: [
                { label: "Small", value: "s" },
                { label: "Large", value: "l" },
              ],
            },
            {
              type: "link-button",
              url: "https://example.com",
              label: "Docs",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("text");
  });

  it("should fall back to text when a second actions row has a reply button", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com/docs",
              label: "Docs",
            },
          ],
        },
        {
          type: "actions",
          children: [{ type: "button", id: "approve", label: "Approve" }],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("text");
    if (result.type === "text") {
      expect(result.text).toContain("Docs: https://example.com/docs");
      expect(result.text).toContain("[Approve]");
    }
  });

  it("should promote a link button nested inside a section", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "section",
          children: [
            { type: "text", content: "More info" },
            {
              type: "actions",
              children: [
                {
                  type: "link-button",
                  url: "https://example.com/info",
                  label: "Read",
                },
              ],
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("interactive");
    if (result.type === "interactive") {
      expect(result.interactive.type).toBe("cta_url");
    }
  });

  it("should keep reply-button path when mixed with a link button", () => {
    const card: CardElement = {
      type: "card",
      title: "Choose",
      children: [
        { type: "text", content: "Pick one" },
        {
          type: "actions",
          children: [
            { type: "button", id: "approve", label: "Approve" },
            {
              type: "link-button",
              url: "https://example.com/docs",
              label: "Docs",
            },
          ],
        },
      ],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("interactive");
    if (result.type === "interactive") {
      expect(result.interactive.type).toBe("button");
      expect(result.interactive.body.text).toContain(
        "Docs: https://example.com/docs"
      );
      if (result.interactive.type === "button") {
        expect(result.interactive.action.buttons).toHaveLength(1);
        expect(result.interactive.action.buttons[0].reply.id).toBe(
          encodeWhatsAppCallbackData("approve", undefined)
        );
      }
    }
  });

  it("should fall back to text for cards without actions", () => {
    const card: CardElement = {
      type: "card",
      title: "Info only",
      children: [{ type: "text", content: "Just some info" }],
    };
    const result = cardToWhatsApp(card);
    expect(result.type).toBe("text");
  });

  it("should truncate reply button titles longer than 20 chars", () => {
    const result = cardToWhatsApp({
      type: "card",
      children: [
        { type: "text", content: "Choose" },
        {
          type: "actions",
          children: [
            { type: "button", id: "fits", label: "a".repeat(20) },
            { type: "button", id: "long", label: "b".repeat(21) },
          ],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "interactive",
      interactive: {
        type: "button",
        action: {
          buttons: [
            { reply: { title: "a".repeat(20) } },
            { reply: { title: `${"b".repeat(19)}…` } },
          ],
        },
      },
    });
  });

  it.each([
    ["at the limits", 60, "h".repeat(60), 1024, "b".repeat(1024)],
    [
      "one char over the limits",
      61,
      `${"h".repeat(59)}…`,
      1025,
      `${"b".repeat(1023)}…`,
    ],
  ])("should fit the header into 60 chars and the body into 1024 chars %s", (_name, headerLength, header, bodyLength, body) => {
    const result = cardToWhatsApp({
      type: "card",
      title: "h".repeat(headerLength),
      children: [
        { type: "text", content: "b".repeat(bodyLength) },
        {
          type: "actions",
          children: [{ type: "button", id: "ok", label: "OK" }],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "interactive",
      interactive: {
        type: "button",
        header: { type: "text", text: header },
        body: { text: body },
      },
    });
  });

  it("should include tables, charts, and inline links in a reply button body", () => {
    const result = cardToWhatsApp({
      type: "card",
      children: [
        { type: "table", headers: ["Name", "Age"], rows: [["Ada", "36"]] },
        {
          type: "section",
          children: [
            {
              type: "chart",
              title: "Split",
              chart: { type: "pie", segments: [{ label: "A", value: 1 }] },
            },
            { type: "link", label: "Docs", url: "https://example.com/docs" },
          ],
        },
        { type: "text", content: "Approve?" },
        {
          type: "actions",
          children: [{ type: "button", id: "ok", label: "OK" }],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "interactive",
      interactive: {
        type: "button",
        body: {
          text: [
            "```",
            "Name | Age",
            "-----|----",
            "Ada  | 36",
            "```",
            "```",
            "Split",
            "Label | Value",
            "------|------",
            "A     | 1",
            "```",
            "Docs: https://example.com/docs",
            "Approve?",
          ].join("\n"),
        },
      },
    });
  });

  it.each([
    // 200 rows take 1017 characters, so "Choose" fills the body to 1024.
    ["at the limit", "Choose", `${"\n1234".repeat(200)}`, 1024],
    ["one char over the limit", "Choose?", `${"\n1234".repeat(199)}\n…`, 1022],
  ])("should drop table rows before other body text %s", (_name, content, rows, length) => {
    const result = cardToWhatsApp({
      type: "card",
      children: [
        {
          type: "table",
          headers: ["Item"],
          rows: Array.from({ length: 200 }, () => ["1234"]),
        },
        { type: "text", content },
        {
          type: "actions",
          children: [{ type: "button", id: "ok", label: "OK" }],
        },
      ],
    });
    const text = `\`\`\`\nItem\n----${rows}\n\`\`\`\n${content}`;
    expect(text).toHaveLength(length);
    expect(result).toMatchObject({
      type: "interactive",
      interactive: { type: "button", body: { text } },
    });
  });

  it("should keep link button URLs when a table exceeds the body limit", () => {
    const result = cardToWhatsApp({
      type: "card",
      children: [
        {
          type: "table",
          headers: ["Item"],
          rows: Array.from({ length: 500 }, () => ["1234"]),
        },
        {
          type: "table",
          headers: ["Second"],
          rows: [["no room left"]],
        },
        {
          type: "actions",
          children: [
            { type: "button", id: "ok", label: "OK" },
            {
              type: "link-button",
              label: "All items",
              url: "https://example.com/items",
            },
          ],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "interactive",
      interactive: {
        type: "button",
        body: {
          text: `\`\`\`\nItem\n----${"\n1234".repeat(193)}\n…\n\`\`\`\nAll items: https://example.com/items`,
        },
      },
    });
  });

  it("should leave out a table when other text fills the body", () => {
    const result = cardToWhatsApp({
      type: "card",
      children: [
        { type: "table", headers: ["Name"], rows: [["Ada"]] },
        { type: "text", content: "b".repeat(1025) },
        {
          type: "actions",
          children: [{ type: "button", id: "ok", label: "OK" }],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: `${"b".repeat(1023)}…` },
      },
    });
  });

  it("should find reply buttons nested inside a section", () => {
    const result = cardToWhatsApp({
      type: "card",
      children: [
        {
          type: "section",
          children: [
            { type: "text", content: "Choose" },
            {
              type: "actions",
              children: [{ type: "button", id: "nested", label: "Nested" }],
            },
          ],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "interactive",
      interactive: {
        type: "button",
        action: {
          buttons: [
            {
              type: "reply",
              reply: { id: 'chat:{"a":"nested"}', title: "Nested" },
            },
          ],
        },
      },
    });
  });
});

plainTextCardContract({ name: "whatsapp", render: cardToPlainText });

describe("encodeWhatsAppCallbackData", () => {
  it("should encode actionId only", () => {
    const result = encodeWhatsAppCallbackData("my_action");
    expect(result).toBe('chat:{"a":"my_action"}');
  });

  it("should encode actionId and value", () => {
    const result = encodeWhatsAppCallbackData("my_action", "some_value");
    expect(result).toBe('chat:{"a":"my_action","v":"some_value"}');
  });
});

describe("decodeWhatsAppCallbackData", () => {
  it("should decode encoded callback data", () => {
    const encoded = encodeWhatsAppCallbackData("my_action", "some_value");
    const result = decodeWhatsAppCallbackData(encoded);
    expect(result.actionId).toBe("my_action");
    expect(result.value).toBe("some_value");
  });

  it("should decode actionId without value", () => {
    const encoded = encodeWhatsAppCallbackData("my_action");
    const result = decodeWhatsAppCallbackData(encoded);
    expect(result.actionId).toBe("my_action");
    expect(result.value).toBeUndefined();
  });

  it("should handle non-prefixed data as passthrough", () => {
    const result = decodeWhatsAppCallbackData("raw_id");
    expect(result.actionId).toBe("raw_id");
    expect(result.value).toBe("raw_id");
  });

  it("should handle undefined data", () => {
    const result = decodeWhatsAppCallbackData(undefined);
    expect(result.actionId).toBe("whatsapp_callback");
    expect(result.value).toBeUndefined();
  });

  it("should handle malformed JSON after prefix", () => {
    const result = decodeWhatsAppCallbackData("chat:not-json");
    expect(result.actionId).toBe("chat:not-json");
    expect(result.value).toBe("chat:not-json");
  });
});
