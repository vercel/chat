import { expectTypeOf, it } from "vitest";
import type { SlackButtonElement, SlackLinkButtonElement } from "./index";

it("accepts an optional screen reader label on both button types", () => {
  expectTypeOf<SlackButtonElement["accessibilityLabel"]>().toEqualTypeOf<
    string | undefined
  >();
  expectTypeOf<SlackLinkButtonElement["accessibilityLabel"]>().toEqualTypeOf<
    string | undefined
  >();
});
