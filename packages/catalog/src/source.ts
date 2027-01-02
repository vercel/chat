/** Keep the original field available to consumers of both catalog entry points. */
export const adapterSource = <Url extends string>(sourceUrl: Url) => ({
  sourceUrl,
  /** @deprecated Use `sourceUrl` instead. */
  readme: sourceUrl,
});
