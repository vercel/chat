import { Card, CardText, Field, Fields } from "chat";
import { jsx } from "chat/jsx-runtime";
import { describe, expect, it } from "vitest";
import {
  linkUnfurlResultToAttachments,
  unfurlInvokeResponse,
  urlHostForLog,
} from "./unfurl";

describe("Teams link unfurling helpers", () => {
  it("builds an empty composeExtension result response by default", () => {
    expect(unfurlInvokeResponse()).toStrictEqual({
      composeExtension: {
        attachmentLayout: "list",
        attachments: [],
        type: "result",
      },
    });
  });

  it("returns no attachments for null or undefined results", () => {
    expect(linkUnfurlResultToAttachments(undefined)).toStrictEqual([]);
    expect(linkUnfurlResultToAttachments(null)).toStrictEqual([]);
  });

  it("converts a direct Chat SDK CardElement without preview into an Adaptive Card attachment", () => {
    const card = Card({
      title: "Checkout Button",
      width: "full",
      children: [
        Fields([
          Field({ label: "Visitors", value: "1,240" }),
          Field({ label: "Clicks", value: "4,812" }),
        ]),
        CardText("Results are a snapshot.", { style: "muted" }),
      ],
    });

    const attachments = linkUnfurlResultToAttachments(card);

    expect(attachments).toHaveLength(1);
    expect(attachments?.[0]?.contentType).toBe(
      "application/vnd.microsoft.card.adaptive"
    );
    expect(attachments?.[0]?.content).toMatchObject({
      type: "AdaptiveCard",
      version: "1.5",
      msteams: { width: "full" },
    });
    expect(attachments?.[0]).not.toHaveProperty("preview");
  });

  it("converts a direct Chat JSX Card and a wrapped JSX Card with preview", () => {
    const jsxCard = jsx(Card, { title: "JSX Preview" });

    const direct = linkUnfurlResultToAttachments(jsxCard);
    expect(direct).toHaveLength(1);
    expect(direct?.[0]?.content).toMatchObject({
      type: "AdaptiveCard",
      version: "1.5",
    });

    const wrapped = linkUnfurlResultToAttachments({
      card: jsxCard,
      preview: { title: "JSX Preview" },
    });
    expect(wrapped).toHaveLength(1);
    expect(wrapped?.[0]?.preview).toStrictEqual({
      contentType: "application/vnd.microsoft.card.thumbnail",
      content: { title: "JSX Preview" },
    });
  });

  it("passes through a raw Adaptive Card object with optional thumbnail preview", () => {
    const adaptiveCard = {
      type: "AdaptiveCard",
      version: "1.5",
      body: [{ type: "TextBlock", text: "Raw card" }],
    };

    const attachments = linkUnfurlResultToAttachments({
      adaptiveCard,
      preview: {
        imageUrl: "https://cdn.example.com/icon.png",
        text: "Open in app",
        title: "Raw card",
      },
    });

    expect(attachments).toStrictEqual([
      {
        content: adaptiveCard,
        contentType: "application/vnd.microsoft.card.adaptive",
        preview: {
          contentType: "application/vnd.microsoft.card.thumbnail",
          content: {
            images: [{ url: "https://cdn.example.com/icon.png" }],
            text: "Open in app",
            title: "Raw card",
          },
        },
      },
    ]);
  });

  it("attaches a thumbnail preview card with converted emoji and image", () => {
    const attachments = linkUnfurlResultToAttachments({
      card: Card({ title: "Feature {{emoji:rocket}}" }),
      preview: {
        imageUrl: "https://cdn.example.com/icon.png",
        subtitle: "Analytics",
        text: "Open in app {{emoji:check}}",
        title: "Feature {{emoji:rocket}}",
      },
    });

    expect(attachments).toHaveLength(1);
    expect(attachments?.[0]?.preview).toStrictEqual({
      contentType: "application/vnd.microsoft.card.thumbnail",
      content: {
        images: [{ url: "https://cdn.example.com/icon.png" }],
        subtitle: "Analytics",
        text: "Open in app ✅",
        title: "Feature 🚀",
      },
    });
  });

  it("omits the preview attachment when preview has no populated fields", () => {
    const attachments = linkUnfurlResultToAttachments({
      card: Card({ title: "Feature" }),
      preview: {},
    });

    expect(attachments).toHaveLength(1);
    expect(attachments?.[0]).not.toHaveProperty("preview");
  });

  it.each([
    {},
    { type: "TextBlock", version: "1.5" },
    { type: "AdaptiveCard" },
    { type: "AdaptiveCard", version: " " },
    { type: "AdaptiveCard", version: "1.5", body: {} },
    { type: "AdaptiveCard", version: "1.5", actions: "invalid" },
  ])("skips a malformed raw Adaptive Card: %j", (adaptiveCard) => {
    expect(linkUnfurlResultToAttachments({ adaptiveCard })).toBeNull();
  });

  it("returns null for non-card JSX or invalid result shapes", () => {
    const invalidJsx = jsx(CardText, { children: "Not a card" });
    expect(linkUnfurlResultToAttachments(invalidJsx)).toBeNull();
    expect(linkUnfurlResultToAttachments({ card: invalidJsx })).toBeNull();
    expect(
      linkUnfurlResultToAttachments({
        adaptiveCard: [] as unknown as object,
      })
    ).toBeNull();
    expect(
      linkUnfurlResultToAttachments({
        adaptiveCard: { type: "AdaptiveCard" },
        card: Card({ title: "Both" }),
      } as unknown as Parameters<typeof linkUnfurlResultToAttachments>[0])
    ).toBeNull();
    expect(
      linkUnfurlResultToAttachments(
        {} as unknown as Parameters<typeof linkUnfurlResultToAttachments>[0]
      )
    ).toBeNull();
  });

  it("extracts only the hostname for logs and returns undefined for invalid URLs", () => {
    expect(
      urlHostForLog("https://app.example.com/features/123?token=secret#frag")
    ).toBe("app.example.com");
    expect(urlHostForLog("not a url")).toBeUndefined();
  });
});
