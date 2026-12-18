import { markdownCardContract } from "@chat-adapter/tests";
import { LinearFormatConverter } from "./markdown";
import { renderMessageToLinearMarkdown } from "./utils";

const converter = new LinearFormatConverter();
markdownCardContract({
  name: "linear",
  render: (card) => renderMessageToLinearMarkdown(card, converter),
});
