import { createHmac } from "node:crypto";
import { createMockState, mockLogger } from "@chat-adapter/tests";
import { WebClient } from "@slack/web-api";
import { Chat } from "chat";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import appMentions from "../fixtures/app-mentions.json";
import codeAction from "../fixtures/code-channel-action.json";
import {
  createSlackAdapter,
  SlackAdapter,
  type SlackAdapterConfig,
} from "./index";

const SECRET = "test-signing-secret";
const CODE = "C00FAKECODE1";
const THREAD = `slack:${CODE}:`;
const SUMMARY = "1766458030.100000";
const origin = appMentions[0].event;
const mention = { ...origin, channel: CODE };
const followUp = {
  type: "message",
  channel: CODE,
  channel_type: "channel",
  user: origin.user,
  text: "Run the tests",
  ts: "1766458028.100000",
  event_ts: "1766458028.100000",
};
const stop = {
  type: "agent_session_stopped",
  channel: CODE,
  user: origin.user,
  streaming_message_ts: [],
  event_ts: "1766458027.100000",
};

type Event = { event_ts: string; type: string } & Record<string, unknown>;

function signedRequest(event: Event) {
  const body = JSON.stringify({
    ...appMentions[0],
    event,
    event_time: Math.floor(Number(event.event_ts)),
    event_id: `Ev${event.type}${event.event_ts}`,
  });
  return signedBody(body, "application/json");
}

function signedBody(body: string, contentType: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", SECRET)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  return new Request("https://example.com/api/webhooks/slack", {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${signature}`,
    },
    body,
  });
}

function createState() {
  const state = createMockState();
  state.setMax = async (key, value) => {
    const previous = state.cache.get(key);
    if (typeof previous !== "number" || previous < value) {
      state.cache.set(key, value);
    }
  };
  return state;
}

function worker(
  state = createState(),
  config: SlackAdapterConfig = { code: true },
  concurrency: "queue" | "drop" = "drop"
) {
  const slack = createSlackAdapter({
    botToken: "xoxb-test-token",
    botUserId: "U00FAKEBOT01",
    signingSecret: SECRET,
    logger: mockLogger,
    ...config,
  });
  const bot = new Chat({
    concurrency,
    userName: "testbot",
    adapters: { slack },
    state,
    logger: mockLogger,
  });
  onTestFinished(async () => await bot.shutdown());

  async function deliver(event: Event) {
    const pending: Promise<unknown>[] = [];
    const response = await bot.webhooks.slack(signedRequest(event), {
      propagateHandlerErrors: true,
      waitUntil: (task) => pending.push(task),
    });
    if (response.status !== 200) {
      throw new Error(`Slack webhook returned ${response.status}`);
    }
    // Routing may register more work while resolving conversations.info.
    while (pending.length) {
      await Promise.all(pending.splice(0));
    }
  }
  return { bot, deliver, slack, state };
}

function calls(method: string) {
  return vi
    .mocked(WebClient.prototype.apiCall)
    .mock.calls.filter(([name]) => name === method)
    .map(([, args]) => args);
}

