import type { CardElement } from "chat";
import { describe, expect, it } from "vitest";
import {
  cardToInstagram,
  cardToInstagramText,
  decodeInstagramCallbackData,
  encodeInstagramCallbackData,
} from "./cards";

describe("Instagram cards", () => {
  it("maps Button actions to quick replies", () => {
    const card: CardElement = {
      type: "card",
      title: "Choose",
      children: [
        { type: "text", content: "Is this helpful?" },
        {
          type: "actions",
          children: [
            { type: "button", id: "answer", label: "Yes", value: "yes" },
            { type: "button", id: "answer", label: "No", value: "no" },
          ],
        },
      ],
    };
    const result = cardToInstagram(card);
    expect(result.type).toBe("quick_replies");
    if (result.type === "quick_replies") {
      expect(result.quickReplies).toEqual([
        {
          content_type: "text",
          title: "Yes",
          payload: 'chat:{"a":"answer","v":"yes"}',
        },
        {
          content_type: "text",
          title: "No",
          payload: 'chat:{"a":"answer","v":"no"}',
        },
      ]);
      expect(result.text).toBe("Choose\nIs this helpful?");
    }
  });

  it("maps link actions to a generic template", () => {
    const card: CardElement = {
      type: "card",
      title: "Your order",
      subtitle: "Ready to ship",
      imageUrl: "https://cdn.example.com/product.jpg",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              label: "Track",
              url: "https://example.com/track",
            },
          ],
        },
      ],
    };
    const result = cardToInstagram(card);
    expect(result.type).toBe("template");
    if (result.type === "template") {
      expect(result.payload).toEqual({
        template_type: "generic",
        elements: [
          {
            title: "Your order",
            subtitle: "Ready to ship",
            image_url: "https://cdn.example.com/product.jpg",
            buttons: [
              {
                type: "web_url",
                title: "Track",
                url: "https://example.com/track",
              },
            ],
          },
        ],
      });
    }
  });

  it("keeps the first three usable template buttons in a mixed action row", () => {
    const result = cardToInstagram({
      type: "card",
      children: [
        { type: "text", content: "Choose" },
        {
          type: "actions",
          children: [
            { type: "button", id: "", label: "Missing ID" },
            { type: "button", id: "pick", label: "First", value: "one" },
            { type: "select", id: "size", label: "Size", options: [] },
            { type: "link-button", label: "Open", url: "https://x.dev" },
            { type: "button", id: "skip", label: "Skip" },
            { type: "button", id: "more", label: "More" },
          ],
        },
      ],
    });
    expect(result).toEqual({
      type: "template",
      payload: {
        template_type: "button",
        text: "Choose",
        buttons: [
          {
            type: "postback",
            title: "First",
            payload: 'chat:{"a":"pick","v":"one"}',
          },
          { type: "web_url", title: "Open", url: "https://x.dev" },
          { type: "postback", title: "Skip", payload: 'chat:{"a":"skip"}' },
        ],
      },
    });
  });

  it("falls back to readable text without actions", () => {
    const card: CardElement = {
      type: "card",
      title: "Order details",
      children: [
        {
          type: "fields",
          children: [
            { type: "field", label: "Status", value: "Shipped" },
            { type: "field", label: "Carrier", value: "Correo Argentino" },
          ],
        },
      ],
    };
    expect(cardToInstagramText(card)).toBe(
      "Order details\nStatus: Shipped\nCarrier: Correo Argentino"
    );
    expect(cardToInstagram(card).type).toBe("text");
  });

  it("keeps link destinations in fallback text", () => {
    const card: CardElement = {
      type: "card",
      title: "Read [the guide](https://x.dev/guide)",
      subtitle: "**New** [notes](https://x.dev/notes)",
      children: [
        { type: "text", content: "See [the docs](https://x.dev)" },
        {
          type: "link",
          label: "**Status** page",
          url: "https://x.dev/status",
        },
      ],
    };
    expect(cardToInstagramText(card)).toBe(
      [
        "Read the guide (https://x.dev/guide)",
        "New notes (https://x.dev/notes)",
        "See the docs (https://x.dev)",
        "Status page (https://x.dev/status)",
      ].join("\n")
    );
  });

  it("writes a link child whose label is its address once", () => {
    const card: CardElement = {
      type: "card",
      children: [
        { type: "link", label: "https://x.dev", url: "https://x.dev" },
        { type: "link", label: "", url: "https://x.dev/empty" },
        { type: "link", label: "Top", url: "#top" },
      ],
    };
    expect(cardToInstagramText(card)).toBe(
      ["https://x.dev", "https://x.dev/empty", "Top"].join("\n")
    );
  });

  it("keeps link destinations for children nested in a section", () => {
    const card: CardElement = {
      type: "card",
      children: [
        {
          type: "section",
          children: [
            { type: "text", content: "See [the docs](https://x.dev)" },
            { type: "text", content: "[](#top)" },
            { type: "link", label: "https://x.dev", url: "https://x.dev" },
            { type: "link", label: "Status page", url: "https://x.dev/status" },
          ],
        },
      ],
    };
    expect(cardToInstagramText(card)).toBe(
      [
        "See the docs (https://x.dev)",
        "https://x.dev",
        "Status page (https://x.dev/status)",
      ].join("\n")
    );
  });

  it("renders markdown in a generic template title and subtitle", () => {
    const result = cardToInstagram({
      type: "card",
      title: "Read [the guide](https://x.dev/guide)",
      subtitle: "**New** [notes](https://x.dev/notes)",
      children: [
        {
          type: "actions",
          children: [
            { type: "link-button", label: "Open", url: "https://x.dev" },
          ],
        },
      ],
    });
    expect(result).toEqual({
      type: "template",
      payload: {
        template_type: "generic",
        elements: [
          {
            title: "Read the guide (https://x.dev/guide)",
            subtitle: "New notes (https://x.dev/notes)",
            buttons: [{ type: "web_url", title: "Open", url: "https://x.dev" }],
          },
        ],
      },
    });
  });

  it.each([
    ["the card text", [{ type: "text", content: "Body" }] as const, "Body"],
    ["a placeholder when there is no text", [] as const, "Message"],
  ])("falls back to %s when the title renders empty", (_name, children, expected) => {
    const result = cardToInstagram({
      type: "card",
      title: "[](#top)",
      children: [
        ...children,
        {
          type: "actions",
          children: [
            { type: "link-button", label: "Open", url: "https://x.dev" },
          ],
        },
      ],
    });
    expect(result).toEqual({
      type: "template",
      payload: {
        template_type: "generic",
        elements: [
          {
            title: expected,
            buttons: [{ type: "web_url", title: "Open", url: "https://x.dev" }],
          },
        ],
      },
    });
  });

  it("leaves out a generic template subtitle that renders empty", () => {
    const result = cardToInstagram({
      type: "card",
      title: "Title",
      subtitle: "[](#top)",
      children: [
        {
          type: "actions",
          children: [
            { type: "link-button", label: "Open", url: "https://x.dev" },
          ],
        },
      ],
    });
    expect(result).toStrictEqual({
      type: "template",
      payload: {
        template_type: "generic",
        elements: [
          {
            title: "Title",
            buttons: [{ type: "web_url", title: "Open", url: "https://x.dev" }],
          },
        ],
      },
    });
  });

  it.each([
    {
      name: "keeps a URL that ends at the 80-char limit",
      title: `${"x".repeat(53)} [docs](https://x.dev/guide)`,
      subtitle: `${"y".repeat(52)} [notes](https://x.dev/notes)`,
      expectedTitle: `${"x".repeat(53)} docs (https://x.dev/guide)`,
      expectedSubtitle: `${"y".repeat(52)} notes (https://x.dev/notes)`,
      expectedLength: 80,
    },
    {
      name: "drops a URL that the 80-char limit would cut",
      title: `${"x".repeat(54)} [docs](https://x.dev/guide)`,
      subtitle: `${"y".repeat(53)} [notes](https://x.dev/notes)`,
      expectedTitle: `${"x".repeat(54)} docs…`,
      expectedSubtitle: `${"y".repeat(53)} notes…`,
      expectedLength: 60,
    },
  ])("$name in a generic template title and subtitle", (row) => {
    const result = cardToInstagram({
      type: "card",
      title: row.title,
      subtitle: row.subtitle,
      children: [
        {
          type: "actions",
          children: [
            { type: "link-button", label: "Open", url: "https://x.dev" },
          ],
        },
      ],
    });
    expect(row.expectedTitle).toHaveLength(row.expectedLength);
    expect(row.expectedSubtitle).toHaveLength(row.expectedLength);
    expect(result).toEqual({
      type: "template",
      payload: {
        template_type: "generic",
        elements: [
          {
            title: row.expectedTitle,
            subtitle: row.expectedSubtitle,
            buttons: [{ type: "web_url", title: "Open", url: "https://x.dev" }],
          },
        ],
      },
    });
  });

  it.each([
    {
      name: "keeps a URL that ends at the 640-char limit",
      markdown: `${"word ".repeat(122)}abc [docs](https://x.dev/guide)`,
      expected: `${"word ".repeat(122)}abc docs (https://x.dev/guide)`,
      expectedLength: 640,
    },
    {
      name: "drops a URL that the 640-char limit would cut",
      markdown: `${"word ".repeat(122)}abcd [docs](https://x.dev/guide)`,
      expected: `${"word ".repeat(122)}abcd docs…`,
      expectedLength: 620,
    },
  ])("$name in button template text", (row) => {
    const result = cardToInstagram({
      type: "card",
      children: [
        { type: "text", content: row.markdown },
        {
          type: "actions",
          children: [
            { type: "link-button", label: "Open", url: "https://x.dev" },
          ],
        },
      ],
    });
    expect(row.expected).toHaveLength(row.expectedLength);
    expect(result).toEqual({
      type: "template",
      payload: {
        template_type: "button",
        text: row.expected,
        buttons: [{ type: "web_url", title: "Open", url: "https://x.dev" }],
      },
    });
  });

  it("finds actions nested inside a section", () => {
    const result = cardToInstagram({
      type: "card",
      title: "Nested",
      children: [
        {
          type: "section",
          children: [
            {
              type: "actions",
              children: [{ type: "button", id: "nested", label: "Nested" }],
            },
          ],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "quick_replies",
      quickReplies: [{ title: "Nested", payload: 'chat:{"a":"nested"}' }],
    });
  });

  it("truncates quick reply titles longer than 20 chars", () => {
    const result = cardToInstagram({
      type: "card",
      children: [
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
      type: "quick_replies",
      quickReplies: [
        { title: "a".repeat(20) },
        { title: `${"b".repeat(19)}…` },
      ],
    });
  });

  it.each([
    [80, "x".repeat(80)],
    [81, `${"x".repeat(79)}…`],
  ])("fits a %i-char generic template title and subtitle into 80 chars", (length, expected) => {
    const result = cardToInstagram({
      type: "card",
      title: "x".repeat(length),
      subtitle: "x".repeat(length),
      children: [
        {
          type: "actions",
          children: [
            { type: "button", id: "fits", label: "a".repeat(20) },
            { type: "button", id: "long", label: "b".repeat(21) },
            {
              type: "link-button",
              label: "c".repeat(21),
              url: "https://example.com",
            },
          ],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "template",
      payload: {
        template_type: "generic",
        elements: [
          {
            title: expected,
            subtitle: expected,
            buttons: [
              { type: "postback", title: "a".repeat(20) },
              { type: "postback", title: `${"b".repeat(19)}…` },
              { type: "web_url", title: `${"c".repeat(19)}…` },
            ],
          },
        ],
      },
    });
  });

  it.each([
    [640, "x".repeat(640)],
    [641, `${"x".repeat(639)}…`],
  ])("fits %i chars of button template text into 640 chars", (length, expected) => {
    const result = cardToInstagram({
      type: "card",
      children: [
        { type: "text", content: "x".repeat(length) },
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              label: "Open",
              url: "https://example.com",
            },
          ],
        },
      ],
    });
    expect(result).toMatchObject({
      type: "template",
      payload: { template_type: "button", text: expected },
    });
  });

  it("decodes missing callback data to the Instagram fallback action", () => {
    expect(decodeInstagramCallbackData(undefined)).toEqual({
      actionId: "instagram_callback",
      value: undefined,
    });
    expect(decodeInstagramCallbackData("")).toEqual({
      actionId: "instagram_callback",
      value: undefined,
    });
  });

  it("round-trips callback payloads and passes through external payloads", () => {
    const encoded = encodeInstagramCallbackData("order", "123");
    expect(decodeInstagramCallbackData(encoded)).toEqual({
      actionId: "order",
      value: "123",
    });
    expect(decodeInstagramCallbackData("GET_STARTED")).toEqual({
      actionId: "GET_STARTED",
      value: "GET_STARTED",
    });
    expect(decodeInstagramCallbackData("chat:{broken")).toEqual({
      actionId: "chat:{broken",
      value: "chat:{broken",
    });
  });
});
