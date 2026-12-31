import { Chat } from "chat";
import { describe, expect, it } from "vitest";
import { collectContractTests, getCase } from "./contract-harness";
import { createMockAdapter, createMockState, mockLogger } from "./factories";
import type { UnsupportedMessageContractDescriptor } from "./message-contract";

const threadId = "fake:C1:T1";

describe("messageLifecycleContract", () => {
  it("detects a delete that removes an unrelated reply", async () => {
    const messages = new Map<string, string>();
    const fake = createMockAdapter("fake", {
      postMessage: async (thread, content) => {
        const id = String(messages.size + 1);
        messages.set(id, String(content));
        return { id, threadId: thread, raw: {} };
      },
      editMessage: async (thread, id, content) => {
        messages.set(id, String(content));
        return { id, threadId: thread, raw: {} };
      },
      deleteMessage: async () => messages.clear(),
    });
    const chat = new Chat({
      adapters: { fake },
      state: createMockState(),
      userName: "bot",
      logger: mockLogger,
    });
    await chat.initialize();
    try {
      const tests = await collectContractTests(
        () => import("./message-contract"),
        ({ messageLifecycleContract }) =>
          messageLifecycleContract({
            name: "fake",
            thread: () => chat.thread(threadId),
            read: () => Array.from(messages, ([id, text]) => ({ id, text })),
          })
      );
      await expect(
        getCase(tests, "posts, edits, and deletes only the targeted reply")()
      ).rejects.toMatchObject({
        actual: [],
        expected: [{ id: "2", text: "keep" }],
      });
    } finally {
      await chat.shutdown();
    }
  });
});

describe("unsupportedMessageContract", () => {
  const adapter = createMockAdapter("fake");
  function collect(reasons: UnsupportedMessageContractDescriptor["reasons"]) {
    return collectContractTests(
      () => import("./message-contract"),
      ({ unsupportedMessageContract }) =>
        unsupportedMessageContract({
          name: "fake",
          threadId,
          messageId: "m1",
          createAdapter: () => adapter,
          error: TypeError,
          reasons,
        })
    );
  }

  it("rejects a descriptor that would run no assertions", async () => {
    await expect(collect({})).rejects.toThrow("supply a rejection reason");
  });

  it("distinguishes unsupported operations from unrelated errors and silent success", async () => {
    const tests = await collect({ deleteMessage: "cannot delete" });
    const run = getCase(tests, "rejects deleteMessage");
    adapter.deleteMessage = async () => {
      throw new TypeError("cannot delete");
    };
    await run();
    adapter.deleteMessage = async () => {
      throw new TypeError("invalid thread");
    };
    await expect(run()).rejects.toThrow("invalid thread");
    adapter.deleteMessage = async () => {
      throw new RangeError("cannot delete");
    };
    await expect(run()).rejects.toThrow("TypeError");
    adapter.deleteMessage = async () => undefined;
    await expect(run()).rejects.toThrow("resolved");
  });
});
