import { describe, expectTypeOf, it } from "vitest";
import type {
  SlackCodeSession,
  SlackCodeView,
  SlackCodeViewInput,
  SlackCodeViewResult,
  SlackCodeViews,
} from "./index";

describe("Slack Code views", () => {
  it("exposes typed controls and metadata on code sessions", () => {
    expectTypeOf<SlackCodeSession>().toExtend<SlackCodeViews>();
    expectTypeOf<SlackCodeSession["listViews"]>().returns.toEqualTypeOf<
      Promise<SlackCodeView[]>
    >();
    expectTypeOf<SlackCodeSession["setView"]>().returns.toEqualTypeOf<
      Promise<SlackCodeViewResult>
    >();
  });
  it("guarantees only the ID and type of a view", () => {
    expectTypeOf<SlackCodeView["viewId"]>().toEqualTypeOf<string>();
    expectTypeOf<SlackCodeView["type"]>().toEqualTypeOf<string>();
    expectTypeOf<SlackCodeView["contentVersion"]>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<SlackCodeView["dateAdded"]>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<SlackCodeViewResult["viewId"]>().toEqualTypeOf<string>();
    expectTypeOf<SlackCodeViewResult["contentVersion"]>().toEqualTypeOf<
      number | undefined
    >();
  });
  it("requires content for diffs and both identity and URL for PR tabs", () => {
    expectTypeOf<{
      type: "diff";
      diff: string;
    }>().toExtend<SlackCodeViewInput>();
    expectTypeOf<{
      type: "diff";
      key: string;
    }>().not.toExtend<SlackCodeViewInput>();
    expectTypeOf<{
      type: "diff";
      diff: string;
      key: string;
      name: string;
    }>().toExtend<SlackCodeViewInput>();
    // Callers forward optional settings without narrowing them first.
    expectTypeOf<{
      type: "diff";
      diff: string;
      key?: string;
      name?: string;
    }>().toExtend<SlackCodeViewInput>();
    expectTypeOf<{
      type: "pull_request";
      prUrl: string;
    }>().not.toExtend<SlackCodeViewInput>();
    expectTypeOf<{
      type: "pull_request";
      key: string;
    }>().not.toExtend<SlackCodeViewInput>();
  });
});
