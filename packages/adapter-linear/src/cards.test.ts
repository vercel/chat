import {
  markdownCardContract,
  plainTextCardContract,
} from "@chat-adapter/tests";
import { cardToLinearMarkdown, cardToPlainText } from "./cards";

markdownCardContract({ name: "linear", render: cardToLinearMarkdown });
plainTextCardContract({ name: "linear", render: cardToPlainText });
