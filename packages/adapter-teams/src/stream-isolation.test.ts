import { createMockLogger, createMockState } from "@chat-adapter/tests";
import { Chat } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTO_SUBMIT_ACTION_ID } from "./cards";
import {
  appId,
  botId,
  StreamTestAdapter,
  sampleQueryLinkInvoke,
  sampleSearchInvoke,
  serviceUrl,
} from "./test-utils";
import type { TeamsLinkUnfurlHandler } from "./types";

const logger = createMockLogger();

/** The documented search payload; the scenario re-homes it in the DM below. */
const searchInvoke = sampleSearchInvoke();

/** The documented link unfurl payload; the scenario re-homes it in the DM below. */
const queryLinkInvoke = sampleQueryLinkInvoke();

/** Fields shared by every activity in one personal chat with the bot. */
const dm = {
  channelData: { tenant: { id: "tenant" } },
  channelId: "msteams",
  conversation: {
    conversationType: "personal",
    id: "a:1-dm",
    tenantId: "tenant",
  },
  from: { aadObjectId: "aad-user-1", id: "29:user-1", name: "Ada" },
  recipient: { id: botId, name: "Bot" },
  serviceUrl,
};

const channelConversationId = "19:channel@thread.tacv2";

async function* chunks(parts: string[]) {
  for (const part of parts) {
    yield part;
  }
}

/** Yields to the event loop so the caller resumes on a later async hop. */
const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function gate() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface Harness {
  adapter: StreamTestAdapter;
  bot: Chat;
  /** The thread whose message is still streaming. */
  dmThreadId: string;
  /** Streams a reply the way a handler would, after an async hop. */
  reply: (post: (stream: AsyncIterable<string>) => Promise<unknown>) => void;
  /** Register the Teams adapter's link-unfurl callback for this scenario. */
  setLinkUnfurl: (handler: TeamsLinkUnfurlHandler) => void;
}

interface Scenario {
  activity: { type: string; [key: string]: unknown };
  name: string;
  register: (harness: Harness) => void;
}

const scenarios: Scenario[] = [
  {
    name: "a feedback button click",
    activity: {
      ...dm,
      id: "invoke-feedback-1",
      name: "message/submitAction",
      replyToId: "1700000000000",
      type: "invoke",
      value: {
        actionName: "feedback",
        actionValue: { reaction: "like", feedback: "" },
      },
    },
    register: ({ bot, reply }) => {
      bot.onAction("message_feedback", (event) => {
        reply((stream) => event.thread?.post(stream) as Promise<unknown>);
      });
    },
  },
  {
    name: "an adaptiveCard/action invoke",
    activity: {
      ...dm,
      id: "invoke-card-1",
      name: "adaptiveCard/action",
      replyToId: "1700000000000",
      type: "invoke",
      value: {
        action: {
          type: "Action.Execute",
          data: { actionId: "approve", value: "yes" },
        },
      },
    },
    register: ({ bot, reply }) => {
      bot.onAction("approve", (event) => {
        reply((stream) => event.thread?.post(stream) as Promise<unknown>);
      });
    },
  },
  {
    name: "an Action.Submit click sent as a message",
    activity: {
      ...dm,
      id: "1700000000002",
      replyToId: "1700000000000",
      type: "message",
      value: { actionId: "approve", value: "yes" },
    },
    register: ({ bot, reply }) => {
      bot.onAction("approve", (event) => {
        reply((stream) => event.thread?.post(stream) as Promise<unknown>);
      });
    },
  },
  {
    name: "an auto-submit fan-out",
    activity: {
      ...dm,
      id: "invoke-card-2",
      name: "adaptiveCard/action",
      replyToId: "1700000000000",
      type: "invoke",
      value: {
        action: {
          type: "Action.Execute",
          data: { actionId: AUTO_SUBMIT_ACTION_ID, plan: "pro" },
        },
      },
    },
    register: ({ bot, reply }) => {
      bot.onAction("plan", (event) => {
        reply((stream) => event.thread?.post(stream) as Promise<unknown>);
      });
    },
  },
  {
    name: "an application/search invoke",
    activity: {
      ...dm,
      id: "invoke-search-1",
      name: searchInvoke.name,
      type: searchInvoke.type,
      value: searchInvoke.value,
    },
    register: ({ adapter, bot, dmThreadId, reply }) => {
      bot.onOptionsLoad(searchInvoke.value.dataset, () => {
        reply((stream) => adapter.stream(dmThreadId, stream));
        return [];
      });
    },
  },
  {
    name: "a composeExtension/queryLink invoke",
    activity: {
      ...dm,
      id: "invoke-query-link-1",
      name: queryLinkInvoke.name,
      type: queryLinkInvoke.type,
      value: queryLinkInvoke.value,
    },
    register: ({ adapter, dmThreadId, reply, setLinkUnfurl }) => {
      setLinkUnfurl(() => {
        reply((stream) => adapter.stream(dmThreadId, stream));
        return undefined;
      });
    },
  },
  {
    name: "a dialog open",
    activity: {
      ...dm,
      id: "invoke-task-fetch-1",
      name: "task/fetch",
      replyToId: "1700000000000",
      type: "invoke",
      value: { data: { actionId: "open_form" } },
    },
    register: ({ bot, reply }) => {
      bot.onAction("open_form", (event) => {
        reply((stream) => event.thread?.post(stream) as Promise<unknown>);
      });
    },
  },
  {
    name: "a dialog submit",
    activity: {
      ...dm,
      id: "invoke-task-submit-1",
      name: "task/submit",
      type: "invoke",
      value: { data: { note: "hello" } },
    },
    register: ({ adapter, bot, dmThreadId, reply }) => {
      bot.onModalSubmit(async () => {
        reply((stream) => adapter.stream(dmThreadId, stream));
        return undefined;
      });
    },
  },
  {
    name: "an added reaction",
    activity: {
      ...dm,
      id: "reaction-1",
      reactionsAdded: [{ type: "like" }],
      replyToId: "1700000000000",
      type: "messageReaction",
    },
    register: ({ bot, reply }) => {
      bot.onReaction((event) => {
        reply((stream) => event.thread.post(stream));
      });
    },
  },
  {
    name: "a removed reaction",
    activity: {
      ...dm,
      id: "reaction-2",
      reactionsRemoved: [{ type: "like" }],
      replyToId: "1700000000000",
      type: "messageReaction",
    },
    register: ({ bot, reply }) => {
      bot.onReaction((event) => {
        reply((stream) => event.thread.post(stream));
      });
    },
  },
  {
    name: "an uninstall",
    activity: {
      ...dm,
      action: "remove",
      id: "installation-remove",
      type: "installationUpdate",
    },
    register: ({ adapter, bot, reply }) => {
      bot.onUninstalled((event) => {
        reply((stream) => adapter.stream(event.channelId ?? "", stream));
      });
    },
  },
  {
    name: "the bot joining a channel",
    activity: {
      channelData: {
        eventType: "teamMemberAdded",
        team: { id: "19:team", aadGroupId: "team-aad" },
        tenant: { id: "tenant" },
      },
      channelId: "msteams",
      conversation: {
        conversationType: "channel",
        id: channelConversationId,
        isGroup: true,
        tenantId: "tenant",
      },
      from: dm.from,
      id: "join-activity",
      membersAdded: [{ id: botId }],
      recipient: { id: botId },
      serviceUrl,
      type: "conversationUpdate",
    },
    register: ({ adapter, bot, dmThreadId, reply }) => {
      bot.onMemberJoinedChannel(() => {
        reply((stream) => adapter.stream(dmThreadId, stream));
      });
    },
  },
];

