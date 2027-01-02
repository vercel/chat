import { describe, expect, it } from "vitest";
import { normalizeStream } from "./from-full-stream";

async function collect(...events: unknown[]) {
  async function* source() {
    yield* events;
  }
  const { stream, getStreamMetadata } = normalizeStream(source(), true);
  let text = "";
  for await (const chunk of stream) {
    text += chunk;
  }
  return { text, ...getStreamMetadata?.() };
}

describe("stream usage", () => {
  it("sums AI SDK steps without counting final usage twice or changing text", async () => {
    const step = {
      type: "finish-step",
      response: { modelId: "first" },
      usage: { inputTokens: 10, outputTokens: 2 },
      providerMetadata: { gateway: { cost: "5e-7" } },
    };
    const result = await collect(
      { type: "text-delta", text: "Checking." },
      step,
      { type: "text-delta", text: "Ready." },
      { ...step, response: { modelId: "second" } },
      { type: "finish", totalUsage: { inputTokens: 20, outputTokens: 4 } }
    );
    expect(result).toMatchObject({
      text: "Checking.\n\nReady.",
      model: "first + second",
      inputTokens: 20,
      outputTokens: 4,
      cost: 0.000001,
    });
  });

  it("reads the TanStack model from step metadata and counts each run once", async () => {
    const usage = { promptTokens: 3, completionTokens: 0, cost: 0.25 };
    const step = {
      type: "STEP_FINISHED",
      metadata: { tanstack: { source: { model: "test" } } },
    };
    const result = await collect(
      step,
      { type: "RUN_FINISHED", usage },
      step,
      { type: "TEXT_MESSAGE_CONTENT", delta: "Hi" },
      { type: "RUN_FINISHED", usage }
    );
    expect(result).toMatchObject({
      text: "Hi",
      model: "test",
      inputTokens: 6,
      outputTokens: 0,
      cost: 0.5,
    });
  });

  it("omits incomplete or malformed totals without losing the model or zeroes", async () => {
    const step = {
      type: "finish-step",
      response: { modelId: "test" },
      usage: { inputTokens: 2, outputTokens: 0 },
    };
    const result = await collect(
      { ...step, providerMetadata: { gateway: { cost: "0.02" } } },
      {
        ...step,
        usage: { outputTokens: 0 },
        providerMetadata: { gateway: { cost: " " } },
      }
    );
    expect(result).toEqual({
      text: "",
      model: "test",
      outputTokens: 0,
      durationMs: expect.any(Number),
    });
  });
});
