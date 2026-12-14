import { markdownConverterContract } from "@chat-adapter/tests";
import { expect, it } from "vitest";
import { GitLabFormatConverter } from "./markdown";

const converter = new GitLabFormatConverter();
markdownConverterContract({ name: "gitlab", converter });

it("passes GitLab references in markdown through unchanged", () => {
  const markdown = "Fixes ~bug, see !12 and snake_case";
  expect(converter.renderPostable({ markdown })).toBe(markdown);
});