describe("Slack Code", () => {
  beforeEach(() => {
    vi.spyOn(WebClient.prototype, "apiCall").mockImplementation(
      async (method, args) => {
        switch (method) {
          case "users.info":
            return { ok: true, user: { id: args?.user, name: "tester" } };
          case "conversations.info":
            return {
              ok: true,
              channel: {
                id: args?.channel,
                properties:
                  args?.channel === CODE
                    ? { record_channel: { record_type: "agent_channel" } }
                    : {},
              },
            };
          case "agents.conversations.create":
            return { ok: true, channel_id: CODE };
          case "conversations.history":
            return { ok: true, messages: [followUp] };
          case "chat.postMessage":
            return { ok: true, channel: args?.channel, ts: SUMMARY };
          case "agents.sessions.setStatus":
          case "agents.sessions.rename":
          case "agents.conversations.archive":
            return { ok: true };
          default:
            throw new Error(`Unexpected Slack method: ${method}`);
        }
      }
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    false,
    true,
  ])("keeps channel mentions threaded without code (agentView: %s)", async (agentView) => {
    const { bot, deliver } = worker(createState(), { agentView });
    const handler = vi.fn();
    bot.onNewMention(handler);
    await deliver(mention);
    expect(handler.mock.calls[0][0].id).toBe(`${THREAD}${mention.ts}`);
    expect(calls("conversations.info")).toHaveLength(0);
  });

  it("opens a subscribed channel from a card using the user's message, not the card or thread root", async () => {
    const { bot, slack, deliver } = worker();
    const handler = vi.fn();
    bot.onSubscribedMessage(handler);
    bot.onAction("open-code-channel", async (event) => {
      const [author, originMessageId] = event.value?.split(":") ?? [];
      expect(event.user.userId).toBe(author);
      const id = await slack.code.openFromAction(event, { originMessageId });
      expect(id).toBe(CODE);
    });
    const body = new URLSearchParams({
      payload: JSON.stringify(codeAction),
    }).toString();
    const tasks: Promise<unknown>[] = [];
    const response = await bot.webhooks.slack(
      signedBody(body, "application/x-www-form-urlencoded"),
      { propagateHandlerErrors: true, waitUntil: (task) => tasks.push(task) }
    );
    expect(response.status).toBe(200);
    await Promise.all(tasks);
    expect(calls("agents.conversations.create")).toMatchObject([
      {
        origin_channel_id: origin.channel,
        origin_message_ts: origin.ts,
        session_id: expect.any(String),
      },
    ]);
    await deliver(followUp);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].id).toBe(THREAD);
  });

  it("links a session to the exact reply and manages it without a thread timestamp", async () => {
    const { bot, deliver, slack } = worker();
    bot.onNewMention(async (thread, message) => {
      expect(await slack.code.from(thread)).toBeNull();
      const session = await slack.code.create({
        origin: message,
        name: "Fix tests",
        sessionId: "job-42",
      });
      expect(session.channelId).toBe(CODE);
      expect(session.thread.id).toBe(THREAD);
      await session.setStatus("processing");
      await session.rename("Tests fixed");
      const summary = await session.post("Done");
      await session.archive({ summaryMessageId: summary.id });
    });
    await deliver({ ...origin, thread_ts: "1766458000.000001" });

    expect(calls("agents.conversations.create")).toMatchObject([
      {
        origin_channel_id: origin.channel,
        origin_message_ts: origin.ts,
        session_id: "job-42",
        name: "Fix tests",
      },
    ]);
    expect(calls("agents.sessions.setStatus")).toMatchObject([
      { channel_id: CODE, status: "processing" },
    ]);
    expect(calls("agents.sessions.rename")).toMatchObject([
      { channel_id: CODE, title: "Tests fixed" },
    ]);
    expect(calls("chat.postMessage")).toMatchObject([
      { channel: CODE, text: "Done" },
    ]);
    expect(calls("agents.conversations.archive")).toMatchObject([
      { channel_id: CODE, summary_message_ts: SUMMARY },
    ]);
    for (const [, args] of vi.mocked(WebClient.prototype.apiCall).mock.calls) {
      expect(args?.thread_ts).toBeUndefined();
    }
  });

  it("uses a stable default session ID and subscribes the created channel across workers", async () => {
    // Retry after losing local state: Slack must receive the same idempotency key.
    const first = worker();
    for (const { bot, deliver, slack } of [worker(), first]) {
      bot.onNewMention(async (_thread, message) => {
        await slack.code.create({ origin: message });
      });
      await deliver(origin);
    }
    const creates = calls("agents.conversations.create");
    expect(creates[0]?.session_id).toEqual(expect.any(String));
    expect(creates[0]?.session_id).toBeTruthy();
    expect(creates[1]?.session_id).toBe(creates[0]?.session_id);
    expect(creates[0]?.is_private).toBeUndefined();

    const second = worker(first.state);
    second.bot.onSubscribedMessage(async (thread) => {
      expect(thread.id).toBe(THREAD);
      const session = await second.slack.code.from(thread);
      await session?.archive();
    });
    await second.deliver(followUp);
    expect(calls("agents.conversations.archive")).toMatchObject([
      { channel_id: CODE },
    ]);
    expect(
      calls("agents.conversations.archive")[0]?.summary_message_ts
    ).toBeUndefined();
    expect(
      calls("conversations.info").some((args) => args?.channel === CODE)
    ).toBe(false);
  });

  it("discovers a Slack-created session once, deduplicates the mention and shares state across workers", async () => {
    const first = worker();
    const routes: string[] = [];
    first.bot.onNewMention(async (thread, message) => {
      routes.push(`mention:${thread.id}`);
      expect(message.threadId).toBe(THREAD);
      expect((await first.slack.code.from(thread))?.channelId).toBe(CODE);
      await thread.setState({ task: "tests" });
    });
    await first.deliver(mention);

    const second = worker(first.state);
    second.bot.onSubscribedMessage(async (thread, message) => {
      routes.push(`subscribed:${thread.id}:${message.id}`);
      expect(await thread.state).toEqual({ task: "tests" });
      expect((await second.slack.code.from(thread))?.channelId).toBe(CODE);
      await thread.post("Running");
    });
    await second.deliver({ ...mention, type: "message" });
    await second.deliver(followUp);
    expect(routes).toEqual([
      `mention:${THREAD}`,
      `subscribed:${THREAD}:${followUp.ts}`,
    ]);
    expect(calls("conversations.info")).toMatchObject([{ channel: CODE }]);
    expect(calls("chat.postMessage")).toMatchObject([
      { channel: CODE, text: "Running" },
    ]);
    expect(calls("chat.postMessage")[0]?.thread_ts).toBeUndefined();
    expect(calls("agents.conversations.create")).toHaveLength(0);
  });

  it("answers explicit replies in their Slack thread", async () => {
    const { bot, deliver } = worker();
    bot.onNewMention(vi.fn());
    bot.onSubscribedMessage(async (thread) => {
      await thread.post("Reply");
      await thread.channel.post("Top level");
    });
    await deliver(mention);
    await deliver({ ...followUp, thread_ts: mention.ts });
    expect(calls("chat.postMessage")).toMatchObject([
      { channel: CODE, thread_ts: mention.ts, text: "Reply" },
      { channel: CODE, text: "Top level" },
    ]);
    expect(calls("chat.postMessage")[1]?.thread_ts).toBeUndefined();
  });

  it("stops the first Slack-created channel turn from a different worker", async () => {
    const first = worker();
    const second = worker(first.state);
    const stopped = vi.fn();
    first.bot.onNewMention(async (thread) => {
      expect(thread.signal.aborted).toBe(false);
      await second.deliver(stop);
      await vi.waitFor(() => expect(thread.signal.aborted).toBe(true));
      stopped();
    });
    await first.deliver(mention);
    expect(stopped).toHaveBeenCalledOnce();
    expect(calls("agents.sessions.setStatus")).toHaveLength(0);
  });

  it("aborts the creating turn but not a newer turn when Slack replays the stop", async () => {
    const { bot, deliver, slack } = worker();
    const aborted: boolean[] = [];
    bot.onNewMention(async (thread, message) => {
      await slack.code.create({ origin: message });
      aborted.push(thread.signal.aborted);
      await deliver(stop);
      aborted.push(thread.signal.aborted);
    });
    bot.onSubscribedMessage(async (thread) => {
      await slack.code.from(thread);
      aborted.push(thread.signal.aborted);
      await deliver(stop);
      aborted.push(thread.signal.aborted);
    });
    await deliver(origin);
    await deliver(followUp);
    expect(aborted).toEqual([false, true, false, false]);
    expect(calls("agents.sessions.setStatus")).not.toContainEqual(
      expect.objectContaining({ status: "active" })
    );
  });

  it("keeps follow-ups routable when Stop beats the create response", async () => {
    const { bot, deliver, slack } = worker();
    const resumed = vi.fn();
    bot.onNewMention(async (_thread, message) => {
      await deliver(stop);
      const session = await slack.code.create({ origin: message });
      await session.post("late");
    });
    bot.onSubscribedMessage(resumed);
    await deliver(origin);
    await deliver(followUp);
    expect(calls("chat.postMessage")).toHaveLength(0);
    expect(resumed).toHaveBeenCalledOnce();
  });

  it("drains the next turn after a stopped handler tries to post", async () => {
    const { bot, deliver, slack } = worker(
      createState(),
      { code: true },
      "queue"
    );
    bot.onNewMention(async (thread) => {
      expect(await slack.code.from(bot.thread(thread.id))).toBeNull();
      await deliver(stop);
      await deliver(followUp);
      await thread.post("late");
    });
    bot.onSubscribedMessage(async (thread) => {
      await thread.post("resumed");
    });
    await deliver(mention);
    expect(calls("chat.postMessage")).toMatchObject([
      { channel: CODE, text: "resumed" },
    ]);
  });

  it("keeps code channel history, edits and deletes on the same ID", async () => {
    const { bot, deliver } = worker();
    const ids: string[] = [];
    bot.onNewMention(async (thread) => {
      await thread.refresh();
      ids.push(...thread.recentMessages.map((message) => message.threadId));
    });
    bot.onMessageUpdated((thread) => {
      ids.push(thread.id);
    });
    bot.onMessageDeleted((event) => {
      ids.push(event.threadId);
    });
    await deliver(mention);
    await deliver({
      ...followUp,
      subtype: "message_changed",
      message: { ...followUp, text: "new" },
      previous_message: followUp,
    });
    await deliver({
      ...followUp,
      subtype: "message_deleted",
      deleted_ts: followUp.ts,
      previous_message: followUp,
      event_ts: "1766458029.100000",
    });
    expect(ids).toEqual([THREAD, THREAD, THREAD]);
    expect(calls("conversations.replies")).toHaveLength(0);
  });

  it("limits thread stops to the reply target, without resetting session status", async () => {
    const { bot, deliver } = worker(createState(), {
      code: true,
      agentView: true,
    });
    const observed: boolean[] = [];
    bot.onNewMention(vi.fn());
    bot.onSubscribedMessage(async (thread) => {
      await thread.startTyping();
      const event_ts = "1766458029.100000";
      await deliver({ ...stop, event_ts, thread_ts: "1766458000.000002" });
      observed.push(thread.signal.aborted);
      await deliver({
        ...stop,
        event_ts: "1766458029.200000",
        thread_ts: mention.ts,
      });
      observed.push(thread.signal.aborted);
      await thread.post("late");
    });
    await deliver(mention);
    await deliver({ ...followUp, thread_ts: mention.ts });
    expect(observed).toEqual([false, true]);
    expect(calls("agents.sessions.setStatus")).toMatchObject([
      { channel_id: CODE, status: "processing" },
    ]);
    expect(calls("agents.sessions.setStatus")[0]?.thread_ts).toBeUndefined();
    expect(calls("chat.postMessage")).toHaveLength(0);
  });

  it("keeps subscriptions and state separate across Socket Mode installations", async () => {
    class SocketAdapter extends SlackAdapter {
      async deliver(team: string, event: Event) {
        const pending: Promise<unknown>[] = [];
        const ack = vi.fn().mockResolvedValue(undefined);
        await this.routeSocketEvent(
          { team_id: team, event },
          "events_api",
          ack,
          {
            propagateHandlerErrors: true,
            waitUntil: (task) => pending.push(task),
          }
        );
        expect(ack).toHaveBeenCalledOnce();
        await Promise.all(pending);
      }
    }
    const slack = new SocketAdapter({
      signingSecret: SECRET,
      code: true,
      logger: mockLogger,
      installationProvider: {
        getInstallation: async (team) => ({
          botUserId: "U00FAKEBOT01",
          botToken: `xoxb-test-${team}`,
        }),
      },
    });
    const bot = new Chat({
      adapters: { slack },
      userName: "testbot",
      state: createState(),
      logger: mockLogger,
    });
    onTestFinished(async () => await bot.shutdown());
    await bot.initialize();
    const ids = new Set<string>();
    bot.onNewMention(async (thread, message) => {
      expect(slack.encodeThreadId(slack.decodeThreadId(thread.id))).toBe(
        thread.id
      );
      ids.add(thread.id);
      expect(await thread.state).toBeNull();
      await thread.setState({ team: message.author.userId });
      await (await slack.code.from(thread))?.setStatus("processing");
    });
    const replied: unknown[] = [];
    bot.onSubscribedMessage(async (thread) => {
      replied.push(await thread.state);
    });
    await slack.deliver("T1", { ...mention, user: "U1" });
    await slack.deliver("T2", { ...followUp, user: "U2" });
    await slack.deliver("T2", { ...mention, user: "U2" });
    await slack.deliver("T1", { ...followUp, user: "U1" });
    expect(ids.size).toBe(2);
    expect(replied).toEqual([{ team: "U1" }]);
    expect(
      calls("agents.sessions.setStatus").map((args) => args?.token)
    ).toEqual(["xoxb-test-T1", "xoxb-test-T2"]);
  });

  it("does not create a nested channel or subscribe an ordinary channel", async () => {
    const { bot, deliver, slack, state } = worker();
    bot.onNewMention(async (_thread, message) => {
      await expect(slack.code.create({ origin: message })).rejects.toThrow(
        "Already in a code channel"
      );
    });
    await deliver(mention);
    await deliver({ ...followUp, channel: origin.channel });
    expect(await state.isSubscribed(`slack:${origin.channel}:`)).toBe(false);
    expect(calls("agents.conversations.create")).toHaveLength(0);
  });
});
