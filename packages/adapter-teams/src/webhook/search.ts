export interface TeamsSearchInvoke {
  dataset?: string;
  queryText: string;
  skip?: number;
  top?: number;
}

/**
 * Reads the `value` of an `application/search` invoke.
 * Tolerates missing or malformed fields so callers can return empty results
 * instead of throwing on partial payloads.
 */
export function parseTeamsSearchInvoke(
  invokeValue: unknown
): TeamsSearchInvoke {
  const dataset = readProperty(invokeValue, "dataset");
  const queryText = readProperty(invokeValue, "queryText");
  const queryOptions = readProperty(invokeValue, "queryOptions");
  const top = readProperty(queryOptions, "top");
  const skip = readProperty(queryOptions, "skip");

  return {
    ...(typeof dataset === "string" ? { dataset } : {}),
    queryText: typeof queryText === "string" ? queryText : "",
    ...(typeof top === "number" && Number.isFinite(top) ? { top } : {}),
    ...(typeof skip === "number" && Number.isFinite(skip) ? { skip } : {}),
  };
}

function readProperty(source: unknown, key: string): unknown {
  return typeof source === "object" && source !== null
    ? (source as Record<string, unknown>)[key]
    : undefined;
}
