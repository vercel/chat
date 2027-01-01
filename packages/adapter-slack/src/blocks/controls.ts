import { LIMITS } from "./limits";

// Keep search on lists longer than Slack's 10-option radio groups. Shorter
// lists follow the workspace default, which changes in January 2027.
export function staticSelectOptions<T>(options: T[]) {
  return options.length > 10
    ? { options, show_search_input: true }
    : { options };
}

export function buttonAccessibilityLabel(label?: string) {
  return label?.trim()
    ? { accessibility_label: truncateLabel(label, LIMITS.buttonText, "…") }
    : {};
}

const MODAL_LABEL_LIMIT = 24;
let graphemes: Intl.Segmenter | undefined;

export function modalLabel(text: string): string {
  return truncateLabel(text, MODAL_LABEL_LIMIT, "…");
}

export function truncateLabel(
  text: string,
  limit: number,
  suffix = ""
): string {
  if (text.length <= limit) {
    return text;
  }

  // If the cut falls inside a grapheme, drop the whole cluster.
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const cut = graphemes.segment(text).containing(limit - suffix.length);
  return cut?.index ? text.slice(0, cut.index) + suffix : "…";
}
