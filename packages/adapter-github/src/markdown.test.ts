import { markdownConverterContract } from "@chat-adapter/tests";
import { GitHubFormatConverter } from "./markdown";

markdownConverterContract({
  name: "github",
  converter: new GitHubFormatConverter(),
});
