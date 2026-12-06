import { describe, expect, it } from "vitest";
import {
  optionsLoadResultToSearchResults,
  searchInvokeResponse,
} from "./search";

describe("searchInvokeResponse", () => {
  it("wraps search results in Microsoft's SearchInvokeResponse envelope", () => {
    expect(
      searchInvokeResponse([{ title: "Enterprise", value: "seg-enterprise" }])
    ).toStrictEqual({
      statusCode: 200,
      type: "application/vnd.microsoft.search.searchResponse",
      value: {
        results: [{ title: "Enterprise", value: "seg-enterprise" }],
      },
    });
  });

  it("defaults to an empty 200 results array", () => {
    expect(searchInvokeResponse()).toStrictEqual({
      statusCode: 200,
      type: "application/vnd.microsoft.search.searchResponse",
      value: { results: [] },
    });
  });
});

describe("optionsLoadResultToSearchResults", () => {
  it("returns an empty array for undefined or empty results", () => {
    expect(optionsLoadResultToSearchResults(undefined)).toStrictEqual([]);
    expect(optionsLoadResultToSearchResults([])).toStrictEqual([]);
  });

  it("maps flat SelectOptionElement entries to title and value", () => {
    expect(
      optionsLoadResultToSearchResults([
        { label: "Enterprise", value: "seg-enterprise" },
        { label: "Mid-Market", value: "seg-mid", description: "100-999 seats" },
      ])
    ).toStrictEqual([
      { title: "Enterprise", value: "seg-enterprise" },
      { title: "Mid-Market", value: "seg-mid" },
    ]);
  });

  it("flattens grouped OptionsLoadGroup entries in order", () => {
    expect(
      optionsLoadResultToSearchResults([
        {
          label: "Recent",
          options: [{ label: "Ada", value: "u-ada" }],
        },
        {
          label: "All",
          options: [
            { label: "Grace", value: "u-grace" },
            { label: "Linus", value: "u-linus" },
          ],
        },
      ])
    ).toStrictEqual([
      { title: "Ada", value: "u-ada" },
      { title: "Grace", value: "u-grace" },
      { title: "Linus", value: "u-linus" },
    ]);
  });
});
