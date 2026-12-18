import {
  type AiSeedConfig,
  aiPlugin,
  type CallRecord,
  seedFromConfig,
} from "@emulators/ai";
import { createServer } from "@emulators/ai-core";
import {
  APICallError,
  createGateway,
  generateText,
  type ModelMessage,
  stepCountIs,
  streamText,
} from "ai";
import { fromFullStream } from "chat";
import { createChatTools, decide } from "chat/ai";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import {
  createEmulatorChatHarness,
  createSlackEmulator,
  deliverMention,
  postAsHuman,
} from "./utils";

type GatewayRule = NonNullable<AiSeedConfig["rules"]>[number];

// Keep the Gateway wire format and SSE parser, but route fetch straight to
// the emulator. Each test gets its own rules and request log, with no port.
function emulateGateway(rules: GatewayRule[]) {
  const baseUrl = "http://127.0.0.1";
  const { app, store } = createServer(aiPlugin, { baseUrl });
  seedFromConfig(store, baseUrl, { strict: true, rules });
  const gateway = createGateway({
    baseURL: `${baseUrl}/v4/ai`,
    apiKey: "test",
    fetch: (url, init) => app.fetch(new Request(url, init)),
  });
  return {
    gateway,
    model: gateway("openai/gpt-5"),
    async calls(): Promise<CallRecord[]> {
      const response = await app.request("/_ai/calls");
      return response.json();
    },
  };
}

function toolResults(request: CallRecord) {
  return request.messages
    .flatMap((message) => message.parts)
    .filter((part) => part.type === "tool_result");
}

async function setup(text: string) {
  const slack = await createSlackEmulator();
  onTestFinished(() => slack.close());
  const harness = await createEmulatorChatHarness(slack);
  onTestFinished(harness.teardown);
  const { channel, ts } = await postAsHuman(slack, {
    text: `<@${slack.botUserId}> ${text}`,
  });
  const threadId = harness.adapter.encodeThreadId({ channel, threadTs: ts });
  return {
    slack,
    adapter: harness.adapter,
    chat: harness.chat,
    threadId,
    ts,
    mention: () => deliverMention(slack, harness, ts, text),
    replies: () =>
      slack.slackStore.messages.all().filter((m) => m.user === slack.botUserId),
  };
}

it("posts one reply from a two-step Gateway stream and confines reads to the active thread", async () => {
  const { adapter, slack, chat, threadId, ts, mention, replies } =
    await setup("Check deployment");
  const sibling = await postAsHuman(slack, { text: "Private sibling update" });
  const reads = vi.spyOn(adapter, "fetchMessages");
  onTestFinished(() => reads.mockRestore());
  const siblingId = adapter.encodeThreadId({
    channel: sibling.channel,
    threadTs: sibling.ts,
  });
  const { model, calls } = emulateGateway([
    {
      id: "read",
      match: {
        format: "gateway",
        stream: true,
        textContains: "Check deployment",
        tool: "fetchMessages",
        hasToolResult: false,
      },
      reply: [
        { type: "text", text: "Checking." },
        {
          type: "tool_call",
          name: "fetchMessages",
          id: "current",
          arguments: { threadId },
        },
        {
          type: "tool_call",
          name: "fetchMessages",
          id: "sibling",
          arguments: { threadId: siblingId },
        },
      ],
    },
    {
      id: "summarize",
      match: { hasToolResult: true, stream: true },
      reply: [{ type: "text", text: "Checked." }],
    },
  ]);
  const tools = createChatTools({ chat, preset: "reader", strictScope: true });
  chat.onNewMention(async (thread, message) => {
    const result = streamText({
      model,
      prompt: message.text,
      tools,
      stopWhen: stepCountIs(2),
      maxRetries: 0,
    });
    // Slack's emulator accepts text, not chat.startStream or markdown_text.
    let text = "";
    for await (const chunk of fromFullStream(result.fullStream)) {
      text += chunk;
    }
    await thread.post(text);
  });
  await mention();
  expect(reads.mock.calls.map(([id]) => id)).toEqual([threadId]);
  const requests = await calls();
  expect(requests).toHaveLength(2);
  const results = toolResults(requests[1]);
  expect(results).toHaveLength(2);
  const current = results.find((r) => r.id === "current");
  assert.isDefined(current);
  expect(current.isError).not.toBe(true);
  expect(JSON.parse(current.output)).toMatchObject({
    messages: [
      {
        id: ts,
        threadId,
        text: expect.stringContaining("Check deployment"),
        author: { userId: slack.humanUserId },
      },
    ],
  });
  expect(results.find((r) => r.id === "sibling")).toMatchObject({
    isError: true,
    output: expect.stringContaining("Tool call blocked: tools are scoped"),
  });
  expect(replies()).toMatchObject([
    {
      channel_id: slack.channelId,
      thread_ts: ts,
      text: "Checking.\n\nChecked.",
    },
  ]);
});

