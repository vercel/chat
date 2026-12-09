import { createEmojiConverter } from "@chat-adapter/shared";
import type {
  OptionsLoadGroup,
  OptionsLoadResult,
  SelectOptionElement,
} from "chat";

const convertEmoji = createEmojiConverter("teams");

/**
 * How long an `onOptionsLoad` handler may run before the adapter answers the
 * `application/search` invoke with empty results. Microsoft documents no
 * deadline for this invoke, so this is the Slack adapter's options-load budget.
 */
export const SEARCH_INVOKE_TIMEOUT_MS = 2500;

/** Most results returned for one search invoke, whatever page size is asked for. */
export const MAX_SEARCH_RESULTS = 100;

/**
 * Shortest gap between user context writes triggered by the same user's
 * search invokes in one conversation. Teams sends an invoke per keystroke.
 */
export const SEARCH_CONTEXT_REFRESH_INTERVAL_MS = 60_000;

/** User and conversation pairs tracked for that interval before the record is reset. */
export const SEARCH_CONTEXT_MAX_TRACKED = 1000;

export interface TeamsSearchInvokeResult {
  title: string;
  value: string;
}

export interface TeamsSearchInvokeResponse {
  statusCode: number;
  type: "application/vnd.microsoft.search.searchResponse";
  value: {
    results: TeamsSearchInvokeResult[];
  };
}

/**
 * Builds Microsoft Teams' synchronous `application/search` invoke response.
 * Returning a valid 200 response (even when `results` is empty) prevents Teams
 * from showing "Unable to reach app".
 */
export function searchInvokeResponse(
  results: TeamsSearchInvokeResult[] = []
): TeamsSearchInvokeResponse {
  return {
    statusCode: 200,
    type: "application/vnd.microsoft.search.searchResponse",
    value: { results },
  };
}

/**
 * Number of results to return for an invoke's `queryOptions.top`: the page
 * size Teams asked for, up to `MAX_SEARCH_RESULTS`.
 */
export function searchResultLimit(top: number | undefined): number {
  return top !== undefined && Number.isInteger(top) && top > 0
    ? Math.min(top, MAX_SEARCH_RESULTS)
    : MAX_SEARCH_RESULTS;
}

/**
 * Converts a Chat SDK `OptionsLoadResult` into Teams search invoke result
 * entries. Teams `Input.ChoiceSet` search responses are flat, so option groups
 * are flattened in order. A choice set identifies a choice by its `value`, so
 * a value that repeats (for example in a "Recent" and an "All" group) is
 * listed once, at its first position.
 */
export function optionsLoadResultToSearchResults(
  result: OptionsLoadResult | undefined,
  limit: number = MAX_SEARCH_RESULTS
): TeamsSearchInvokeResult[] {
  if (!Array.isArray(result) || result.length === 0) {
    return [];
  }

  const first = result[0];
  const options =
    first &&
    "options" in first &&
    Array.isArray((first as OptionsLoadGroup).options)
      ? (result as OptionsLoadGroup[]).flatMap((group) => group.options)
      : (result as SelectOptionElement[]);

  const results = new Map<string, TeamsSearchInvokeResult>();
  for (const option of options) {
    if (results.size >= limit) {
      break;
    }
    if (!results.has(option.value)) {
      results.set(option.value, {
        title: convertEmoji(option.label),
        value: option.value,
      });
    }
  }
  return [...results.values()];
}
