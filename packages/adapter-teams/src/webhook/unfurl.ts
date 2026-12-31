export interface TeamsLinkUnfurlInvoke {
  state?: string;
  url: string;
}

/**
 * Reads the `value` of a `composeExtension/queryLink` invoke.
 * Tolerates missing or malformed fields so callers can return empty results
 * instead of throwing on partial payloads.
 */
export function parseTeamsLinkUnfurlInvoke(
  invokeValue: unknown
): TeamsLinkUnfurlInvoke {
  const url = readProperty(invokeValue, "url");
  const state = readProperty(invokeValue, "state");

  return {
    ...(typeof state === "string" && state.length > 0 ? { state } : {}),
    url: typeof url === "string" ? url : "",
  };
}

function readProperty(source: unknown, key: string): unknown {
  return typeof source === "object" && source !== null
    ? (source as Record<string, unknown>)[key]
    : undefined;
}
