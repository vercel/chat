import { describe, expect, it, vi } from "vitest";
import { aiUsage, resolveFooter } from "./footer";

const threadId = "slack:C123:123.456";
const context = {
  threadId,
  model: "model",
  inputTokens: 12_400,
  outputTokens: 1200,
  cost: 0.055,
  durationMs: 3420,
};

describe("aiUsage", () => {
  it("shows only the model and cost by default", () => {
    expect(aiUsage()(context)).toBe("model · $0.055");
  });

  it("adds compact token counts and duration independently", () => {
    expect(aiUsage({ inputTokens: true, outputTokens: true })(context)).toBe(
      "model · 12.4k in · 1.2k out · $0.055"
    );
    expect(
      aiUsage({ model: false, cost: false, duration: true })(context)
    ).toBe("3.4s");
  });

  it("omits missing or invalid values without hiding zeroes", () => {
    const format = aiUsage({
      inputTokens: true,
      outputTokens: true,
      duration: true,
    });
    expect(format({ threadId })).toBeNull();
    expect(
      format({
        threadId,
        model: "  ",
        inputTokens: -1,
        outputTokens: Number.NaN,
        cost: Number.POSITIVE_INFINITY,
      })
    ).toBeNull();
    expect(format({ threadId, inputTokens: 0, cost: 0, durationMs: 0 })).toBe(
      "0 in · $0.00 · 0ms"
    );
  });

  it("distinguishes tiny costs from zero and abbreviates millions", () => {
    expect(
      aiUsage({ outputTokens: true })({
        threadId,
        outputTokens: 1_500_000,
        cost: 0.000002,
      })
    ).toBe("1.5M out · &lt;$0.0001");
  });

  it("escapes Slack control characters in model labels", () => {
    expect(aiUsage()({ threadId, model: " A&B <!channel> " })).toBe(
      "A&amp;B &lt;!channel&gt;"
    );
  });
});

describe("resolveFooter", () => {
  it("keeps explicit mrkdwn links and disables automatic mentions", async () => {
    const text = "<https://example.com|Details>";
    expect(await resolveFooter(text, context)).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text, verbatim: true }],
    });
  });

  it("skips blank, null, malformed, or oversized text", async () => {
    expect(await resolveFooter(" \n", context)).toBeUndefined();
    expect(await resolveFooter(() => null, context)).toBeUndefined();
    expect(await resolveFooter("x".repeat(3000), context)).toBeDefined();
    expect(await resolveFooter("x".repeat(3001), context)).toBeUndefined();
  });

  it("skips formatters that throw or reject", async () => {
    const fail = () => {
      throw new Error("unavailable");
    };
    expect(await resolveFooter(fail, context)).toBeUndefined();
    expect(await resolveFooter(async () => fail(), context)).toBeUndefined();
  });

  it("stops waiting for the formatter after one second", async () => {
    vi.useFakeTimers();
    try {
      const result = resolveFooter(() => new Promise(() => {}), context);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