describe("Teams DM activities while a message is streaming", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setUp(concurrency: "queue" | "concurrent" = "concurrent") {
    const adapter = new StreamTestAdapter({
      appId,
      appPassword: "test",
      logger,
    });
    const send = adapter.stubOutbound();
    const bot = new Chat({
      userName: "test",
      adapters: { teams: adapter },
      state: createMockState(),
      concurrency,
      logger,
    });
    return { adapter, send, bot };
  }

  it("gives only one of two posts in a turn the native streamer", async () => {
    const { adapter, bot, send } = setUp();
    bot.onDirectMessage(async (thread) => {
      await Promise.all([
        thread.post(chunks(["one"])),
        thread.post(chunks(["two"])),
      ]);
    });
    await bot.initialize();
    await adapter.receiveDM("turn");
    expect(adapter.emit.mock.calls).toEqual([["one", "turn"]]);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ text: "two" })
    );
  });

  it.each([
    "text",
    "private",
    "stream",
  ])("finalizes the first stream before the next %s post", async (kind) => {
    const { adapter, bot, send } = setUp();
    bot.onDirectMessage(async (thread, message) => {
      await thread.post(chunks(["first"]));
      if (kind === "private") {
        await thread.postEphemeral(message.author, "second", {
          fallbackToDM: true,
        });
      } else {
        await thread.post(kind === "text" ? "second" : chunks(["second"]));
      }
    });
    await bot.initialize();
    await adapter.receiveDM("turn");
    expect(adapter.emit.mock.calls).toEqual([["first", "turn"]]);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ text: "second" })
    );
    expect(adapter.close).toHaveBeenCalledBefore(send);
  });

  it("sends only the unstreamed suffix when the handler ends mid-stream", async () => {
    const { adapter, bot, send } = setUp();
    const emitted = gate();
    const release = gate();
    const tasks: Promise<unknown>[] = [];
    bot.onDirectMessage(async (thread) => {
      tasks.push(
        thread.post(
          (async function* () {
            yield "first";
            emitted.resolve();
            await release.promise;
            yield "late ";
            yield "reply";
          })()
        )
      );
      await emitted.promise;
    });
    await bot.initialize();
    await adapter.receiveDM("turn");
    release.resolve();
    await Promise.all(tasks);
    expect(adapter.emit.mock.calls).toEqual([["first", "turn"]]);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ text: "late reply" })
    );
  });

  it("buffers detached work without reopening a finished stream", async () => {
    const { adapter, bot, send } = setUp();
    const release = gate();
    const tasks: Promise<unknown>[] = [];
    bot.onDirectMessage((thread) => {
      tasks.push(
        thread.post(
          (async function* () {
            await release.promise;
            yield "slow";
          })()
        )
      );
      tasks.push(release.promise.then(() => thread.post(chunks(["late"]))));
    });
    await bot.initialize();
    await adapter.receiveDM("turn");
    release.resolve();
    await Promise.all(tasks);
    expect(adapter.emit).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    for (const text of ["late", "slow"]) {
      expect(send).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ text })
      );
    }
  });

  it.each([
    "first",
    "second",
  ] as const)("keeps both same-DM streams when %s finishes first", async (winner) => {
    const { adapter, bot, send } = setUp();
    const parked = { first: gate(), second: gate() };
    const release = { first: gate(), second: gate() };
    bot.onDirectMessage(async (thread, message) => {
      const key = message.id === "first" ? "first" : "second";
      parked[key].resolve();
      await release[key].promise;
      await thread.post(chunks([`answer ${key}`]));
    });
    await bot.initialize();
    const first = adapter.receiveDM("first");
    await parked.first.promise;
    const second = adapter.receiveDM("second");
    await parked.second.promise;
    const loser = winner === "first" ? "second" : "first";
    const turns = { first, second };
    for (const key of [winner, loser] as const) {
      release[key].resolve();
      await turns[key];
    }
    expect(adapter.emit.mock.calls).toEqual([
      [`answer ${winner}`, winner],
      [`answer ${loser}`, loser],
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it("buffers a queued reply instead of appending it to the lock holder's stream", async () => {
    const { adapter, bot, send } = setUp("queue");
    const open = vi
      .spyOn(adapter, "openDM")
      .mockRejectedValue(new Error("unexpected DM lookup"));
    const parked = gate();
    const release = gate();
    bot.onDirectMessage(async (thread, message) => {
      parked.resolve();
      await release.promise;
      await thread.post(chunks([message.id]));
      if (message.id === "second") {
        await thread.postEphemeral(message.author, "same user", {
          fallbackToDM: true,
        });
      }
    });
    await bot.initialize();
    const first = adapter.receiveDM("first");
    await parked.promise;
    await adapter.receiveDM("second");
    release.resolve();
    await first;
    expect(adapter.emit.mock.calls).toEqual([["first", "first"]]);
    expect(adapter.close).toHaveBeenNthCalledWith(2, "first");
    expect(adapter.close.mock.invocationCallOrder[1]).toBeLessThan(
      send.mock.invocationCallOrder[0]
    );
    expect(open).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ conversationId: dm.conversation.id }),
      expect.objectContaining({ text: "second" })
    );
    expect(send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ conversationId: dm.conversation.id }),
      expect.objectContaining({ text: "same user" })
    );
  });

  it.each(
    scenarios
  )("posts a stream from $name as its own message instead of into the message's streamer", async ({
    activity,
    register,
  }) => {
    let linkUnfurlHandler: TeamsLinkUnfurlHandler | undefined;
    const adapter = new StreamTestAdapter({
      appId,
      appPassword: "test",
      logger,
      onLinkUnfurl: (event) => linkUnfurlHandler?.(event),
    });
    const tasks: Promise<unknown>[] = [];
    adapter.stubWebhookOptions({ waitUntil: (task) => tasks.push(task) });
    const send = adapter.stubOutbound();
    vi.spyOn(adapter, "getUser").mockResolvedValue(null);
    const bot = new Chat({
      userName: "test",
      adapters: { teams: adapter },
      state: createMockState(),
      logger,
    });
    const { dmThreadId, emit } = adapter;

    const originalParked = gate();
    const originalReleased = gate();
    bot.onDirectMessage(async (thread) => {
      originalParked.resolve();
      await originalReleased.promise;
      await thread.post(chunks(["original ", "reply"]));
    });
    await bot.initialize();

    const original = adapter.receive({
      ...dm,
      id: "1700000000001",
      text: "hello",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "message",
    });
    await originalParked.promise;

    const replies: Promise<unknown>[] = [];
    register({
      adapter,
      bot,
      dmThreadId,
      reply: (post) => {
        replies.push(
          (async () => {
            await nextTurn();
            await post(chunks(["side ", "reply"]));
          })()
        );
      },
      setLinkUnfurl: (handler) => {
        linkUnfurlHandler = handler;
      },
    });

    await adapter.receive(activity);
    await Promise.all(replies);

    expect(emit).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ conversationId: dm.conversation.id }),
      expect.objectContaining({ text: "side reply" })
    );

    originalReleased.resolve();
    await original;
    await Promise.all(tasks);

    expect(emit.mock.calls).toEqual([
      ["original ", "1700000000001"],
      ["reply", "1700000000001"],
    ]);
    expect(send).toHaveBeenCalledOnce();
  });
});
