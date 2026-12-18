import { type Adapter, Message } from "chat";
import { describe, expect, it, vi } from "vitest";
import { collectContractTests, getCase } from "./contract-harness";
import { createTestMessage } from "./factories";

const threadId = "fake:thread";
const messages = Array.from({ length: 5 }, (_, index) =>
  createTestMessage(`mid.${index + 1}`, `message ${index + 1}`, { threadId })
);

function collect(
  fetchMessages: Adapter["fetchMessages"],
  fetchMessage: NonNullable<Adapter["fetchMessage"]> = async () => null
) {
  return collectContractTests(
    () => import("./history-contract"),
    ({ messageHistoryContract }) =>
      messageHistoryContract<unknown>({
        name: "fake",
        threadId,
        controlThreadId: "fake:other",
        makeEvent: ({ id, text, threadId: thread }) =>
          createTestMessage(id, text, { threadId: thread }),
        makeWebhookRequest: () => new Request("https://example.com"),
        setup: async () => ({
          parseMessage(message) {
            if (!(message instanceof Message)) {
              throw new TypeError("Expected a test message");
            }
            return message;
          },
          handleWebhook: async () => new Response(),
          fetchMessages,
          fetchMessage,
        }),
      })
  );
}

describe("messageHistoryContract", () => {
  it("follows each backward cursor and rejects a page that repeats its boundary", async () => {
    let repeatCursor = false;
    const tests = await collect(async (_, options) => {
      switch (options?.cursor) {
        case "mid.4":
          return {
            messages: repeatCursor
              ? messages.slice(2, 4)
              : messages.slice(1, 3),
            nextCursor: "mid.2",
          };
        case "mid.2":
          return { messages: messages.slice(0, 1) };
        default:
          return { messages: messages.slice(3), nextCursor: "mid.4" };
      }
    });
    const run = getCase(tests, "pages backward without repeating the cursor");
    await run();
    repeatCursor = true;
    await expect(run()).rejects.toMatchObject({
      actual: { messages: [{ id: "mid.3" }, { id: "mid.4" }] },
      expected: { messages: [{ id: "mid.2" }, { id: "mid.3" }] },
    });
  });

  it("rejects a forward cursor pointing at the first message", async () => {
    const fetchMessages = vi.fn<Adapter["fetchMessages"]>().mockResolvedValue({
      messages: messages.slice(0, 2),
      nextCursor: "mid.1",
    });
    const tests = await collect(fetchMessages);
    await expect(
      getCase(tests, "pages forward without repeating the cursor")()
    ).rejects.toMatchObject({
      actual: { nextCursor: "mid.1" },
      expected: { nextCursor: "mid.2" },
    });
  });

  it("rejects lexicographic sequence ordering for equal timestamps", async () => {
    const tests = await collect(async () => ({
      messages: [
        createTestMessage("mid.same:10", "second", { threadId }),
        createTestMessage("mid.same:2", "first", { threadId }),
        createTestMessage("mid.later", "third", { threadId }),
      ],
    }));
    await expect(
      getCase(tests, "orders by send time, then numeric message ID sequence")()
    ).rejects.toMatchObject({
      actual: {
        messages: [
          { id: "mid.same:10" },
          { id: "mid.same:2" },
          { id: "mid.later" },
        ],
      },
      expected: {
        messages: [
          { id: "mid.same:2" },
          { id: "mid.same:10" },
          { id: "mid.later" },
        ],
      },
    });
  });

  it("rejects a cache that retains the oldest message because it arrived last", async () => {
    const fetchMessage = vi
      .fn<NonNullable<Adapter["fetchMessage"]>>()
      .mockResolvedValue(messages[0]);
    const tests = await collect(async () => ({ messages: [] }), fetchMessage);
    await expect(
      getCase(tests, "keeps the newest 100 webhook messages per thread")()
    ).rejects.toMatchObject({ actual: { id: "mid.1" }, expected: null });
    expect(fetchMessage).toHaveBeenCalledWith(threadId, "mid.1");
  });
});
