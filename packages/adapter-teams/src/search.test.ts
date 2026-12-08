import { describe, expect, it } from "vitest";
import {
  MAX_SEARCH_RESULTS,
  optionsLoadResultToSearchResults,
  searchInvokeResponse,
  searchResultLimit,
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

  it("lists an option repeated across groups once, at its first position", () => {
    expect(
      optionsLoadResultToSearchResults([
        {
          label: "Recent",
          options: [{ label: "Ada (recent)", value: "u-ada" }],
        },
        {
          label: "All",
          options: [
            { label: "Ada", value: "u-ada" },
            { label: "Grace", value: "u-grace" },
          ],
        },
      ])
    ).toStrictEqual([
      { title: "Ada (recent)", value: "u-ada" },
      { title: "Grace", value: "u-grace" },
    ]);
  });

  it("lists a value repeated in a flat list once", () => {
    expect(
      optionsLoadResultToSearchResults([
        { label: "Ada", value: "u-ada" },
        { label: "Grace", value: "u-grace" },
        { label: "Ada Lovelace", value: "u-ada" },
      ])
    ).toStrictEqual([
      { title: "Ada", value: "u-ada" },
      { title: "Grace", value: "u-grace" },
    ]);
  });

  it("converts emoji placeholders in flat and grouped titles", () => {
    expect(
      optionsLoadResultToSearchResults([
        { label: "{{emoji:check}} Done", value: "done" },
      ])
    ).toStrictEqual([{ title: "✅ Done", value: "done" }]);
    expect(
      optionsLoadResultToSearchResults([
        {
          label: "Status",
          options: [{ label: "Done {{emoji:check}}", value: "done" }],
        },
      ])
    ).toStrictEqual([{ title: "Done ✅", value: "done" }]);
  });

  it("returns at most `limit` results", () => {
    const options = Array.from({ length: 5 }, (_, index) => ({
      label: `Option ${index}`,
      value: `v-${index}`,
    }));

    expect(optionsLoadResultToSearchResults(options, 2)).toStrictEqual([
      { title: "Option 0", value: "v-0" },
      { title: "Option 1", value: "v-1" },
    ]);
  });

  it("counts the limit after dropping repeated values", () => {
    expect(
      optionsLoadResultToSearchResults(
        [
          { label: "Recent", options: [{ label: "Ada", value: "u-ada" }] },
          {
            label: "All",
            options: [
              { label: "Ada", value: "u-ada" },
              { label: "Grace", value: "u-grace" },
              { label: "Linus", value: "u-linus" },
            ],
          },
        ],
        2
      )
    ).toStrictEqual([
      { title: "Ada", value: "u-ada" },
      { title: "Grace", value: "u-grace" },
    ]);
  });

  it("caps results at MAX_SEARCH_RESULTS when no limit is given", () => {
    const options = Array.from(
      { length: MAX_SEARCH_RESULTS + 25 },
      (_, index) => ({ label: `Option ${index}`, value: `v-${index}` })
    );

    const results = optionsLoadResultToSearchResults(options);

    expect(results).toHaveLength(MAX_SEARCH_RESULTS);
    expect(results[MAX_SEARCH_RESULTS - 1]).toStrictEqual({
      title: `Option ${MAX_SEARCH_RESULTS - 1}`,
      value: `v-${MAX_SEARCH_RESULTS - 1}`,
    });
  });
});

describe("searchResultLimit", () => {
  it("uses the page size Teams asked for", () => {
    expect(searchResultLimit(15)).toBe(15);
    expect(searchResultLimit(1)).toBe(1);
  });

  it("never exceeds MAX_SEARCH_RESULTS", () => {
    expect(MAX_SEARCH_RESULTS).toBe(100);
    expect(searchResultLimit(MAX_SEARCH_RESULTS + 1)).toBe(MAX_SEARCH_RESULTS);
    expect(searchResultLimit(5000)).toBe(MAX_SEARCH_RESULTS);
  });

  it("falls back to MAX_SEARCH_RESULTS without a usable page size", () => {
    for (const top of [
      undefined,
      0,
      -5,
      2.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(searchResultLimit(top)).toBe(MAX_SEARCH_RESULTS);
    }
  });
});
