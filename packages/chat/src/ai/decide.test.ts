import { Experimental_DecisionMockModelV4 as MockModel } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
} from "../mock-adapter";
import { ThreadImpl } from "../thread";
import { decide } from "./index";

function setup({
  isDM = false,
  signal,
}: {
  isDM?: boolean;
  signal?: AbortSignal;
} = {}) {
  const adapter = createMockAdapter();
  const message = createTestMessage("current", "Can you elaborate?");
  const thread = new ThreadImpl({
    id: message.threadId,
    adapter,
    channelId: "C123",
    stateAdapter: createMockState(),
    isDM,
    signal,
  });
  return { adapter, thread, message };
}

function mockDecision(probability: number) {
  const doDecide = vi.fn<MockModel["doDecide"]>().mockResolvedValue({
    answers: { match: { type: "boolean", probability } },
    warnings: [],
  });
  return { doDecide, model: new MockModel({ doDecide }) };
}

describe("decide", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    0, 0.5, 0.51, 1,
  ])("uses P(true) = %s to answer a custom question", async (probability) => {
    const { thread, message } = setup();
    const { model, doDecide } = mockDecision(probability);
    const filter = decide("Is this a question?", { model });
    expect(doDecide).not.toHaveBeenCalled();
    expect(await filter(thread, message)).toBe(probability > 0.5);
    const [call] = doDecide.mock.calls[0];
    expect(call.questions.match).toMatchObject({
      type: "boolean",
      instructions: expect.stringContaining("Is this a question?"),
    });
    expect(call.abortSignal).toBe(thread.signal);
  });

  it("resolves Gemini Decision 2 and custom IDs through the AI SDK default provider", async () => {
    const { thread, message } = setup();
    const { model } = mockDecision(0.9);
    const decisionModel = vi.fn(() => model);
    vi.stubGlobal("AI_SDK_DEFAULT_PROVIDER", { decisionModel });
    await decide.shouldRespond()(thread, message);
    await decide("Is it resolved?", { model: "typesafe-ai/jev" })(
      thread,
      message
    );
    expect(decisionModel.mock.calls).toEqual([
      ["google/gemini-decision-2"],
      ["typesafe-ai/jev"],
    ]);
  });

  it("passes DMs and mentions, including a mention in a burst, without fetching history or calling the model", async () => {
    const { thread, adapter, message } = setup();
    const dm = setup({ isDM: true });
    const { model, doDecide } = mockDecision(0);
    const filter = decide.shouldRespond({ model });
    const mention = createTestMessage("mention", "@bot", { isMention: true });
    expect(await filter(dm.thread, dm.message)).toBe(true);
    expect(await filter(thread, mention)).toBe(true);
    expect(
      await filter(thread, message, {
        skipped: [mention],
        totalSinceLastHandler: 2,
      })
    ).toBe(true);
    expect(dm.adapter.fetchMessages).not.toHaveBeenCalled();
    expect(adapter.fetchMessages).not.toHaveBeenCalled();
    expect(doDecide).not.toHaveBeenCalled();
  });

  it.each([
    ["shouldRespond", "asking the assistant to respond"],
    ["shouldSubscribe", "listen for follow-ups"],
    ["shouldUnsubscribe", "stop listening"],
  ] as const)("applies extra %s criteria even to mentions and leaves subscriptions alone", async (preset, criteria) => {
    const { thread, message } = setup();
    message.isMention = true;
    const { model, doDecide } = mockDecision(0.95);
    const instructions = "Only for deployments.";
    expect(await decide[preset]({ model, instructions })(thread, message)).toBe(
      true
    );
    const prompt = doDecide.mock.calls[0][0].questions.match.instructions;
    expect(prompt).toContain(criteria);
    expect(prompt).toContain(instructions);
    expect(await thread.isSubscribed()).toBe(false);
  });

  it("combines burst and platform history once, in order, with distinct speakers and no raw payload", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(0.7);
    const first = createTestMessage("first", "How can I deploy?", {
      raw: { internal: "private" },
    });
    const bot = createTestMessage("bot", "Push a commit.", {
      author: { ...first.author, userId: "B1", isMe: true, isBot: true },
    });
    const skipped = createTestMessage("another", "Which branch?", {
      author: { ...first.author, userId: "U2" },
    });
    const future = createTestMessage("future", "Later", {
      metadata: { dateSent: new Date("2030-01-01"), edited: false },
    });
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [
        first,
        bot,
        skipped,
        message,
        createTestMessage("reply", "Later in the same millisecond"),
        future,
      ],
    });
    await decide.shouldRespond({ model })(thread, message, {
      skipped: [skipped],
      totalSinceLastHandler: 2,
    });
    expect(doDecide.mock.calls[0][0].state).toEqual([
      {
        type: "json",
        value: {
          assistant: adapter.userName,
          isDM: false,
          history: [
            {
              speaker: "participant 1",
              text: first.text,
              mentionsAssistant: false,
            },
            { speaker: "assistant", text: bot.text, mentionsAssistant: false },
            {
              speaker: "participant 2",
              text: skipped.text,
              mentionsAssistant: false,
            },
          ],
          current: {
            speaker: "participant 1",
            text: message.text,
            mentionsAssistant: false,
          },
        },
      },
    ]);
  });

  it("bounds the history and text sent to the model without loading more pages", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(0.7);
    const messages = Array.from({ length: 10 }, (_, i) =>
      createTestMessage(String(i), `turn${i}`)
    );
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages,
      nextCursor: "older",
    });
    const long = createTestMessage(message.id, `${"a".repeat(2000)}tail`);
    await decide.shouldSubscribe({ model })(thread, long);
    expect(adapter.fetchMessages).toHaveBeenCalledTimes(1);
    const state = JSON.stringify(doDecide.mock.calls[0][0].state);
    expect(state).not.toContain("turn2");
    expect(state).toContain("turn3");
    expect(state).toContain("turn9");
    expect(state).not.toContain("tail");
  });

  it("fails closed on model refusals, invalid probabilities and history failures", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(1.01);
    doDecide.mockResolvedValueOnce({
      answers: { match: { type: "refusal" } },
      warnings: [],
    });
    const onError = vi.fn();
    const filter = decide.shouldUnsubscribe({ model, onError });
    expect(await filter(thread, message)).toBe(false);
    expect(await filter(thread, message)).toBe(false);
    vi.mocked(adapter.fetchMessages).mockRejectedValueOnce(
      new Error("history failed")
    );
    expect(await filter(thread, message)).toBe(false);
    expect(doDecide).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it.each([
    "sync",
    "async",
  ])("propagates errors from a %s error reporter", async (mode) => {
    const { thread, message } = setup();
    const { model, doDecide } = mockDecision(1);
    doDecide.mockRejectedValueOnce(new Error("provider unavailable"));
    const failure = new Error("reporter failed");
    const filter = decide.shouldSubscribe({
      model,
      onError() {
        if (mode === "async") {
          return Promise.reject(failure);
        }
        throw failure;
      },
    });
    await expect(filter(thread, message)).rejects.toBe(failure);
  });

  it("does not log provider error contents by default", async () => {
    const { thread, message } = setup();
    const { model, doDecide } = mockDecision(1);
    doDecide.mockRejectedValueOnce(new Error("private details"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await decide.shouldRespond({ model })(thread, message)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private details");
  });

  it("skips cancelled turns, even for direct messages", async () => {
    const { thread, message } = setup({
      isDM: true,
      signal: AbortSignal.abort(),
    });
    expect(await decide.shouldRespond()(thread, message)).toBe(false);
  });

  it("stops before inference if the turn is cancelled while fetching history", async () => {
    const controller = new AbortController();
    const { thread, adapter, message } = setup({ signal: controller.signal });
    const { model, doDecide } = mockDecision(1);
    const onError = vi.fn();
    vi.mocked(adapter.fetchMessages).mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve({ messages: [] });
    });
    expect(
      await decide.shouldSubscribe({ model, onError })(thread, message)
    ).toBe(false);
    expect(doDecide).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects empty questions at registration", () => {
    expect(() => decide("  ")).toThrow("non-empty question");
  });
});
