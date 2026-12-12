import { layoutFallbackCard } from "@chat-adapter/tests";
import { describe, expect, it } from "vitest";
import { cardToXText } from "./cards";
import { cardToXChat } from "./chat/cards";

describe("portable section layout fallbacks", () => {
  it.each([
    "columns",
    "carousel",
  ] as const)("renders nested %s links once in XChat", (layout) => {
    const output = cardToXChat(layoutFallbackCard(layout));
    expect(output).toEqual(cardToXChat(layoutFallbackCard()));
    expect(output.text).toContain("Details (https://example.com/details)");
    expect(output.text.split("https://example.com/details")).toHaveLength(2);
    expect(output.text.split("https://example.com/docs")).toHaveLength(2);
    expect(output.urlCard).toMatchObject({ url: "https://example.com/docs" });
  });

  it.each([
    "columns",
    "carousel",
  ] as const)("keeps %s content in source order", (layout) => {
    const output = cardToXText(layoutFallbackCard(layout));
    expect(output).toEqual(cardToXText(layoutFallbackCard()));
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
    expect(cardToXText(layoutFallbackCard(layout, true))).toEqual(
      cardToXText(layoutFallbackCard(undefined, true))
    );
  });
});
