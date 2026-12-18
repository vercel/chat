const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

function escapeRegex(value: string): string {
  return value.replace(REGEX_SPECIAL, "\\$&");
}

/** Text fallback only. An adapter's explicit `false` always takes precedence. */
export function textMentionsBot(
  text: string,
  userName: string,
  botUserId?: string
): boolean {
  // Exclude email addresses, URL userinfo and longer handles. Allow suffixes
  // such as GitHub's `mybot[bot]`.
  const mentions = (name: string) =>
    new RegExp(`(?<!\\w)@${escapeRegex(name)}(?![\\w-])`, "i").test(text);
  if (userName && mentions(userName)) {
    return true;
  }
  if (!botUserId) {
    return false;
  }
  // Discord also uses <@USER_ID> and <@!USER_ID>.
  return (
    mentions(botUserId) ||
    new RegExp(`<@!?${escapeRegex(botUserId)}>`, "i").test(text)
  );
}
