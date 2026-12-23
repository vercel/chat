import { asSchema } from "ai";
import { describe, expect, it, vi } from "vitest";
import { Chat } from "../chat";
import {
  createMockAdapter,
  createMockState,
  mockLogger,
} from "../mock-adapter";
import { createSkipReply, listChatTools } from "./index";
import { createSkipReply as createTanStackSkipReply } from "./tanstack";

const execution = { toolCallId: "skip", messages: [], context: undefined };

async function conversation() {
  const slack = createMockAdapter("slack");
  const state = createMockState();
  const chat = new Chat({
    userName: "test",
    adapters: { slack },
    state,
    logger: mockLogger,
  });
  await chat.initialize();
  return { slack, thread: chat.thread("slack:C123:1") };
}

describe("createSkipReply", () => {
  it("marks only the calling turn and stops only after execution", async () => {
    const a = createSkipReply();
    const b = createSkipReply();
    const { slack, thread } = await conversation();
    expect(a.stopWhen()).toBe(false);
    const delivery = a.post(
      thread,
      Promise.resolve().then(async () => {
        await expect(a.tool.execute?.({}, execution)).resolves.toEqual({
          skipped: true,
        });
        return { text: "draft before the tool ran" };
      })
    );
    await expect(delivery).resolves.toBeNull();
    expect(a.skipped).toBe(true);
    expect(a.stopWhen()).toBe(true);
    expect(b.skipped).toBe(false);
    expect(b.stopWhen()).toBe(false);
    const sent = await b.post(thread, { text: "**ready**" });
    expect(sent?.id).toBe("msg-1");
    expect(slack.postMessage).toHaveBeenCalledExactlyOnceWith(thread.id, {
      markdown: "**ready**",
      aiGenerated: true,
    });
  });

  it("composes with TanStack middleware and repeated calls stay silent", async () => {
    const reply = createTanStackSkipReply();
    const { slack, thread } = await conversation();
    expect(reply.middleware.onShouldContinue()).toBe(true);
    for (let i = 0; i < 2; i++) {
      await expect(reply.tool.execute({})).resolves.toEqual({ skipped: true });
      expect(reply.middleware.onShouldContinue()).toBe(false);
    }
    await expect(reply.post(thread, "don't send")).resolves.toBeNull();
    expect(reply.skipped).toBe(true);
    expect(slack.postMessage).not.toHaveBeenCalled();
  });

  it("doesn't send empty or cancelled replies and propagates failures", async () => {
    const { slack, thread } = await conversation();
    const reply = createSkipReply();
    const controller = new AbortController();
    const cancelled = {
      signal: controller.signal,
      post: thread.post.bind(thread),
    };
    const pending = reply.post(cancelled, Promise.resolve("too late"));
    controller.abort();
    await expect(pending).resolves.toBeNull();
    await expect(reply.post(thread, " \n  ")).resolves.toBeNull();
    await expect(
      reply.post(thread, Promise.reject(new Error("model error")))
    ).rejects.toThrow("model error");
    expect(reply.skipped).toBe(false);
    vi.mocked(slack.postMessage).mockRejectedValueOnce(
      new Error("delivery failed")
    );
    await expect(reply.post(thread, "ready")).rejects.toThrow(
      "delivery failed"
    );
    expect(slack.postMessage).toHaveBeenCalledExactlyOnceWith(thread.id, {
      markdown: "ready",
      aiGenerated: true,
    });
  });

  it("preserves the text of a completed TanStack run", async () => {
    const reply = createTanStackSkipReply();
    const { slack, thread } = await conversation();
    const result = Promise.resolve({ text: "  Final answer  ", chunks: [] });
    const sent = await reply.post(thread, result);
    expect(sent?.id).toBe("msg-1");
    expect(slack.postMessage).toHaveBeenCalledExactlyOnceWith(thread.id, {
      markdown: "  Final answer  ",
      aiGenerated: true,
    });
  });

  it("accepts only an empty tool input and stays outside the preset catalog", async () => {
    const reply = createSkipReply();
    const schema = asSchema(reply.tool.inputSchema);
    expect((await schema.validate?.({}))?.success).toBe(true);
    expect((await schema.validate?.({ threadId: "wrong" }))?.success).toBe(
      false
    );
    expect(reply.skipped).toBe(false);
    expect(listChatTools().map((t) => t.name)).not.toContain("skipReply");
  });
});
