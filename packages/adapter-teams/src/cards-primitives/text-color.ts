import type { TeamsTextElement } from "./types";

/**
 * TextBlock `color` for each semantic text color, capitalized the way
 * `@microsoft/teams.cards` types it. Shared by the card and modal converters
 * on both subpaths, so a color renders the same everywhere.
 */
export const ADAPTIVE_TEXT_COLOR: Record<
  NonNullable<TeamsTextElement["color"]>,
  Capitalize<NonNullable<TeamsTextElement["color"]>>
> = {
  accent: "Accent",
  attention: "Attention",
  default: "Default",
  good: "Good",
  warning: "Warning",
};

/** The TextBlock fields a text element's `style` and `color` set. */
export function textBlockStyle(
  element: Pick<TeamsTextElement, "color" | "style">
): Record<string, unknown> {
  return {
    ...(element.style === "bold" ? { weight: "Bolder" } : {}),
    ...(element.style === "muted" ? { isSubtle: true } : {}),
    ...(element.color ? { color: ADAPTIVE_TEXT_COLOR[element.color] } : {}),
  };
}
