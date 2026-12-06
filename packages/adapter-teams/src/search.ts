import type {
  OptionsLoadGroup,
  OptionsLoadResult,
  SelectOptionElement,
} from "chat";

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
 * Converts a Chat SDK `OptionsLoadResult` into Teams search invoke result
 * entries. Teams `Input.ChoiceSet` search responses are flat, so option groups
 * are flattened in order.
 */
export function optionsLoadResultToSearchResults(
  result: OptionsLoadResult | undefined
): TeamsSearchInvokeResult[] {
  if (!Array.isArray(result) || result.length === 0) {
    return [];
  }

  const first = result[0];
  if (
    first &&
    "options" in first &&
    Array.isArray((first as OptionsLoadGroup).options)
  ) {
    return (result as OptionsLoadGroup[]).flatMap((group) =>
      group.options.map((option) => ({
        title: option.label,
        value: option.value,
      }))
    );
  }

  return (result as SelectOptionElement[]).map((option) => ({
    title: option.label,
    value: option.value,
  }));
}
