/** Yield the current page, but don't request it again if the cursor stalls. */
export function hasNextPage(
  cursor: string | undefined,
  nextCursor: string | undefined,
  items: readonly unknown[]
): boolean {
  return items.length > 0 && !!nextCursor && nextCursor !== cursor;
}
