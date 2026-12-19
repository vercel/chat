import { expect, it } from "vitest";
import { readCases } from "./contract";

const path = "example.fixture.json";
const fixture = {
  $schema: "../../integration-tests/src/fixtures/fixture.schema.json",
  cases: [
    {
      name: "message",
      source: "synthetic",
      description: "Keep messages with an unknown platform extension.",
      input: {
        contentType: "application/json",
        body: { extension: { unknown: true } },
      },
      expected: {
        parser: { kind: "app_mention", text: "hello", isMention: false },
      },
    },
  ],
};
const scenario = {
  name: "unsubscribed",
  response: { status: 200 },
  handlers: [
    {
      name: "onNewMessage",
      threadId: "slack:C1:1",
      message: { isMention: false },
    },
  ],
};

it("leaves unknown platform fields intact", () => {
  expect(readCases(fixture, path)).toEqual(fixture.cases);
});

it.each([
  ["no contract", {}],
  ["empty parser", { parser: {} }],
  [
    "unknown parser field",
    { parser: { ...fixture.cases[0].expected.parser, isMetion: true } },
  ],
  ["empty scenarios", { sdk: [] }],
  ["acknowledgement only", { sdk: [{ ...scenario, handlers: [] }] }],
  [
    "unknown handler",
    {
      sdk: [
        {
          ...scenario,
          handlers: [{ ...scenario.handlers[0], name: "onMessage" }],
        },
      ],
    },
  ],
  [
    "empty message assertion",
    {
      sdk: [
        { ...scenario, handlers: [{ ...scenario.handlers[0], message: {} }] },
      ],
    },
  ],
  ["duplicate scenarios", { sdk: [scenario, scenario] }],
])("rejects %s", (_, expected) => {
  expect(() =>
    readCases({ ...fixture, cases: [{ ...fixture.cases[0], expected }] }, path)
  ).toThrow(path);
});

it("reports duplicate names rather than shadowing a case", () => {
  expect(() =>
    readCases({ ...fixture, cases: [...fixture.cases, ...fixture.cases] }, path)
  ).toThrow("duplicate name: message");
});
