import { describe, expect, it, vi } from "vitest";
import { Chat, mentionsBot } from "./index";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
  mockLogger,
} from "./mock-adapter";
import type { DirectMessageHandler, MessageFilter } from "./types";

const HELP = /help/i;
const THREAD = "slack:C123:1234.5678";
const DM = "slack:D123:1234.5678";

async function setup() {
  const slack = createMockAdapter();
  const state = createMockState();
  const chat = new Chat({
    adapters: { slack },
    concurrency: "queue",
    logger: mockLogger,
    state,
    userName: "testbot",
  });
  await chat.initialize();
  const send = (threadId: string, text: string, id = "msg") =>
    chat.handleIncomingMessage(
      slack,
      threadId,
      createTestMessage(id, text, { threadId })
    );
  return { chat, send, slack, state };
}

describe("message filters", () => {
  it.each([
    { isMention: true, expected: ["current", "latest"] },
    { isMention: false, expected: ["current"] },
  ])("filters subscribed turns with a skipped isMention: $isMention", async ({
    isMention,
    expected,
  }) => {
    const { chat, send, slack, state } = await setup();
    await state.subscribe(THREAD);
    const all: string[] = [];
    const matched: string[] = [];
    chat.onSubscribedMessage((_thread, message) => {
      all.push(message.id);
    });
    chat.onSubscribedMessage({ filter: mentionsBot }, (_thread, message) => {
      matched.push(message.id);
    });

    await send(THREAD, "Hey @slack-bot", "current");
    await chat.handleIncomingMessage(
      slack,
      THREAD,
      createTestMessage("quoted", "Hey @slack-bot", { isMention: false })
    );
    await state.acquireLock(THREAD, 30_000);
    await send(THREAD, "first", "1");
    await chat.handleIncomingMessage(
      slack,
      THREAD,
      createTestMessage("2", "@slack-bot", { isMention })
    );
    await send(THREAD, "please help", "latest");
    await state.forceReleaseLock(THREAD);
    await send(THREAD, "trigger drain", "trigger");

    expect(all).toEqual(["current", "quoted", "trigger", "latest"]);
    expect(matched).toEqual(expected);
  });

  it("awaits filters and handlers in registration order and skips only the rejected handler", async () => {
    const { chat, send } = await setup();
    const calls: string[] = [];
    const skipped = vi.fn();
    chat.onNewMessage(HELP, async () => {
      await Promise.resolve();
      calls.push("pattern");
    });
    chat.onNewMessage(
      {
        filter: async () => {
          await Promise.resolve();
          calls.push("skip");
          return false;
        },
      },
      skipped
    );
    chat.onNewMessage(
      {
        filter: (thread, message) => {
          calls.push("accept");
          return thread.id === THREAD && message.text === "help";
        },
      },
      () => {
        calls.push("filtered");
      }
    );
    chat.onNewMessage(() => {
      calls.push("unfiltered");
    });

    await send(THREAD, "help");

    expect(skipped).not.toHaveBeenCalled();
    expect(calls).toEqual([
      "pattern",
      "skip",
      "accept",
      "filtered",
      "unfiltered",
    ]);
  });

  it.each([
    { route: "direct", threadId: DM, subscribed: true },
    { route: "subscribed", threadId: THREAD, subscribed: true },
    { route: "mention", threadId: THREAD, subscribed: false },
  ] as const)("reports whether any $route handler ran without falling through", async ({
    route,
    threadId,
    subscribed,
  }) => {
    const { chat, send, slack, state } = await setup();
    if (subscribed) {
      await state.subscribe(threadId);
    }
    const filters = {
      direct: vi.fn(() => false),
      subscribed: vi.fn(() => false),
      mention: vi.fn(() => false),
      message: vi.fn(() => false),
    };
    const handler = vi.fn();
    chat.onDirectMessage({ filter: filters.direct }, handler);
    chat.onSubscribedMessage({ filter: filters.subscribed }, handler);
    chat.onNewMention({ filter: filters.mention }, handler);
    chat.onNewMessage({ filter: filters.message }, handler);
    const matched = vi.fn<(handled: boolean) => void>();
    slack.runMessageTurn = async (_thread, _message, _hasMention, dispatch) => {
      const result = await dispatch();
      matched(result);
      return result;
    };

    await send(threadId, "Hey @slack-bot");

    for (const [name, filter] of Object.entries(filters)) {
      expect(filter).toHaveBeenCalledTimes(name === route ? 1 : 0);
    }
    expect(handler).not.toHaveBeenCalled();
    expect(matched).toHaveBeenCalledExactlyOnceWith(false);

    // The first handler accepts the next message. A later rejection must not
    // clear its result or trigger another route.
    filters[route].mockReturnValueOnce(true);
    const rejected = vi.fn();
    const reject = { filter: vi.fn(() => false) };
    chat.onDirectMessage(reject, rejected);
    chat.onSubscribedMessage(reject, rejected);
    chat.onNewMention(reject, rejected);
    await send(threadId, "Hey @slack-bot again", "second");
    expect(handler).toHaveBeenCalledOnce();
    expect(reject.filter).toHaveBeenCalledOnce();
    expect(rejected).not.toHaveBeenCalled();
    expect(matched.mock.calls).toEqual([[false], [true]]);
    expect(await state.isSubscribed(threadId)).toBe(subscribed);
  });

  it("passes queued context to a DM filter and keeps the channel before context in the handler", async () => {
    const { chat, send, state } = await setup();
    const filter = vi.fn<MessageFilter>(
      async (_thread, _message, context) =>
        context?.skipped[0]?.text === "first"
    );
    const handler = vi.fn<DirectMessageHandler>();
    chat.onDirectMessage({ filter }, handler);
    await state.acquireLock(DM, 30_000);
    await send(DM, "first", "1");
    await send(DM, "latest", "2");
    await state.forceReleaseLock(DM);
    await send(DM, "trigger drain", "3");

    expect(filter).toHaveBeenCalledTimes(2);
    const [thread, message, context] = filter.mock.calls[1];
    expect(message.text).toBe("latest");
    expect(context?.totalSinceLastHandler).toBe(2);
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      thread,
      message,
      thread.channel,
      context
    );
  });

  it("propagates filter errors without invoking the handler", async () => {
    const { chat, send } = await setup();
    const error = new Error("filter failed");
    const handler = vi.fn();
    chat.onNewMention({ filter: () => Promise.reject(error) }, handler);
    await expect(send(THREAD, "Hey @slack-bot")).rejects.toBe(error);
    expect(handler).not.toHaveBeenCalled();
  });
});
