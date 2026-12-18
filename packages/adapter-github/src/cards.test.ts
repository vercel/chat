import { markdownCardContract } from "@chat-adapter/tests";
import { renderGitHubComment } from "./cards";
import { GitHubFormatConverter } from "./markdown";

const converter = new GitHubFormatConverter();
markdownCardContract({
  name: "github",
  render: (card) => renderGitHubComment(card, converter),
});
