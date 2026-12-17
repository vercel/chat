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
  Section,
} from "chat";
import { describe, expect, it } from "vitest";

export interface CardContractDescriptor {
  name: string;
  render: (card: CardElement) => string;
}

/** Check Markdown cards with bold titles, linked URLs, and noninteractive action labels. */
export function markdownCardContract({
  name,
  render,
}: CardContractDescriptor): void {
  describe(`Markdown cards (${name})`, () => {
    it("should render a simple card with title", () => {
      const card = Card({ title: "Hello World" });
      const result = render(card);
      expect(result).toBe("**Hello World**");
    });

    it("should render card with title and subtitle", () => {
      const card = Card({ title: "Order #1234", subtitle: "Status update" });
      const result = render(card);
      expect(result).toBe("**Order #1234**\nStatus update");
    });

    it("should render card with text content", () => {
      const card = Card({
        title: "Notification",
        children: [CardText("Your order has been shipped!")],
      });
      const result = render(card);
      expect(result).toBe("**Notification**\n\nYour order has been shipped!");
    });

    it("should render card with fields", () => {
      const card = Card({
        title: "Order Details",
        children: [
          Fields([
            Field({ label: "Order ID", value: "12345" }),
            Field({ label: "Status", value: "Shipped" }),
          ]),
        ],
      });
      const result = render(card);
      expect(result).toContain("**Order ID:** 12345");
      expect(result).toContain("**Status:** Shipped");
    });

    it("should render card with link buttons", () => {
      const card = Card({
        title: "Actions",
        children: [
          Actions([
            LinkButton({
              url: "https://example.com/track",
              label: "Track Order",
            }),
            LinkButton({ url: "https://example.com/help", label: "Get Help" }),
          ]),
        ],
      });
      const result = render(card);
      expect(result).toContain("[Track Order](https://example.com/track)");
      expect(result).toContain("[Get Help](https://example.com/help)");
    });

    it("should render card with action buttons as bold text", () => {
      const card = Card({
        title: "Approve?",
        children: [
          Actions([
            Button({ id: "approve", label: "Approve", style: "primary" }),
            Button({ id: "reject", label: "Reject", style: "danger" }),
          ]),
        ],
      });
      const result = render(card);
      expect(result).toContain("**[Approve]**");
      expect(result).toContain("**[Reject]**");
    });

    it("should render card with image", () => {
      const card = Card({
        title: "Image Card",
        children: [
          Image({ url: "https://example.com/image.png", alt: "Example image" }),
        ],
      });
      const result = render(card);
      expect(result).toContain(
        "![Example image](https://example.com/image.png)"
      );
    });

    it("should render card with divider", () => {
      const card = Card({
        children: [CardText("Before"), Divider(), CardText("After")],
      });
      const result = render(card);
      expect(result).toContain("---");
    });

    it("should render card with section", () => {
      const card = Card({ children: [Section([CardText("Section content")])] });
      const result = render(card);
      expect(result).toContain("Section content");
    });

    it("should handle text with different styles", () => {
      const card = Card({
        children: [
          CardText("Normal text"),
          CardText("Bold text", { style: "bold" }),
          CardText("Muted text", { style: "muted" }),
        ],
      });
      const result = render(card);
      expect(result).toContain("Normal text");
      expect(result).toContain("**Bold text**");
      expect(result).toContain("_Muted text_");
    });

    it("renders CardLink as markdown link", () => {
      const card = Card({
        children: [
          CardLink({ url: "https://example.com", label: "Click here" }),
        ],
      });

      const markdown = render(card);

      expect(markdown).toBe("[Click here](https://example.com)");
    });
  });
}

/** Check that a plain-text fallback includes the header, body, and field values. */
export function plainTextCardContract({
  name,
  render,
}: CardContractDescriptor): void {
  describe(`plain-text cards (${name})`, () => {
    it("should generate plain text from card", () => {
      const card = Card({
        title: "Hello",
        subtitle: "World",
        children: [
          CardText("Some content"),
          Fields([Field({ label: "Key", value: "Value" })]),
        ],
      });
      const result = render(card);
      expect(result).toContain("Hello");
      expect(result).toContain("World");
      expect(result).toContain("Some content");
      expect(result).toContain("Key: Value");
    });
  });
}
