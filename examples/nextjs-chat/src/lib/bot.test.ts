import { DefaultChatTransport, readUIMessageStream, type UIMessage } from "ai";
import {
  convertArrayToReadableStream,
  Experimental_DecisionMockModelV4 as DecisionModel,
  MockLanguageModelV4,
  MockProviderV4,
} from "ai/test";
import { afterEach, assert, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.doUnmock("./adapters");
  vi.resetModules();
});

it.each([
  { flag: undefined, decisions: 0, replies: 0 },
  { flag: "false", decisions: 0, replies: 0 },
  { flag: "true", decisions: 2, replies: 1 },
])("routes subscribed follow-ups with ENABLE_DECISION_API=$flag", async ({
  flag,
  decisions,
  replies,
}) => {
  vi.stubEnv("ENABLE_DECISION_API", flag);
  vi.stubEnv("REDIS_URL", undefined);
  const doDecide = vi.fn<DecisionModel["doDecide"]>();
  for (const probability of [0, 1]) {
    doDecide.mockResolvedValueOnce({
      answers: { match: { type: "boolean", probability } },
      warnings: [],
    });
  }
  const decisionModel = vi.fn(() => new DecisionModel({ doDecide }));
  const languageModel = new MockLanguageModelV4({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: "text-start", id: "reply" },
        { type: "text-delta", id: "reply", delta: "Use a preview deployment." },
        { type: "text-end", id: "reply" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 3, text: 3, reasoning: 0 },
          },
        },
      ]),
    }),
  });
  vi.stubGlobal(
    "AI_SDK_DEFAULT_PROVIDER",
    Object.assign(
      new MockProviderV4({
        languageModels: { "anthropic/claude-sonnet-5": languageModel },
      }),
      { decisionModel }
    )
  );
  // Load both packages in the same module registry so they share Message.
  const { createWebAdapter } = await import("@chat-adapter/web");
  const web = createWebAdapter({
    userName: "mybot",
    getUser: () => ({ id: "user" }),
  });
  // Web normally routes all turns as DMs. Route this conversation as a channel.
  vi.spyOn(web, "isDM").mockReturnValue(false);
  vi.doMock("./adapters", () => ({ buildAdapters: () => ({ web }) }));
  const { bot } = await import("./bot");
  await bot.initialize();
  try {
    const thread = bot.thread("web:user:example");
    await thread.subscribe();
    const handle = bot.webhooks.web;
    assert.isDefined(handle);
    const transport = new DefaultChatTransport({
      api: "http://localhost/api/chat",
      fetch: (input, init) => handle(new Request(input, init)),
    });
    async function send(text: string) {
      const stream = await transport.sendMessages({
        trigger: "submit-message",
        chatId: "example",
        messageId: undefined,
        abortSignal: undefined,
        messages: [
          {
            id: crypto.randomUUID(),
            role: "user",
            parts: [{ type: "text", text }],
          },
        ],
      });
      let reply: UIMessage | undefined;
      const errors: unknown[] = [];
      for await (const snapshot of readUIMessageStream({
        stream,
        onError: (error) => errors.push(error),
      })) {
        reply = snapshot;
      }
      expect(errors).toEqual([]);
      return (
        reply?.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("") ?? ""
      );
    }
    // A real mention must still reach the handler even when decisions are off.
    expect(await send("@mybot enable AI")).toContain("AI mode enabled");
    expect(await thread.state).toEqual({ aiMode: true });
    expect(decisionModel).not.toHaveBeenCalled();
    const sideConversation = "Sam, see you at lunch";
    expect(await send(sideConversation)).toBe("");
    expect(languageModel.doStreamCalls).toHaveLength(0);
    const question = "How can I test before deploying to production?";
    expect(await send(question)).toBe(
      replies ? "Use a preview deployment." : ""
    );
    expect(languageModel.doStreamCalls).toHaveLength(replies);
    expect(doDecide).toHaveBeenCalledTimes(decisions);
    if (decisions) {
      expect(decisionModel).toHaveBeenCalledWith("google/gemini-decision-2");
      expect(doDecide.mock.calls.map(([call]) => call.state)).toMatchObject([
        [{ type: "json", value: { current: { text: sideConversation } } }],
        [{ type: "json", value: { current: { text: question } } }],
      ]);
      expect(languageModel.doStreamCalls[0].prompt.at(-1)).toMatchObject({
        role: "user",
        content: [{ type: "text", text: question }],
      });
    }
    expect(await send("@mybot disable AI")).toContain("AI mode disabled");
    expect(await thread.state).toEqual({ aiMode: false });
    expect(doDecide).toHaveBeenCalledTimes(decisions);
    expect(decisionModel).toHaveBeenCalledTimes(decisions);
    expect(await thread.isSubscribed()).toBe(true);
  } finally {
    await bot.shutdown();
  }
});
