import {
  type AdapterYieldChunk,
  chat,
  type DefaultMessageMetadataByModality,
  EventType,
  maxIterations,
} from "@tanstack/ai";
import { BaseTextAdapter } from "@tanstack/ai/adapters";
import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createSkipReply } from "./index";
import { createSkipReply as createTanStackSkipReply } from "./tanstack";

const lookup = {
  description: "Check the status",
  inputSchema: z.object({}),
  execute: async () => "ready",
};

function mockModel(toolName: string) {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  return new MockLanguageModelV4({
    doGenerate: [
      {
        content: [
          { type: "text", text: "Checking..." },
          { type: "tool-call", toolCallId: "call", toolName, input: "{}" },
        ],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage,
        warnings: [],
      },
      {
        content: [{ type: "text", text: "Ready." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      },
    ],
  });
}

class MockAdapter extends BaseTextAdapter<
  string,
  Record<string, never>,
  ["text"],
  DefaultMessageMetadataByModality
> {
  readonly name = "mock";
  readonly toolCallName: string;
  turns = 0;

  constructor(toolCallName: string) {
    super({}, "offline");
    this.toolCallName = toolCallName;
  }

  async *chatStream(): AsyncIterable<AdapterYieldChunk> {
    this.turns++;
    const first = this.turns === 1;
    const messageId = `message-${this.turns}`;
    const run = { threadId: "thread", runId: "run" };
    yield { type: EventType.RUN_STARTED, ...run };
    yield { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" };
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: first ? "Checking..." : "Ready.",
    };
    yield { type: EventType.TEXT_MESSAGE_END, messageId };
    if (first) {
      const toolCallId = "call";
      yield {
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName: this.toolCallName,
        parentMessageId: messageId,
      };
      yield { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: "{}" };
      yield { type: EventType.TOOL_CALL_END, toolCallId };
    }
    yield {
      type: EventType.RUN_FINISHED,
      ...run,
      finishReason: first ? "tool_calls" : "stop",
    };
  }

  structuredOutput(): never {
    throw new Error("Unexpected structured output request");
  }
}

describe.each([
  {
    toolName: "skipReply",
    skipped: true,
    output: { skipped: true },
    texts: ["Checking..."],
  },
  {
    toolName: "lookup",
    skipped: false,
    output: "ready",
    texts: ["Checking...", "Ready."],
  },
])("createSkipReply with $toolName", ({ toolName, skipped, output, texts }) => {
  it("stops the AI SDK loop only after skipReply executes", async () => {
    const model = mockModel(toolName);
    const reply = createSkipReply();
    const result = await generateText({
      model,
      prompt: "Check the status.",
      tools: { skipReply: reply.tool, lookup },
      stopWhen: [stepCountIs(3), reply.stopWhen],
    });

    expect(model.doGenerateCalls).toHaveLength(texts.length);
    expect(result.steps[0].toolResults[0].output).toEqual(output);
    expect(result.text).toBe(texts.at(-1));
    expect(reply.skipped).toBe(skipped);
  });

  it("stops the TanStack AI loop only after skipReply executes", async () => {
    const adapter = new MockAdapter(toolName);
    const reply = createTanStackSkipReply();
    const text = await chat({
      adapter,
      messages: [{ role: "user", content: "Check the status." }],
      tools: [reply.tool, { name: "lookup", ...lookup }],
      middleware: [reply.middleware],
      agentLoopStrategy: maxIterations(3),
      stream: false,
    });

    expect(adapter.turns).toBe(texts.length);
    expect(text).toBe(texts.join(""));
    expect(reply.skipped).toBe(skipped);
  });
});
