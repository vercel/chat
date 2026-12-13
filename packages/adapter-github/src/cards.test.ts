import {
  markdownCardContract,
  plainTextCardContract,
} from "@chat-adapter/tests";
import { cardToGitHubMarkdown, cardToPlainText } from "./cards";

markdownCardContract({ name: "github", render: cardToGitHubMarkdown });
plainTextCardContract({ name: "github", render: cardToPlainText });
