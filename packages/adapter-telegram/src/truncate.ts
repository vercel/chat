/**
 * Where a URL starts: `scheme://`, `www.`, `mailto:`, `tel:`, or `sms:`
 * anywhere, and any other `scheme:` or `//` right after `(`, which is where
 * `astToTelegramPlainText` writes a link destination. The scheme length is
 * bounded so that matching stays linear on a long word.
 */
const URL_START_PATTERN =
  /[a-z][a-z\d+.-]{0,31}:\/\/|(?<![a-z\d])(?:www\.|(?:mailto|tel|sms):)|(?<=\()(?:[a-z][a-z\d+.-]{0,31}:|\/\/)(?=\S)/gi;
/** Printable ASCII except the space, `"`, `<`, and `>`. */
const URL_CHARACTER_PATTERN = /[!#-;=?-~]/;
const CLOSING_PUNCTUATION_PATTERN = /^[.,;:!?'")\]}]*$/;
const WHITESPACE_PATTERN = /\s/;
const BRACKET_PAIRS = ["()", "[]", "{}"];
const MAX_URL_LENGTH = 2048;

/**
 * Truncate plain text to at most `maxLength` UTF-16 code units, cutting on a
 * character boundary and ending with `suffix` when it is cut. When the cut
 * would land inside a URL that has other text in front of it, the whole URL is
 * left out, because a shortened URL still looks tappable but opens a
 * different address.
 */
export function truncateText(
  text: string,
  maxLength: number,
  suffix: string
): string {
  if (maxLength <= 0) {
    return "";
  }
  if (text.length <= maxLength) {
    return text;
  }
  const available = maxLength - suffix.length;
  if (available <= 0) {
    return suffix.slice(0, fitCodeUnits(suffix, maxLength));
  }
  const end = fitCodeUnits(text, available);
  return text.slice(0, endBeforeSplitUrl(text, end)) + suffix;
}

/**
 * The longest prefix of `text`, in UTF-16 code units, that fits in
 * `maxLength` without splitting a character.
 */
function fitCodeUnits(text: string, maxLength: number): number {
  let end = 0;
  for (const character of text) {
    if (end + character.length > maxLength) {
      break;
    }
    end += character.length;
  }
  return end;
}

/**
 * Move a cut at `end` back to before the URL it splits. The cut stays where it
 * is when it doesn't split a URL, or when nothing would be left in front.
 */
function endBeforeSplitUrl(text: string, end: number): number {
  let wordStart = end;
  while (wordStart > 0 && !isWhitespace(text[wordStart - 1])) {
    wordStart--;
  }
  URL_START_PATTERN.lastIndex = wordStart;
  for (;;) {
    const start = URL_START_PATTERN.exec(text)?.index;
    if (start === undefined || start > end) {
      return end;
    }
    if (start === end) {
      // The URL is cut off whole, so its opening parenthesis goes with it.
      return text[start - 1] === "(" ? endBeforeUrl(text, start, end) : end;
    }
    const stop = urlEnd(text, start);
    if (end < stop) {
      return isWholeUrl(text.slice(start, end), text.slice(end, stop))
        ? end
        : endBeforeUrl(text, start, end);
    }
    URL_START_PATTERN.lastIndex = stop;
  }
}

/**
 * Where the URL that starts at `start` ends. A destination written as `(url)`
 * ends at its closing parenthesis, whatever characters it holds. Any other URL
 * ends with its run of URL characters, so that unspaced text after it, such as
 * Japanese or Chinese, is not taken for part of the URL.
 */
function urlEnd(text: string, start: number): number {
  if (text[start - 1] === "(") {
    const limit = Math.min(text.length, start + MAX_URL_LENGTH);
    let depth = 0;
    for (let index = start; index < limit; index++) {
      const character = text[index];
      if (isWhitespace(character)) {
        break;
      }
      if (character === "(") {
        depth++;
      } else if (character === ")") {
        if (depth === 0) {
          return index;
        }
        depth--;
      }
    }
  }
  let stop = start;
  while (isUrlCharacter(text[stop])) {
    stop++;
  }
  return stop;
}

/**
 * Whether `url` is complete when only `rest` follows it: `rest` is closing
 * punctuation, and none of it closes a bracket that `url` opened.
 */
function isWholeUrl(url: string, rest: string): boolean {
  return (
    CLOSING_PUNCTUATION_PATTERN.test(rest) &&
    BRACKET_PAIRS.every(
      ([open, close]) => url.split(open).length <= url.split(close).length
    )
  );
}

function endBeforeUrl(text: string, start: number, end: number): number {
  const dropFrom = text[start - 1] === "(" ? start - 1 : start;
  const kept = text.slice(0, dropFrom).trimEnd().length;
  return kept > 0 ? kept : end;
}

function isUrlCharacter(character: string | undefined): boolean {
  return character !== undefined && URL_CHARACTER_PATTERN.test(character);
}

function isWhitespace(character: string | undefined): boolean {
  return character !== undefined && WHITESPACE_PATTERN.test(character);
}
