import { getTdjson } from "prebuilt-tdlib";
import { configure, execute } from "tdl";

// tdl's old JSON interface supports loading TDLib in multiple Vitest workers.
configure({ tdjson: getTdjson(), useOldTdjsonInterface: true });

/** Use the Bot API's synchronous parser without creating a client or logging in. */
export function parseTelegramText(
  text: string,
  mode: "MarkdownV2" | "HTML" = "MarkdownV2"
) {
  const result = execute({
    _: "parseTextEntities",
    text,
    parse_mode:
      mode === "HTML"
        ? { _: "textParseModeHTML" }
        : { _: "textParseModeMarkdown", version: 2 },
  });
  if (result._ === "error") {
    throw new Error(`TDLib rejected ${mode}: ${result.message}\n${text}`);
  }
  return result;
}
