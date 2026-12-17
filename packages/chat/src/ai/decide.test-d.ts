import type { Experimental_DecisionModel, LanguageModel } from "ai";
import { expectTypeOf, it } from "vitest";
import type { MessageFilter } from "../index";
import { type DecideOptions, type DecisionFilter, decide } from "./index";

it("accepts AI SDK decision models and preserves a promise when called directly", () => {
  expectTypeOf<
    NonNullable<DecideOptions["model"]>
  >().toEqualTypeOf<Experimental_DecisionModel>();
  expectTypeOf<Exclude<LanguageModel, string>>().not.toMatchTypeOf<
    NonNullable<DecideOptions["model"]>
  >();
  expectTypeOf(
    decide("Is the question resolved?")
  ).toEqualTypeOf<DecisionFilter>();
  expectTypeOf(decide.shouldRespond()).toMatchTypeOf<
    MessageFilter<{ topic: string }>
  >();
  expectTypeOf(decide.shouldSubscribe()).returns.toEqualTypeOf<
    Promise<boolean>
  >();
  expectTypeOf(decide.shouldUnsubscribe()).returns.toEqualTypeOf<
    Promise<boolean>
  >();
});
