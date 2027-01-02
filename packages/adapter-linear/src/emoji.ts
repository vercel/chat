import { DEFAULT_EMOJI_MAP, defaultEmojiResolver, type EmojiValue } from "chat";

const NON_ASCII_PATTERN = /[^\x20-\x7e]/;
const SHORTCODE_PATTERN = /^:(.+):$/;
const SKIN_TONE_PATTERN = /\p{Emoji_Modifier}/gu;

/** Names where Linear's stored name differs from the SDK's Slack name. */
const LINEAR_NAMES = new Map([
  ["facepalm", "face_palm"],
  ["hooray", "tada"],
  ["laugh", "smile"],
  ["rolling_eyes", "face_with_rolling_eyes"],
]);

/** Common names for emoji that Linear only stores as `+1` and `-1`. */
const THUMB_NAMES = new Map([
  ["thumbs_down", "-1"],
  ["thumbs_up", "+1"],
  ["thumbsdown", "-1"],
  ["thumbsup", "+1"],
]);

/** Unicode emoji that Linear stores under a different name than the SDK's. */
const UNICODE_NAMES = new Map([
  ["✔️", "heavy_check_mark"],
  ["✖️", "heavy_multiplication_x"],
  ["⏳", "hourglass_flowing_sand"],
  ["👆", "point_up_2"],
  ["📅", "date"],
  ["📢", "loudspeaker"],
  ["📧", "e-mail"],
  ["😂", "joy"],
  ["😄", "smile"],
  ["😊", "blush"],
  ["🙄", "face_with_rolling_eyes"],
  ["🤦", "face_palm"],
  ["🥳", "partying_face"],
]);

const UNICODE_BY_NAME = new Map(
  [...UNICODE_NAMES].map(([unicode, name]) => [name, unicode])
);

/** Names Linear stores for SDK emoji. Others may be aliases, like `poop`. */
const STORED_NAMES = new Set([
  ...Object.values(DEFAULT_EMOJI_MAP).map(({ slack }) =>
    Array.isArray(slack) ? slack[0] : slack
  ),
  ...UNICODE_NAMES.values(),
]);

/** Whether we know the exact name Linear stores for an emoji. */
export function hasKnownLinearName(emoji: EmojiValue | string): boolean {
  const name = toLinearEmoji(emoji);
  return STORED_NAMES.has(name) && !LINEAR_NAMES.has(name);
}

/**
 * Get the name Linear stores for a reaction, such as `+1` for 👍.
 * Unknown names and Unicode emoji are returned unchanged. A `:name:` is already
 * a Linear name, which matters when the SDK uses that name for another emoji.
 */
export function toLinearEmoji(emoji: EmojiValue | string): string {
  const input = typeof emoji === "string" ? emoji : emoji.name;
  const linearName = SHORTCODE_PATTERN.exec(input)?.[1];
  const name = linearName ?? input;
  if (NON_ASCII_PATTERN.test(name)) {
    // Linear ignores skin tones.
    const base = name.replace(SKIN_TONE_PATTERN, "");
    const resolved =
      UNICODE_NAMES.get(base) ??
      defaultEmojiResolver.toSlack(defaultEmojiResolver.fromGChat(base));
    return NON_ASCII_PATTERN.test(resolved) ? name : resolved;
  }
  return (
    THUMB_NAMES.get(name) ??
    linearName ??
    LINEAR_NAMES.get(name) ??
    defaultEmojiResolver.toSlack(name)
  );
}

/** Convert a reaction from Linear to the SDK's shared emoji value. */
export function fromLinearEmoji(rawEmoji: string): EmojiValue {
  const emoji = defaultEmojiResolver.fromGChat(
    UNICODE_BY_NAME.get(rawEmoji) ?? rawEmoji
  );
  return NON_ASCII_PATTERN.test(emoji.name) || emoji.name === rawEmoji
    ? defaultEmojiResolver.fromSlack(rawEmoji)
    : emoji;
}
