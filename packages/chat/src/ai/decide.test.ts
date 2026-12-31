import {
  Experimental_DecisionRefusalError as DecisionRefusalError,
  InvalidResponseDataError,
} from "ai";
import {
  Experimental_DecisionMockModelV4 as MockModel,
  MockProviderV4,
} from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Chat } from "../chat";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
  mockLogger,
} from "../mock-adapter";
import { ThreadImpl } from "../thread";
import { decide } from "./index";

function setup({
  isDM = false,
  name = "slack",
  signal,
}: {
  isDM?: boolean;
  name?: string;
  signal?: AbortSignal;
} = {}) {
  const adapter = createMockAdapter(name);
  const message = createTestMessage("current", "Can you elaborate?", {
    threadId: `${name}:C123:1234.5678`,
  });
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
              mentionsAssistant: null,
            },
            {
              speaker: "participant 1",
              text: queued.text,
              mentionsAssistant: null,
            },
            { speaker: "assistant", text: bot.text, mentionsAssistant: null },
            {
              speaker: "participant 2",
              text: live.text,
              mentionsAssistant: null,
            },
          ],
          current: {
            speaker: "participant 1",
            text: message.text,
            mentionsAssistant: null,
          },
        },
      },
    ]);
  });

  it.each([
    "gmail",
    "slack",
  ])("keeps %s current-only without reading or merging other deliveries", async (name) => {
    const { thread, message, adapter } = setup({ name });
    const { model, doDecide } = mockDecision(1);
    const prior = createTestMessage("private", "Private reply", {
      threadId: thread.id,
    });
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [prior, message],
    });
    const filter =
      name === "gmail"
        ? decide.shouldSubscribe({ model })
        : decide("Should I respond?", { model, history: false });
    await filter(thread, message, {
      skipped: [prior],
      totalSinceLastHandler: 2,
    });
    expect(adapter.fetchMessages).not.toHaveBeenCalled();
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: [], current: { text: message.text } } },
    ]);
  });

  it("does not use a grouped mention or read history when the adapter mixes audiences", async () => {
    const { thread, message, adapter } = setup({ name: "mail" });
    Object.assign(adapter, { hasMixedThreadHistory: true });
    const { model, doDecide } = mockDecision(0);
    const mention = createTestMessage("private", "@bot private request", {
      threadId: thread.id,
      isMention: true,
    });
    const result = await decide.shouldRespond({ model })(thread, message, {
      skipped: [mention],
      totalSinceLastHandler: 2,
    });
    expect(result).toBe(false);
    expect(adapter.fetchMessages).not.toHaveBeenCalled();
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: [] } },
    ]);
  });

  it("uses only the supplied earlier messages, including on Gmail", async () => {
    const { thread, message, adapter } = setup({ name: "gmail" });
    const { model, doDecide } = mockDecision(1);
    const context = {
      skipped: [createTestMessage("skip", "Private", { threadId: thread.id })],
      totalSinceLastHandler: 2,
    };
    const permitted = Array.from({ length: 9 }, (_, i) =>
      createTestMessage(`allowed-${i}`, `Allowed ${i}`, { threadId: thread.id })
    );
    const history = vi.fn(async () => [
      ...permitted,
      createTestMessage("other", "Different thread"),
      message,
    ]);
    await decide.shouldSubscribe({ model, history })(thread, message, context);
    expect(history).toHaveBeenCalledExactlyOnceWith(thread, message, context);
    expect(adapter.fetchMessages).not.toHaveBeenCalled();
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: permitted.slice(-7).map(({ text }) => ({ text })) } },
    ]);
  });

  it("shares one automatic history read across decisions but not across turns", async () => {
    const { adapter, message } = setup();
    const { model, doDecide } = mockDecision(1);
    const chat = new Chat({
      adapters: { slack: adapter },
      state: createMockState(),
      logger: mockLogger,
      userName: adapter.userName,
    });
    const second = createTestMessage("next", "Next question");
    vi.mocked(adapter.fetchMessages)
      .mockResolvedValueOnce({ messages: [message] })
      .mockResolvedValueOnce({ messages: [message, second] });
    chat.onNewMessage({ filter: decide.shouldRespond({ model }) }, () => {});
    chat.onNewMessage({ filter: decide.shouldSubscribe({ model }) }, () => {});
    await chat.initialize();
    try {
      await chat.handleIncomingMessage(adapter, message.threadId, message);
      await chat.handleIncomingMessage(adapter, second.threadId, second);
      expect(adapter.fetchMessages).toHaveBeenCalledTimes(2);
      const prior = [{ text: message.text }];
      expect(doDecide.mock.calls.map(([call]) => call.state)).toMatchObject(
        [[], [], prior, prior].map((history) => [{ value: { history } }])
      );
    } finally {
      await chat.shutdown();
    }
  });

  it("recognizes the same speaker across delivery and history IDs and respects explicit mention flags", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(1);
    const stored = { author: { ...message.author, userId: "history-id" } };
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [
        createTestMessage(
          "initial",
          `@${adapter.userName} please help`,
          stored
        ),
        createTestMessage("other", `Example: @${adapter.userName}`, {
          author: { ...message.author, userId: "someone-else" },
          isMention: false,
        }),
        createTestMessage(message.id, message.text, stored),
      ],
    });
    await decide.shouldRespond({ model })(thread, message);
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      {
        value: {
          history: [
            { speaker: "participant 1", mentionsAssistant: true },
            { speaker: "participant 2", mentionsAssistant: false },
          ],
          current: { speaker: "participant 1" },
        },
      },
    ]);
  });

  it("uses the matched message as the boundary even with different clock precision", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(1);
    const previous = createTestMessage("question", "Which color?", {
      author: { ...message.author, isMe: true },
      metadata: {
        dateSent: new Date(message.metadata.dateSent.getTime() + 200),
        edited: false,
      },
    });
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [previous, message, createTestMessage("reply", "Later")],
    });
    await decide("Is this an answer?", { model })(thread, message);
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: [{ text: previous.text }] } },
    ]);
  });

  it.each([
    0, 500, 1000,
  ])("finds the trigger on page two when the live timestamp is %i ms ahead of stored deliveries", async (offset) => {
    const { thread, message, adapter } = setup();
    const live = createTestMessage(message.id, message.text, {
      metadata: {
        dateSent: new Date(message.metadata.dateSent.getTime() + offset),
        edited: false,
      },
    });
    const { model, doDecide } = mockDecision(1);
    const rows = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) =>
        createTestMessage(`${prefix}-${i}`, `${prefix} ${i}`)
      );
    const prior = rows("earlier", 7);
    vi.mocked(adapter.fetchMessages)
      .mockResolvedValueOnce({
        messages: rows("later", 8),
        nextCursor: "older",
      })
      .mockResolvedValueOnce({
        messages: [...prior, message],
        nextCursor: "more",
      });
    expect(await decide.shouldRespond({ model })(thread, live)).toBe(true);
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: prior.map(({ text }) => ({ text })) } },
    ]);
    expect(adapter.fetchMessages).toHaveBeenCalledTimes(2);
    expect(adapter.fetchMessages).toHaveBeenLastCalledWith(thread.id, {
      direction: "backward",
      cursor: "older",
      limit: 8,
      singleNativePage: true,
    });
  });

  it.each([
    { trigger: "absent", expected: [9, 10, 11, 12, 13, 14, 15] },
    { trigger: "last scanned entry", expected: [] },
  ])("bounds the timestamp fallback when the trigger is $trigger", async ({
    trigger,
    expected,
  }) => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(1);
    const history = Array.from({ length: 16 }, (_, i) =>
      createTestMessage(String(i), `Turn ${i}`, {
        metadata: {
          dateSent: new Date(
            message.metadata.dateSent.getTime() - (16 - i) * 1000
          ),
          edited: false,
        },
      })
    );
    if (trigger === "last scanned entry") {
      history[0] = createTestMessage(message.id, message.text, {
        metadata: history[0].metadata,
      });
    }
    vi.mocked(adapter.fetchMessages)
      .mockResolvedValueOnce({
        messages: history.slice(8),
        nextCursor: "older",
      })
      .mockResolvedValueOnce({
        messages: history.slice(0, 8),
        nextCursor: "more",
      });
    expect(await decide.shouldRespond({ model })(thread, message)).toBe(true);
    expect(adapter.fetchMessages).toHaveBeenCalledTimes(2);
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: expected.map((i) => ({ text: `Turn ${i}` })) } },
    ]);
  });

  it.each([
    8, 15, 16,
  ])("excludes %i newer messages rounded to the trigger's second within a two-page budget", async (count) => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(1);
    const storedTime = new Date("2026-12-16T12:00:00.000Z");
    const live = createTestMessage(message.id, message.text, {
      metadata: {
        dateSent: new Date(storedTime.getTime() + 500),
        edited: false,
      },
    });
    const stored = Array.from({ length: count + 1 }, (_, index) =>
      createTestMessage(
        index === 0 ? message.id : `later-${index}`,
        index === 0 ? message.text : `Later ${index}`,
        { metadata: { dateSent: storedTime, edited: false } }
      )
    );
    vi.mocked(adapter.fetchMessages)
      .mockResolvedValueOnce({
        messages: stored.slice(-8),
        nextCursor: "older",
      })
      .mockResolvedValueOnce({
        messages: stored.slice(-16, -8),
        nextCursor: count === 16 ? "oldest" : undefined,
      });
    expect(await decide.shouldRespond({ model })(thread, live)).toBe(true);
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: [], current: { text: live.text } } },
    ]);
    expect(adapter.fetchMessages).toHaveBeenCalledTimes(2);
  });

  it("does not chase an unbounded stream of ambiguous ties", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(1);
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [createTestMessage("ambiguous", "Same timestamp")],
      nextCursor: "older",
    });
    await decide.shouldRespond({ model })(thread, message);
    expect(adapter.fetchMessages).toHaveBeenCalledTimes(2);
    expect(doDecide.mock.calls[0][0].state).toMatchObject([
      { value: { history: [] } },
    ]);
  });

  it("keeps the previous second but drops ambiguous same-second history without the trigger ID", async () => {
    const { thread, message, adapter } = setup();
    const { model, doDecide } = mockDecision(1);
    const now = Date.parse("2026-12-16T12:00:00.500Z");
    const live = createTestMessage(message.id, message.text, {
      metadata: { dateSent: new Date(now), edited: false },
    });
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [
        createTestMessage("before", "Earlier", {
          metadata: { dateSent: new Date(now - 501), edited: false },
        }),
        createTestMessage("rounded", "Rounded down", {
          metadata: { dateSent: new Date(now - 500), edited: false },
        }),
        createTestMessage("same-second", "Ambiguous", {
          metadata: { dateSent: new Date(now - 1), edited: false },
        }),
        createTestMessage("after", "Later", {
          metadata: { dateSent: new Date(now + 1), edited: false },
        }),
      ],
    });
    expect(await decide.shouldRespond({ model })(thread, live)).toBe(true);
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
    const messages = [...recent, `${previous}tail`].map((text, i) =>
      createTestMessage(String(i), text)
    );
    const long = createTestMessage(message.id, `${current}tail`);
    vi.mocked(adapter.fetchMessages).mockResolvedValue({
      messages: [...messages, long],
      nextCursor: "older",
    });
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
