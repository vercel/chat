import { parseMarkdown } from "chat";
import { describe, expect, it } from "vitest";
import { markdownMentionsUser } from "./markdown-mentions";

describe("markdownMentionsUser", () => {
  it.each([
    ["@review[bot]", true],
    ["@reviewb", false],
    ["@review[bot]**extra**", false],
    ["**name**@review[bot]", false],
    ["name<br>@review[bot]", true],
    ["name`example`@review[bot]", true],
    ["@review`example`[bot]", false],
    ["- first\n- @review[bot]", true],
  ] as const)("matches a literal GitHub App login in %j", (body, expected) => {
    expect(markdownMentionsUser(parseMarkdown(body), "review[bot]")).toBe(
      expected
    );
  });
});
