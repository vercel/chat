import {
  Experimental_DecisionRefusalError as DecisionRefusalError,
  InvalidResponseDataError,
} from "ai";
import {
  Experimental_DecisionMockModelV4 as MockModel,
  MockProviderV4,
} from "ai/test";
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
    [0, false],
    [0.5, false],
    [0.5001, true],
    [1, true],
  ] as const)("uses P(true) = %s to answer a custom question", async (probability, expected) => {
    const { thread, message } = setup();
    const { model, doDecide } = mockDecision(probability);
    const filter = decide("Is this a question?", { model });
    expect(doDecide).not.toHaveBeenCalled();
    expect(await filter(thread, message)).toBe(expected);
    const [call] = doDecide.mock.calls[0];
    expect(call.questions.match).toMatchObject({
      type: "boolean",
      instructions: expect.stringContaining("Is this a question?"),
    });
    expect(call.abortSignal).toBe(thread.signal);
  });

  it("resolves Gemini Decision 2 and custom IDs through the AI SDK default provider", async () => {
    const { thread, message } = setup();
    const defaultModel = mockDecision(0.9);
    const customModel = mockDecision(0.1);
    const decisionModel = vi.fn((id: string) =>
      id === "typesafe-ai/jev" ? customModel.model : defaultModel.model
    );
    vi.stubGlobal(
      "AI_SDK_DEFAULT_PROVIDER",
      Object.assign(new MockProviderV4(), { decisionModel })
    );
    expect(await decide.shouldRespond()(thread, message)).toBe(true);
    expect(
      await decide("Is it resolved?", { model: "typesafe-ai/jev" })(
        thread,
        message
      )
    ).toBe(false);
    expect(defaultModel.doDecide).toHaveBeenCalledOnce();
    expect(customModel.doDecide).toHaveBeenCalledOnce();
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
    ["shouldRespond", "DM", "respond"],
    ["shouldRespond", "mention", "respond"],
    ["shouldSubscribe", "mention", "listen for follow-ups"],
    ["shouldUnsubscribe", "mention", "stop listening"],
  ] as const)("%s applies custom instructions to a %s", async (preset, route, intent) => {
    const { thread, message } = setup({ isDM: route === "DM" });
    message.isMention = route === "mention";
    const { model, doDecide } = mockDecision(0);
    const instructions = "Only for deployments.";
    const filter = decide[preset]({ model, instructions });
    expect(await filter(thread, message)).toBe(false);
    const prompt = doDecide.mock.calls[0][0].questions.match.instructions;
    expect(prompt).toContain(intent);
    expect(prompt).toContain(instructions);
  });

  it.each([
    "shouldSubscribe",
    "shouldUnsubscribe",
  ] as const)("%s consults the model on mentions without changing the subscription", async (preset) => {
    const { thread, message } = setup();
    const subscribed = preset === "shouldUnsubscribe";
    if (subscribed) {
      await thread.subscribe();
    }
    message.isMention = true;
    const { model, doDecide } = mockDecision(1);
    expect(await decide[preset]({ model })(thread, message)).toBe(true);
    expect(doDecide).toHaveBeenCalledOnce();
    expect(await thread.isSubscribed()).toBe(subscribed);
  });

  it("combines burst and platform history once, in order, with distinct speakers and no raw payload", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(0.7);
    const sentBefore = (ms: number) => ({
      dateSent: new Date(message.metadata.dateSent.getTime() - ms),
      edited: false,
    });
    const first = createTestMessage("first", "How can I deploy?", {
      metadata: sentBefore(4),
      raw: { internal: "private" },
    });
    const queued = createTestMessage("queued", "On staging.", {
      metadata: sentBefore(3),
    });
    const bot = createTestMessage("bot", "Push a commit.", {
      metadata: sentBefore(2),
      author: { ...first.author, userId: "B1", isMe: true, isBot: true },
    });
    const live = createTestMessage("another", "Which branch?", {
      metadata: sentBefore(1),
      author: { ...first.author, userId: "U2" },
    });
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [
        first,
        bot,
        createTestMessage(live.id, "Stale copy", { metadata: live.metadata }),
        message,
        createTestMessage("reply", "Later in the same millisecond"),
      ],
    });
    await decide.shouldRespond({ model })(thread, message, {
      skipped: [queued, live],
      totalSinceLastHandler: 3,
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
            {
              speaker: "participant 1",
              text: queued.text,
              mentionsAssistant: false,
            },
            { speaker: "assistant", text: bot.text, mentionsAssistant: false },
            {
              speaker: "participant 2",
              text: live.text,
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

  it("excludes later messages when history lacks the current message", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(1);
    const now = message.metadata.dateSent.getTime();
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [
        createTestMessage("before", "Earlier", {
          metadata: { dateSent: new Date(now - 1), edited: false },
        }),
        createTestMessage("after", "Later", {
          metadata: { dateSent: new Date(now + 1), edited: false },
        }),
      ],
    });
    await decide.shouldRespond({ model })(thread, message);
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: [{ text: "Earlier" }] } },
    ]);
  });

  it("limits history to seven messages and each text to 2,000 characters without fetching another page", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(0.7);
    const previous = "p".repeat(2000);
    const current = "c".repeat(2000);
    const recent = ["a", "b", "c", "d", "e", "f"];
    const messages = ["old", ...recent, `${previous}tail`].map((text, i) =>
      createTestMessage(String(i), text)
    );
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages,
      nextCursor: "older",
    });
    const long = createTestMessage(message.id, `${current}tail`);
    await decide.shouldSubscribe({ model })(thread, long);
    expect(adapter.fetchMessages).toHaveBeenCalledTimes(1);
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      {
        value: {
          history: [...recent, previous].map((text) => ({ text })),
          current: { text: current },
        },
      },
    ]);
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
    const historyError = new Error("history failed");
    vi.mocked(adapter.fetchMessages).mockRejectedValueOnce(historyError);
    expect(await filter(thread, message)).toBe(false);
    expect(doDecide).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls).toEqual([
      [expect.any(DecisionRefusalError)],
      [expect.any(InvalidResponseDataError)],
      [historyError],
    ]);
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
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    expect(warn.mock.calls[0][0]).not.toContain("private details");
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

  it("discards a positive answer without reporting an error if cancelled during inference", async () => {
    const controller = new AbortController();
    const { thread, message } = setup({ signal: controller.signal });
    const { model, doDecide } = mockDecision(1);
    model.doDecide = (options) => {
      controller.abort();
      return doDecide(options);
    };
    const onError = vi.fn();
    const filter = decide.shouldRespond({ model, onError });
    expect(await filter(thread, message)).toBe(false);
    expect(doDecide).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects empty questions at registration", () => {
    expect(() => decide("  ")).toThrow("non-empty question");
  });
});
