// Keep search on lists longer than Slack's 10-option radio groups. Shorter
// lists follow the workspace default, which changes in January 2027.
export function staticSelectOptions<T>(options: T[]) {
  return options.length > 10
    ? { options, show_search_input: true }
    : { options };
}

const MODAL_LABEL_LIMIT = 24;
let graphemes: Intl.Segmenter | undefined;

export function modalLabel(text: string): string {
  if (text.length <= MODAL_LABEL_LIMIT) {
    return text;
  }

  // Reserve one UTF-16 unit for the ellipsis. If the cut falls inside a
  // grapheme (for example, a flag or a joined emoji), drop the whole cluster.
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const cut = graphemes.segment(text).containing(MODAL_LABEL_LIMIT - 1);
  return `${text.slice(0, cut?.index ?? 0)}…`;
}
