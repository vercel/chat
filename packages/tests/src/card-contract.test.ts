import { describe, expect, it } from "vitest";
import type { CardContractDescriptor } from "./card-contract";
import { collectContractTests, getCase } from "./contract-harness";

function collect(render: CardContractDescriptor["render"]) {
  return collectContractTests(
    () => import("./card-contract"),
    ({ markdownCardContract, plainTextCardContract }) => {
      markdownCardContract({ name: "fake", render });
      plainTextCardContract({ name: "fake", render });
    }
  );
}

describe("card contracts", () => {
  it("checks the renderer output in every case", async () => {
    const tests = await collect(() => "");
    expect(tests.size).toBe(12);
    for (const [name, run] of tests) {
      await expect(run(), name).rejects.toMatchObject({
        name: "AssertionError",
      });
    }
  });

  it("rejects a Markdown renderer that drops the title's bold formatting", async () => {
    const tests = await collect((card) => card.title ?? "");
    await expect(
      getCase(tests, "should render a simple card with title")()
    ).rejects.toThrow("**Hello World**");
  });

  it("rejects a plain-text renderer that drops fields", async () => {
    const tests = await collect(() => "Hello\nWorld\nSome content");
    await expect(
      getCase(tests, "should generate plain text from card")()
    ).rejects.toThrow("Key: Value");
  });
});
