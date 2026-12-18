import { describe, expectTypeOf, it } from "vitest";
import { GitHubAdapter, type GitHubRawMessage } from "./index";

describe("subclass extensibility", () => {
  it("exposes protected members and methods to subclasses", () => {
    class TestSubclass extends GitHubAdapter {
      checkAccess() {
        // Compile-time check: if any of these revert to `private`, this fails to type-check.
        return [
          this.logger,
          this.formatConverter,
          this.verifySignature,
        ] as const;
      }
    }
    expectTypeOf(TestSubclass.prototype.checkAccess).toBeFunction();
  });
});

it("keeps comment access compatible when issue roots are enabled", () => {
  expectTypeOf<GitHubRawMessage["comment"]["body"]>().toEqualTypeOf<string>();
  expectTypeOf<GitHubRawMessage["type"]>().toEqualTypeOf<
    "issue_comment" | "review_comment"
  >();
});
