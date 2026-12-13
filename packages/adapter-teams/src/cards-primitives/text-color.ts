import type { TeamsTextElement } from "./types";

type AdaptiveTextColor = Capitalize<NonNullable<TeamsTextElement["color"]>>;

/**
 * TextBlock `color` for each semantic text color, capitalized the way
 * `@microsoft/teams.cards` types it. Shared by the card and modal converters
 * on both subpaths, so a color renders the same everywhere.
 */
const ADAPTIVE_TEXT_COLOR: Record<
  NonNullable<TeamsTextElement["color"]>,
  AdaptiveTextColor
> = {
  accent: "Accent",
  attention: "Attention",
  default: "Default",
  good: "Good",
  warning: "Warning",
};

/**
 * Map a semantic text color to the Adaptive Card `TextBlock` color, or
 * `undefined` when it's unset or unknown. The own-key check keeps an untyped
 * value such as `"__proto__"` or `"toString"` from reaching the card JSON.
 */
export function adaptiveTextColor(
  color: TeamsTextElement["color"]
): AdaptiveTextColor | undefined {
  return typeof color === "string" && Object.hasOwn(ADAPTIVE_TEXT_COLOR, color)
    ? ADAPTIVE_TEXT_COLOR[color]
    : undefined;
}

/** The TextBlock fields a text element's `style` and `color` set. */
export function textBlockStyle(
  element: Pick<TeamsTextElement, "color" | "style">
): Record<string, unknown> {
  const color = adaptiveTextColor(element.color);
  return {
    ...(element.style === "bold" ? { weight: "Bolder" } : {}),
    ...(element.style === "muted" ? { isSubtle: true } : {}),
    ...(color ? { color } : {}),
  };
}
