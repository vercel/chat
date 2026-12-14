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
      type: "pull_request";
      prUrl: string;
    }>().not.toExtend<SlackCodeViewInput>();
    expectTypeOf<{
      type: "pull_request";
      key: string;
    }>().not.toExtend<SlackCodeViewInput>();
  });
});