it.each([
  true,
  false,
])("waits for approval before posting a tool reply (approved: %s)", async (approved) => {
  const { slack, chat, threadId, ts, replies } = await setup("Post the update");
  const input = { threadId, message: "Preview ready" };
  const { model, calls } = emulateGateway([
    {
      id: "write",
      match: { tool: "postMessage", hasToolResult: false },
      reply: [{ type: "tool_call", name: "postMessage", arguments: input }],
    },
    {
      id: "ack",
      match: { hasToolResult: true },
      reply: [{ type: "text", text: "Done" }],
    },
  ]);
  const tools = createChatTools({ chat, preset: "messenger", scope: threadId });
  const messages: ModelMessage[] = [
    { role: "user", content: "Post the update" },
  ];
  const first = await generateText({ model, tools, messages, maxRetries: 0 });
  const request = first.content.find((p) => p.type === "tool-approval-request");
  assert.isDefined(request);
  expect(request.toolCall).toMatchObject({ toolName: "postMessage", input });
  expect(replies()).toEqual([]);
  messages.push(...first.responseMessages, {
    role: "tool",
    content: [
      {
        type: "tool-approval-response",
        approvalId: request.approvalId,
        approved,
        reason: "reviewed",
      },
    ],
  });
  await generateText({ model, tools, messages, maxRetries: 0 });
  const requests = await calls();
  expect(requests).toHaveLength(2);
  const results = toolResults(requests[1]);
  expect(results).toHaveLength(1);
  const [result] = results;
  expect(result.id).toBe(request.toolCall.toolCallId);
  if (approved) {
    expect(result.isError).not.toBe(true);
    expect(replies()).toMatchObject([
      { channel_id: slack.channelId, thread_ts: ts, text: input.message },
    ]);
    expect(JSON.parse(result.output)).toEqual({
      threadId,
      messageId: replies()[0].ts,
    });
  } else {
    expect(result).toMatchObject({ isError: true, output: "reviewed" });
    expect(replies()).toEqual([]);
  }
});

it("rejects the thread post when the Gateway disconnects mid-stream", async () => {
  const { chat, threadId } = await setup("Check progress");
  const { model, calls } = emulateGateway([
    {
      id: "interrupt",
      match: { stream: true },
      reply: [
        { type: "text", text: "Partial" },
        { type: "text", text: " final" },
      ],
      fault: { kind: "disconnect", afterChunks: 1 },
    },
  ]);
  let delivered = "";
  const result = streamText({
    model,
    prompt: "Check progress",
    maxRetries: 0,
    onChunk({ chunk }) {
      if (chunk.type === "text-delta") {
        delivered += chunk.text;
      }
    },
  });
  await expect(chat.thread(threadId).post(result.fullStream)).rejects.toSatisfy(
    APICallError.isInstance
  );
  expect(delivered).toBe("Partial");
  expect(await calls()).toMatchObject([
    { status: 200, fault: "disconnect", delivery: "error" },
  ]);
});

async function subscriptionDecision(rule: GatewayRule) {
  const { chat, threadId, mention } = await setup("Follow deployment");
  const { gateway, calls } = emulateGateway([rule]);
  const errors: unknown[] = [];
  const filter = decide.shouldSubscribe({
    model: gateway.decisionModel("google/gemini-decision-2"),
    onError(error) {
      errors.push(error);
    },
  });
  chat.onNewMention({ filter }, async (thread) => {
    await thread.subscribe();
  });
  await mention();
  return {
    errors,
    requests: await calls(),
    subscribed: await chat.thread(threadId).isSubscribed(),
  };
}

it.each([
  { probability: 0.5, subscribed: false },
  { probability: 0.51, subscribed: true },
])("subscribes only above the decision threshold (probability: $probability)", async ({
  probability,
  subscribed,
}) => {
  const outcome = await subscriptionDecision({
    id: "follow",
    match: { task: "decision", textContains: "Follow deployment" },
    reply: [{ type: "decision", answers: { match: probability } }],
  });
  expect(outcome.errors).toEqual([]);
  expect(outcome.requests).toMatchObject([
    { matched: { id: "follow" }, status: 200 },
  ]);
  expect(outcome.subscribed).toBe(subscribed);
});

it("reports a Gateway rate limit without subscribing or retrying", async () => {
  const outcome = await subscriptionDecision({
    id: "limit",
    match: { task: "decision" },
    error: { status: 429, type: "rate_limit_exceeded", message: "Try later" },
  });
  expect(outcome.requests).toMatchObject([{ status: 429 }]);
  expect(outcome.errors).toMatchObject([
    { message: expect.stringContaining("Try later") },
  ]);
  expect(outcome.subscribed).toBe(false);
});
