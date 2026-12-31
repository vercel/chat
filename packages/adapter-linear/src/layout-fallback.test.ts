import { layoutFallbackCard } from "@chat-adapter/tests";
import type { CardElement } from "chat";
import { describe, expect, it } from "vitest";
import { LinearFormatConverter } from "./markdown";
import { renderMessageToLinearMarkdown } from "./utils";

const converter = new LinearFormatConverter();
const renderCard = (card: CardElement) =>
  renderMessageToLinearMarkdown(card, converter);

describe("portable section layout fallbacks", () => {
  it.each([
    "columns",
    "carousel",
  ] as const)("keeps %s content in source order", (layout) => {
    const output = renderCard(layoutFallbackCard(layout));
    expect(output).toEqual(renderCard(layoutFallbackCard()));
    expect(output).toContain("First column");
    expect(output).toContain("First details");
    expect(output).toContain("Second column");
    expect(output.indexOf("First column")).toBeLessThan(
      output.indexOf("First details")
    );
    expect(output.indexOf("First details")).toBeLessThan(
      output.indexOf("Second column")
    );
    expect(output).toContain("https://example.com/details");
  });

  it.each([
    "columns",
    "carousel",
  ] as const)("keeps existing %s input fallbacks", (layout) => {
    expect(renderCard(layoutFallbackCard(layout, true))).toEqual(
      renderCard(layoutFallbackCard(undefined, true))
    );
  });
});
