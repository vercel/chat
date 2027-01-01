import { expectTypeOf, it } from "vitest";
import type {
  GitHubAdapter,
  GitHubArtifact,
  GitHubArtifactInput,
} from "./index";

it("requires one report format and reads by number", () => {
  type Publish = GitHubAdapter["publishArtifact"];
  expectTypeOf<Publish>().parameter(1).toEqualTypeOf<GitHubArtifactInput>();
  expectTypeOf<Publish>().returns.resolves.toEqualTypeOf<GitHubArtifact>();
  expectTypeOf<{ name: string }>().not.toExtend<GitHubArtifactInput>();
  expectTypeOf<{
    name: string;
    markdown: string;
    html: string;
  }>().not.toExtend<GitHubArtifactInput>();
  expectTypeOf<GitHubAdapter["getArtifact"]>()
    .parameter(1)
    .toEqualTypeOf<number>();
  expectTypeOf<GitHubAdapter["listArtifacts"]>().returns.resolves.toEqualTypeOf<
    GitHubArtifact[]
  >();
});
