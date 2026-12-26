import { createHmac } from "node:crypto";
import { AdapterRateLimitError } from "@chat-adapter/shared";
import { createMockState, mockLogger } from "@chat-adapter/tests";
import { WebClient } from "@slack/web-api";
import { Chat, type ChatConfig } from "chat";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import appMentions from "../fixtures/app-mentions.fixture.json";
import codeAction from "../fixtures/code-channel-action.json";
import sessionEvents from "../fixtures/code-channel-session-events.json";
import {
  createSlackAdapter,
  SlackAdapter,
  type SlackAdapterConfig,
} from "./index";

const SECRET = "test-signing-secret";
const CODE = "C00FAKECODE1";
const THREAD = `slack:${CODE}:`;
const SUMMARY = "1766458030.100000";
const envelope = appMentions.cases.find(({ name }) => name === "direct-mention")
  ?.input.body;
if (!envelope) {
  throw new Error("Missing direct-mention fixture");
}
const origin = envelope.event;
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
const stop = sessionEvents.stopped.event;
const STREAM = "1766458032.100000";
const ANY_TEXT = /./;
const TEAM = envelope.team_id;

type Event = { event_ts: string; type: string } & Record<string, unknown>;
type SlackArgs = Record<string, unknown> | undefined;

/** Responses a test adds for Slack methods the default mock rejects. */
const responses = new Map<string, (args: SlackArgs) => unknown>();

function respond(method: string, response: (args: SlackArgs) => unknown) {
  responses.set(method, response);
}

function respondToStreams() {
  for (const method of ["chat.startStream", "chat.stopStream"]) {
    respond(method, (args) => ({
      ok: true,
      channel: args?.channel,
      ts: STREAM,
    }));
  }
}

function platformError(error: string) {
  return Object.assign(new Error(error), {
    code: "slack_webapi_platform_error",
    data: { error },
  });
}

const rateLimited = () => platformError("ratelimited");

async function* text(...chunks: string[]) {
  yield* chunks;
}

/**
 * Fake timers for routing waits. Returns a way to wait for a condition on
 * real macrotasks, so each delivery reaches its next wait before time moves.
 */
function fakeRoutingTimers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  // waitUntil advances fake time by its polling interval on each check.
  return (condition: () => boolean) => vi.waitUntil(condition, { interval: 0 });
}

function signedRequest(event: Event) {
  const body = JSON.stringify({
    ...envelope,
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
  concurrency: "queue" | "drop" = "drop",
  chatConfig: Partial<ChatConfig> = {}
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
    ...chatConfig,
  });
  onTestFinished(async () => await bot.shutdown());

  async function send(request: Request) {
    const pending: Promise<unknown>[] = [];
    const response = await bot.webhooks.slack(request, {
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
  const deliver = (event: Event) => send(signedRequest(event));
  /** Deliver a recorded Events API payload as it is. */
  const deliverPayload = (payload: unknown) =>
    send(signedBody(JSON.stringify(payload), "application/json"));
  const deliverAction = (payload: unknown) =>
    send(
      signedBody(
        new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
        "application/x-www-form-urlencoded"
      )
    );
  return { bot, deliver, deliverAction, deliverPayload, slack, state };
}

function installations() {
  class SocketAdapter extends SlackAdapter {
    async deliver(team: string, event: Event) {
      const pending: Promise<unknown>[] = [];
      const ack = vi.fn().mockResolvedValue(undefined);
      await this.routeSocketEvent({ team_id: team, event }, "events_api", ack, {
        propagateHandlerErrors: true,
        waitUntil: (task) => pending.push(task),
      });
      if (ack.mock.calls.length !== 1) {
        throw new Error("Expected one acknowledgement for the socket event");
      }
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
  return { bot, slack };
}

function calls(method: string) {
  return vi
    .mocked(WebClient.prototype.apiCall)
    .mock.calls.filter(([name]) => name === method)
    .map(([, args]) => args);
}

describe("Slack Code", () => {
  beforeEach(() => {
    // The shared logger keeps its calls across tests.
    vi.clearAllMocks();
    responses.clear();
    vi.spyOn(WebClient.prototype, "apiCall").mockImplementation(
      async (method, args) => {
        const response = responses.get(method);
        if (response) {
          return response(args) as Awaited<ReturnType<WebClient["apiCall"]>>;
        }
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
    const { bot, slack, deliver, deliverAction } = worker();
    const handler = vi.fn();
    bot.onSubscribedMessage(handler);
    bot.onAction("open-code-channel", async (event) => {
      const [author, originMessageId] = event.value?.split(":") ?? [];
      expect(event.user.userId).toBe(author);
      const id = await slack.code.openFromAction(event, { originMessageId });
      expect(id).toBe(CODE);
    });
    await deliverAction(codeAction);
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

  it("scopes context and views to the created channel and exposes the same views to its buttons", async () => {
    const { bot, deliver, deliverAction, slack } = worker();
    const properties = "agents.conversations.setProperties";
    const setView = "agents.conversations.setView";
    const list = "agents.conversations.listViews";
    const remove = "agents.conversations.removeView";
    const diff = { view_id: "code", type: "diff", content_version: 1 };
    respond(properties, () => ({ ok: true }));
    respond(setView, () => ({ ok: true, ...diff }));
    respond(list, () => ({
      ok: true,
      session_views: [{ ...diff, date_added: 123 }],
    }));
    respond(remove, () => ({ ok: true, view_id: "code" }));
    bot.onNewMention(async (_thread, message) => {
      const session = await slack.code.create({ origin: message });
      await session.setContext([{ key: "repo", label: "acme/web" }]);
      await session.setPrStatus("open");
      await session.setView({
        type: "diff",
        diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
      });
    });
    const seen: boolean[] = [];
    bot.onAction(async (event) => {
      const views = await slack.code.viewsFromAction(event);
      seen.push(Boolean(views));
      if (!views) {
        return;
      }
      const [view] = await views.listViews();
      await views.removeView({ viewId: view.viewId });
    });
    await deliver(origin);
    await deliverAction(codeAction);
    await deliverAction({
      ...codeAction,
      channel: { id: CODE },
      container: { ...codeAction.container, channel_id: CODE },
    });
    expect(seen).toEqual([false, true]);
    expect(calls(properties)).toHaveLength(2);
    expect(calls(remove)).toMatchObject([{ view_id: "code" }]);
    for (const method of [properties, setView, list, remove]) {
      expect(calls(method).length).toBeGreaterThan(0);
      for (const args of calls(method)) {
        expect(args).toMatchObject({
          channel_id: CODE,
          token: "xoxb-test-token",
        });
        expect(args).not.toHaveProperty("thread_ts");
      }
    }
  });

  it.each([
    false,
    true,
  ])("returns no views for a click from another Slack adapter (code: %s)", async (code) => {
    const { bot, deliver, deliverAction, slack } = worker();
    const other = createSlackAdapter({
      botToken: "xoxb-other-token",
      botUserId: "U00FAKEBOT02",
      signingSecret: SECRET,
      logger: mockLogger,
      code,
    });
    bot.onNewMention(vi.fn());
    const outcomes: unknown[] = [];
    bot.onAction(async (event) => {
      const foreign = { ...event, adapter: other };
      outcomes.push(
        Boolean(await slack.code.viewsFromAction(event)),
        await slack.code.viewsFromAction(foreign),
        await slack.code
          .openFromAction(foreign, { originMessageId: origin.ts })
          .catch((error) => error.message)
      );
    });
    // The mention makes the channel a known session, so only the adapter differs.
    await deliver(mention);
    await deliverAction({
      ...codeAction,
      channel: { id: CODE },
      container: { ...codeAction.container, channel_id: CODE },
    });
    expect(outcomes).toEqual([
      true,
      null,
      "Expected a Slack message action and its origin message ID",
    ]);
    expect(calls("agents.conversations.create")).toHaveLength(0);
  });

  it("keeps a button's views working while the channel's message turn is stopped", async () => {
    const { bot, deliver, deliverAction, slack } = worker();
    const list = "agents.conversations.listViews";
    respond(list, () => ({ ok: true, session_views: [] }));
    const outcomes: unknown[] = [];
    let entered!: () => void;
    let release!: () => void;
    const inTurn = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    bot.onNewMention(async (thread) => {
      const session = await slack.code.from(thread);
      entered();
      await gate;
      outcomes.push(
        thread.signal.aborted,
        await session?.listViews().catch((error) => error.name)
      );
    });
    bot.onAction(async (event) => {
      const views = await slack.code.viewsFromAction(event);
      outcomes.push(await views?.listViews());
    });
    const turn = deliver(mention);
    await inTurn;
    await deliver(stop);
    await deliverAction({
      ...codeAction,
      channel: { id: CODE },
      container: { ...codeAction.container, channel_id: CODE },
    });
    release();
    await turn;
    expect(outcomes).toEqual([[], true, "AbortError"]);
    expect(calls(list)).toHaveLength(1);
  });

  it("sends the fallback diff when Slack rejects PR tabs, and none when Slack rate limits the PR", async () => {
    const { bot, deliver, slack } = worker();
    const method = "agents.conversations.setView";
    let rejection = "invalid_view_type";
    respond(method, (args) => {
      if (args?.type === "pull_request") {
        throw platformError(rejection);
      }
      return { ok: true, view_id: "code", type: "diff", content_version: 1 };
    });
    const outcomes: unknown[] = [];
    bot.onNewMention(async (thread) => {
      const session = await slack.code.from(thread);
      if (!session) {
        throw new Error("Expected a session");
      }
      const view = {
        type: "pull_request",
        key: "repo#1",
        prUrl: "https://github.com/acme/web/pull/1",
        fallbackDiff: { diff: "changes" },
      } as const;
      outcomes.push(await session.setView(view));
      rejection = "ratelimited";
      outcomes.push(await session.setView(view).catch((error) => error));
    });
    await deliver(mention);
    expect(outcomes[0]).toEqual({
      type: "diff",
      viewId: "code",
      contentVersion: 1,
      fallbackReason: "invalid_view_type",
      warnings: [],
    });
    expect(outcomes[1]).toBeInstanceOf(AdapterRateLimitError);
    expect(calls(method)).toMatchObject([
      { type: "pull_request", channel_id: CODE },
      { type: "diff", content: "changes", channel_id: CODE },
      { type: "pull_request", channel_id: CODE },
    ]);
  });

  it("does not send a fallback if Stop arrives while the PR tab is saving", async () => {
    const { bot, deliver, slack } = worker();
    const method = "agents.conversations.setView";
    respond(method, async () => {
      await deliver(stop);
      return {
        ok: true,
        view_id: "CtPR",
        type: "pull_request",
        content_version: 1,
        warning: "github_not_connected",
      };
    });
    let failure: unknown;
    bot.onNewMention(async (thread) => {
      const session = await slack.code.from(thread);
      if (!session) {
        throw new Error("Expected a session");
      }
      failure = await session
        .setView({
          type: "pull_request",
          key: "repo#1",
          prUrl: "https://github.com/acme/web/pull/1",
          fallbackDiff: { diff: "changes" },
        })
        .catch((error) => error);
    });
    await deliver(mention);
    expect(failure).toMatchObject({ name: "AbortError" });
    expect(calls(method)).toHaveLength(1);
  });

  it("sends view calls with each installation's token", async () => {
    const { bot, slack } = installations();
    const method = "agents.conversations.listViews";
    respond(method, () => ({ ok: true, session_views: [] }));
    bot.onNewMention(async (thread) => {
      const session = await slack.code.from(thread);
      await session?.listViews();
    });
    await bot.initialize();
    await Promise.all([
      slack.deliver("T1", mention),
      slack.deliver("T2", mention),
    ]);
    expect(
      calls(method)
        .map((args) => args?.token)
        .sort()
    ).toEqual(["xoxb-test-T1", "xoxb-test-T2"]);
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
    // Archiving ends the session: no subscription and no cached channel type.
    expect(await first.state.isSubscribed(THREAD)).toBe(false);
    expect(first.state.cache.has(`slack:code:${THREAD}`)).toBe(false);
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
    const { bot, slack } = installations();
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

  it("looks the channel up for either delivery of a message that references a user", async () => {
    const { bot, deliver } = worker();
    const ids: string[] = [];
    bot.onNewMention((thread) => {
      ids.push(thread.id);
    });
    bot.onNewMessage(ANY_TEXT, (thread) => {
      ids.push(thread.id);
    });
    const plain = { ...followUp, ts: "1766458025.100000" };
    await deliver(plain);
    expect(calls("conversations.info")).toHaveLength(0);

    // A message that names some other user still looks the channel up,
    // because Slack may send an app_mention for it.
    const other = { ...followUp, text: "<@U00FAKEUSER9> look at this" };
    await deliver(other);
    expect(ids).toEqual([`${THREAD}${plain.ts}`, THREAD]);
    expect(calls("conversations.info")).toMatchObject([{ channel: CODE }]);
  });

  it.each([
    ["message", "app_mention"],
    ["app_mention", "message"],
  ])("starts the session from a mention under an unknown bot ID when %s arrives first", async (...order) => {
    const { bot, deliver } = worker();
    const routes: string[] = [];
    bot.onNewMention((thread, message) => {
      routes.push(`mention ${thread.id} ${message.id}`);
    });
    bot.onSubscribedMessage((thread, message) => {
      routes.push(`subscribed ${thread.id} ${message.id}`);
    });
    // Enterprise Grid can name a U bot by its W ID. Only app_mention shows
    // that the message is a mention.
    const grid = { ...mention, text: "<@W00FAKEGRID1> start", blocks: [] };
    for (const type of order) {
      await deliver({ ...grid, type, channel_type: "channel" });
    }
    // Slack retries either delivery without a second turn. The message
    // delivery can carry a subtype, as it does with an attached file.
    await deliver({
      ...grid,
      type: "message",
      subtype: "file_share",
      channel_type: "channel",
    });
    await deliver({ ...grid, type: "message", channel_type: "channel" });
    await deliver({ ...grid, channel_type: "channel" });
    await deliver(followUp);
    // Once the session is subscribed, both deliveries of a later mention
    // reach the same handler, and it runs once.
    const later = "1766458029.500000";
    for (const type of order) {
      await deliver({
        ...grid,
        type,
        channel_type: "channel",
        ts: later,
        event_ts: later,
      });
    }
    expect(routes).toEqual([
      `mention ${THREAD} ${mention.ts}`,
      `subscribed ${THREAD} ${followUp.ts}`,
      `subscribed ${THREAD} ${later}`,
    ]);
  });

  it("runs a text pattern handler and the mention handler when the message delivery of an unknown-ID mention arrives first", async () => {
    const { bot, deliver } = worker();
    const routes: string[] = [];
    bot.onNewMessage(ANY_TEXT, (thread) => {
      routes.push(`pattern ${thread.id}`);
    });
    bot.onNewMention((thread) => {
      routes.push(`mention ${thread.id}`);
    });
    const grid = { ...mention, text: "<@W00FAKEGRID1> start", blocks: [] };
    await deliver({ ...grid, type: "message", channel_type: "channel" });
    await deliver({ ...grid, channel_type: "channel" });
    expect(routes).toEqual([`pattern ${THREAD}`, `mention ${THREAD}`]);
  });

  it("lets quick messages debounce into one turn", async () => {
    const { bot, deliver } = worker(createState(), { code: true }, "drop", {
      concurrency: { strategy: "debounce", debounceMs: 1200 },
    });
    const turns: string[][] = [];
    bot.onNewMention(vi.fn());
    bot.onSubscribedMessage((_thread, message, context) => {
      turns.push([
        ...(context?.skipped ?? []).map((skipped) => skipped.id),
        message.id,
      ]);
    });
    await deliver(mention);
    const handed = vi.spyOn(bot, "processMessage");
    const second = "1766458028.500000";
    const first = deliver(followUp);
    // The first message is with Chat, waiting out the debounce window.
    await vi.waitFor(() => expect(handed).toHaveBeenCalledOnce());
    const next = deliver({ ...followUp, ts: second, event_ts: second });
    await Promise.all([first, next]);
    // One turn for both. Holding the second message until the first turn
    // started would run it on its own after the debounce window.
    expect(turns).toEqual([[followUp.ts, second]]);
  });

  it("hands a later message to Chat while the turn before it is still running", async () => {
    const { bot, deliver } = worker(createState(), { code: true }, "queue");
    let finish!: () => void;
    const working = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const routes: string[] = [];
    bot.onNewMention(async (_thread, message) => {
      routes.push(`mention ${message.id}`);
      await working;
    });
    bot.onSubscribedMessage((_thread, message) => {
      routes.push(`subscribed ${message.id}`);
    });
    const handed = vi.spyOn(bot, "processMessage");
    const until = fakeRoutingTimers();
    const first = deliver(mention);
    await until(() => routes.length === 1);
    const second = deliver(followUp);
    // Chat queues the follow-up behind the running turn. No time passes
    // here: the start of the turn releases it, not a timer or the turn's end.
    await until(() => handed.mock.calls.length === 2);
    expect(handed).toHaveBeenCalledTimes(2);
    expect(routes).toEqual([`mention ${mention.ts}`]);
    finish();
    await Promise.all([first, second]);
    expect(routes).toEqual([
      `mention ${mention.ts}`,
      `subscribed ${followUp.ts}`,
    ]);
  });

  it("routes a follow-up after the mention it follows while the mention is still being parsed", async () => {
    const { bot, deliver } = worker(createState(), { code: true }, "queue");
    let release!: () => void;
    const lookup = new Promise<void>((resolve) => {
      release = resolve;
    });
    respond("users.info", async (args) => {
      if (args?.user === origin.user) {
        await lookup;
      }
      return { ok: true, user: { id: args?.user, name: "tester" } };
    });
    const routes: string[] = [];
    bot.onNewMention((thread, message) => {
      routes.push(`mention ${thread.id} ${message.id}`);
    });
    bot.onSubscribedMessage((thread, message) => {
      routes.push(`subscribed ${thread.id} ${message.id}`);
    });
    const until = fakeRoutingTimers();
    const first = deliver(mention);
    await until(() => calls("users.info").length === 1);
    const second = deliver({ ...followUp, user: "U00FAKEUSER2" });
    await until(() => vi.getTimerCount() > 0);
    // The follow-up parses at once, so it would be dispatched before the
    // mention has subscribed the session. A second passes, well within the
    // routing limit, and it is still held because the mention is unparsed.
    await vi.advanceTimersByTimeAsync(1000);
    expect(routes).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(routes).toEqual([
      `mention ${THREAD} ${mention.ts}`,
      `subscribed ${THREAD} ${followUp.ts}`,
    ]);
  });

  it("hands messages to Chat in arrival order while a channel lookup is pending", async () => {
    const { bot, deliver } = worker(createState(), { code: true }, "queue");
    let release!: () => void;
    const lookup = new Promise<void>((resolve) => {
      release = resolve;
    });
    respond("conversations.info", async (args) => {
      await lookup;
      return {
        ok: true,
        channel: {
          id: args?.channel,
          properties: { record_channel: { record_type: "agent_channel" } },
        },
      };
    });
    const handed = vi.spyOn(bot, "processMessage");
    bot.onNewMention(vi.fn());
    bot.onSubscribedMessage(vi.fn());
    const first = deliver(mention);
    await vi.waitFor(() => expect(calls("conversations.info")).toHaveLength(1));
    const second = deliver(followUp);
    // The follow-up only needs a cache read, so it would overtake here.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handed).not.toHaveBeenCalled();
    release();
    await Promise.all([first, second]);
    const order = await Promise.all(
      handed.mock.calls.map(async ([, threadId, message]) => [
        threadId,
        (typeof message === "function" ? await message() : message).id,
      ])
    );
    expect(order).toEqual([
      [THREAD, mention.ts],
      [THREAD, followUp.ts],
    ]);
  });

  it("stops holding a message behind a channel lookup after three seconds", async () => {
    const { bot, deliver } = worker(createState(), { code: true }, "queue");
    const until = fakeRoutingTimers();
    let release!: () => void;
    const lookup = new Promise<void>((resolve) => {
      release = resolve;
    });
    respond("conversations.info", async (args) => {
      await lookup;
      return { ok: true, channel: { id: args?.channel, properties: {} } };
    });
    const handed = vi.spyOn(bot, "processMessage");
    const first = deliver(mention);
    await until(() => calls("conversations.info").length === 1);
    const second = deliver(followUp);
    await until(() => vi.getTimerCount() > 0);
    await vi.advanceTimersByTimeAsync(2999);
    expect(handed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(handed.mock.calls.map(([, threadId]) => threadId)).toEqual([
      `${THREAD}${followUp.ts}`,
    ]);
    release();
    await first;
    expect(handed).toHaveBeenCalledTimes(2);
  });

  it("skips a queued message sent before Stop, logs it, and runs later messages", async () => {
    const { bot, deliver } = worker(createState(), { code: true }, "queue");
    const handled: string[] = [];
    const queued = {
      ...followUp,
      ts: "1766458026.900000",
      event_ts: "1766458026.900000",
    };
    bot.onNewMention(async () => {
      await deliver(queued);
      await deliver(stop);
    });
    bot.onSubscribedMessage((_thread, message) => {
      handled.push(message.id);
    });
    await deliver(mention);
    expect(handled).toEqual([]);
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.stringContaining("Stop was pressed after it was sent"),
      { channel: CODE, messageId: queued.ts }
    );
    await deliver(followUp);
    expect(handled).toEqual([followUp.ts]);
  });

  it("reads the Slack thread as history when the turn answers a reply", async () => {
    const { bot, deliver } = worker();
    const reply = { ...followUp, thread_ts: mention.ts };
    respond("conversations.replies", () => ({
      ok: true,
      messages: [{ ...mention, type: "message" }, reply],
    }));
    const seen: [string, string][][] = [];
    bot.onNewMention(vi.fn());
    bot.onSubscribedMessage(async (thread) => {
      await thread.refresh();
      seen.push(
        thread.recentMessages.map((message) => [message.id, message.threadId])
      );
    });
    await deliver(mention);
    await deliver(reply);
    await deliver({
      ...followUp,
      ts: "1766458029.100000",
      event_ts: "1766458029.100000",
    });
    expect(seen).toEqual([
      [
        [mention.ts, THREAD],
        [reply.ts, THREAD],
      ],
      [[followUp.ts, THREAD]],
    ]);
    expect(calls("conversations.replies")).toMatchObject([
      { channel: CODE, ts: mention.ts },
    ]);
    expect(calls("conversations.history")).toHaveLength(1);
  });

  it.each([
    ["startTyping", ["processing", "active"]],
    ["setSessionStatus", ["processing", "active"]],
    ["suspended", ["processing", "suspended"]],
  ] as const)("returns an origin agent thread left on processing to active when its code channel is stopped (%s)", async (how, statuses) => {
    const { bot, deliver, slack } = worker(createState(), {
      code: true,
      agentView: true,
    });
    const root = "1766458000.000001";
    bot.onNewMention(async (thread, message) => {
      if (how === "startTyping") {
        await thread.startTyping();
      } else {
        await slack.setSessionStatus(origin.channel, root, "processing");
      }
      if (how === "suspended") {
        await slack.setSessionStatus(origin.channel, root, "suspended");
      }
      await slack.code.create({ origin: message });
      await deliver(stop);
      expect(thread.signal.aborted).toBe(true);
    });
    await deliver({ ...origin, thread_ts: root });
    // Slack resets the code channel itself, so it gets no status call.
    expect(calls("agents.sessions.setStatus")).toMatchObject(
      statuses.map((status) => ({
        channel_id: origin.channel,
        thread_ts: root,
        status,
      }))
    );
  });

  it("closes the code channel stream and resets its status when the origin thread is stopped", async () => {
    const { bot, deliver, slack } = worker(createState(), {
      code: true,
      agentView: true,
    });
    respondToStreams();
    const root = "1766458000.000001";
    let failure: unknown;
    bot.onNewMention(async (thread, message) => {
      await thread.startTyping();
      const session = await slack.code.create({ origin: message });
      async function* reply() {
        // Long enough for the Slack SDK to start the stream.
        yield `${"x".repeat(300)}\n\n`;
        await deliver({
          ...stop,
          channel: origin.channel,
          thread_ts: root,
          event_ts: "1766458029.100000",
        });
        yield "more";
      }
      failure = await session.post(reply()).catch((error) => error);
    });
    await deliver({ ...origin, thread_ts: root });
    expect(failure).toMatchObject({ name: "AbortError" });
    expect(calls("chat.startStream")).toMatchObject([{ channel: CODE }]);
    expect(calls("chat.stopStream")).toMatchObject([
      { channel: CODE, ts: STREAM, session_status: "active" },
    ]);
    expect(calls("agents.sessions.setStatus")).toMatchObject([
      { channel_id: origin.channel, thread_ts: root, status: "processing" },
      { channel_id: origin.channel, thread_ts: root, status: "active" },
      { channel_id: CODE, status: "active" },
    ]);
    expect(calls("agents.sessions.setStatus")[2]?.thread_ts).toBeUndefined();
  });

  it("keeps buttons and reactions in a code channel on the session", async () => {
    const { bot, deliver, deliverAction } = worker();
    bot.onNewMention(async (thread) => {
      await thread.setState({ task: "tests" });
    });
    await deliver(mention);

    const seen: unknown[] = [];
    bot.onAction("open-code-channel", async (event) => {
      seen.push(["action", event.thread?.id, await event.thread?.state]);
      await event.thread?.post("Done");
    });
    bot.onReaction((event) => {
      seen.push(["reaction", event.threadId, event.thread.id]);
    });
    await deliverAction({
      ...codeAction,
      channel: { id: CODE },
      container: { ...codeAction.container, channel_id: CODE },
    });
    await deliver({
      type: "reaction_added",
      user: origin.user,
      reaction: "eyes",
      item: { type: "message", channel: CODE, ts: followUp.ts },
      event_ts: "1766458030.200000",
    });
    expect(seen).toEqual([
      ["action", THREAD, { task: "tests" }],
      ["reaction", THREAD, THREAD],
    ]);
    expect(calls("chat.postMessage")).toMatchObject([
      { channel: CODE, text: "Done" },
    ]);
    expect(calls("chat.postMessage")[0]?.thread_ts).toBeUndefined();
    expect(calls("conversations.replies")).toHaveLength(0);
  });

  it("still reports a stop to handlers when recording it fails", async () => {
    const { bot, deliver, deliverPayload, state } = worker();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    bot.onNewMention(vi.fn());
    await deliver(mention);
    state.setMax = () => Promise.reject(new Error("state unavailable"));
    await deliverPayload(sessionEvents.stopped);
    expect(stopped).toHaveBeenCalledOnce();
    expect(stopped.mock.calls[0][0]).toMatchObject({
      channelId: CODE,
      streamingMessageTs: [],
      threadId: THREAD,
      threadTs: "",
      userId: stop.user,
    });
  });

  it("ignores a stop without a thread outside a code channel", async () => {
    const { bot, deliver } = worker(createState(), {
      code: true,
      agentView: true,
    });
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    bot.onNewMention(async () => {
      await deliver({ ...stop, channel: origin.channel });
      await deliver({ ...stop, channel: "D00FAKEDM001" });
    });
    await deliver(origin);
    expect(stopped).not.toHaveBeenCalled();
    expect(calls("agents.sessions.setStatus")).toHaveLength(0);
    // The mention already identified the channel. The DM needs no lookup.
    expect(calls("conversations.info")).toMatchObject([
      { channel: origin.channel },
    ]);
  });

  it("stops the channel when a stop without a thread cannot be looked up", async () => {
    const { bot, deliver, state } = worker();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    let aborted: boolean | undefined;
    bot.onNewMention(async (thread) => {
      state.cache.delete(`slack:code:${THREAD}`);
      respond("conversations.info", () => {
        throw rateLimited();
      });
      await deliver(stop);
      aborted = thread.signal.aborted;
    });
    await deliver(mention);
    expect(calls("conversations.info")).toHaveLength(2);
    expect(aborted).toBe(true);
    expect(stopped.mock.calls.map(([event]) => event.threadId)).toEqual([
      THREAD,
    ]);
  });

  it("reports a title change without a thread on the code channel session", async () => {
    const { bot, deliverPayload } = worker();
    const changed = vi.fn();
    bot.onAgentSessionTitleChanged(changed);
    await deliverPayload(sessionEvents.titleChanged);
    const { event } = sessionEvents.titleChanged;
    expect(changed.mock.calls.map(([change]) => change)).toMatchObject([
      {
        channelId: CODE,
        previousTitle: event.previous_title,
        threadId: THREAD,
        threadTs: "",
        title: event.title,
        userId: event.user,
      },
    ]);

    await deliverPayload({
      ...sessionEvents.titleChanged,
      event_id: "Ev00FAKETITL2",
      event: { ...event, channel: origin.channel },
    });
    expect(changed).toHaveBeenCalledOnce();
    expect(calls("conversations.info")).toMatchObject([
      { channel: CODE },
      { channel: origin.channel },
    ]);
  });

  it("builds the created session's thread from the Chat configuration", async () => {
    const { bot, deliver, slack } = worker(
      createState(),
      { code: true, nativeStreaming: false },
      "drop",
      { fallbackStreamingPlaceholderText: null }
    );
    respond("chat.update", (args) => ({ ok: true, ts: args?.ts }));
    bot.onNewMention(async (_thread, message) => {
      const session = await slack.code.create({ origin: message });
      await session.post(text("Done"));
    });
    await deliver(origin);
    // Without the configured null placeholder, "..." is posted first.
    expect(
      calls("chat.postMessage").map((args) => args?.markdown_text ?? args?.text)
    ).toEqual(["Done"]);
  });

  it("treats a known code channel as a session outside a message turn", async () => {
    const { bot, deliver, slack } = worker();
    bot.onNewMention(vi.fn());
    await deliver(mention);
    respondToStreams();

    const streamed = await slack.stream(THREAD, text("hello"), {
      recipientUserId: origin.user,
      recipientTeamId: TEAM,
    });
    expect(streamed?.id).toBe(STREAM);
    expect(calls("chat.startStream")).toMatchObject([{ channel: CODE }]);
    expect(calls("chat.startStream")[0]?.thread_ts).toBeUndefined();
    expect(calls("chat.stopStream")).toMatchObject([
      { channel: CODE, session_status: "active" },
    ]);

    await bot.thread(THREAD).startTyping();
    expect(calls("agents.sessions.setStatus")).toMatchObject([
      { channel_id: CODE, status: "processing" },
    ]);

    const history = await slack.fetchChannelMessages(`slack:${CODE}`);
    expect(history.messages.map((message) => message.threadId)).toEqual([
      THREAD,
    ]);
    const posted = await slack.postChannelMessage(`slack:${CODE}`, "Top level");
    expect(posted.threadId).toBe(THREAD);

    // An ordinary channel keeps one thread ID per message.
    const other = await slack.fetchChannelMessages(`slack:${origin.channel}`);
    expect(other.messages.map((message) => message.threadId)).toEqual([
      `slack:${origin.channel}:${followUp.ts}`,
    ]);
    expect(
      await slack.stream(`slack:${origin.channel}:`, text("hello"), {
        recipientUserId: origin.user,
        recipientTeamId: TEAM,
      })
    ).toBeNull();
    expect(calls("chat.startStream")).toHaveLength(1);
  });

  it("decodes a stored installation-scoped ID without installation context", async () => {
    const { bot, slack } = installations();
    await bot.initialize();
    let id = "";
    bot.onNewMention((thread) => {
      id = thread.id;
    });
    await slack.deliver("T1", { ...mention, user: "U1" });
    expect(id.startsWith(`${THREAD}:code-`)).toBe(true);

    const decoded = { channel: CODE, code: true, threadTs: "" };
    expect(slack.decodeThreadId(id)).toEqual(decoded);
    expect(slack.channelIdFromThreadId(id)).toBe(`slack:${CODE}`);
    expect(slack.isDM(id)).toBe(false);
    // A token without an installation ID derives a different scope.
    expect(
      slack.withBotToken("xoxb-test-T1", () => slack.decodeThreadId(id))
    ).toEqual(decoded);
    respondToStreams();
    const streamed = await slack.withBotToken("xoxb-test-T1", () =>
      slack.stream(id, text("hello"), {
        recipientUserId: "U1",
        recipientTeamId: "T1",
      })
    );
    expect(streamed?.id).toBe(STREAM);
    expect(calls("chat.startStream")).toMatchObject([
      { channel: CODE, token: "xoxb-test-T1" },
    ]);
    expect(calls("chat.startStream")[0]?.thread_ts).toBeUndefined();
    for (const invalid of [
      `${THREAD}:code-nothex`,
      `${id}0`,
      `slack:${CODE}:1766458026.240809:${id.split(":")[3]}`,
      `slack::${id.split(":").slice(2).join(":")}`,
    ]) {
      expect(() => slack.decodeThreadId(invalid)).toThrow(
        "Invalid Slack thread ID"
      );
    }
  });

  it("sets only the lifecycle state for a custom status in a code channel", async () => {
    const { bot, deliver } = worker();
    bot.onNewMention(async (thread) => {
      await thread.startTyping("Searching the repo");
    });
    await deliver(mention);
    expect(calls("agents.sessions.setStatus")).toMatchObject([
      { channel_id: CODE, status: "processing" },
    ]);
    expect(calls("assistant.threads.setStatus")).toHaveLength(0);
    expect(mockLogger.debug).toHaveBeenCalledWith(
      "Slack API: agents.sessions.setStatus",
      expect.objectContaining({
        channel: CODE,
        ignoredStatusText: "Searching the repo",
      })
    );
  });

  it("looks a channel up once after a failed lookup and reports the Slack error from create", async () => {
    const { bot, deliver, slack } = worker();
    respond("conversations.info", () => {
      throw rateLimited();
    });
    const ids: string[] = [];
    const failures: unknown[] = [];
    bot.onNewMention(async (thread, message) => {
      ids.push(thread.id);
      if (failures.length === 0) {
        failures.push(
          await slack.code.create({ origin: message }).catch((error) => error)
        );
      }
    });
    const later = "1766458027.500000";
    await deliver(mention);
    await deliver({ ...mention, ts: later, event_ts: later });
    expect(ids).toEqual([`${THREAD}${mention.ts}`, `${THREAD}${later}`]);
    // Routing looks the channel up once. Creating a channel always retries.
    expect(calls("conversations.info")).toHaveLength(2);
    expect(failures[0]).toBeInstanceOf(AdapterRateLimitError);
    expect(calls("agents.conversations.create")).toHaveLength(0);
  });

  it("keeps ephemeral and scheduled messages with the reply, and blocks them after Stop", async () => {
    const { bot, deliver } = worker();
    respond("chat.postEphemeral", () => ({
      ok: true,
      message_ts: "1766458031.000100",
    }));
    respond("chat.scheduleMessage", () => ({
      ok: true,
      scheduled_message_id: "Q00FAKE0001",
    }));
    const postAt = new Date(Date.now() + 60_000);
    const failures: unknown[] = [];
    bot.onNewMention(vi.fn());
    bot.onSubscribedMessage(async (thread, message) => {
      const ephemeral = () =>
        thread.postEphemeral(message.author, "Only you", {
          fallbackToDM: false,
        });
      const scheduled = () => thread.schedule("Later", { postAt });
      await ephemeral();
      await scheduled();
      await deliver({ ...stop, event_ts: "1766458029.100000" });
      failures.push(
        await ephemeral().catch((error) => error),
        await scheduled().catch((error) => error)
      );
    });
    await deliver(mention);
    await deliver({ ...followUp, thread_ts: mention.ts });
    expect(calls("chat.postEphemeral")).toMatchObject([
      { channel: CODE, thread_ts: mention.ts, user: origin.user },
    ]);
    expect(calls("chat.scheduleMessage")).toMatchObject([
      { channel: CODE, thread_ts: mention.ts },
    ]);
    expect(failures).toMatchObject([
      { name: "AbortError" },
      { name: "AbortError" },
    ]);
  });

  it("lets a stopped handler clean up and read, but not post", async () => {
    const { bot, deliver } = worker();
    respond("reactions.add", () => ({ ok: true }));
    respond("reactions.remove", () => ({ ok: true }));
    let history: string[] | undefined;
    let failure: unknown;
    bot.onNewMention(async (thread, message) => {
      await thread.adapter.addReaction(thread.id, message.id, "eyes");
      await deliver(stop);
      expect(thread.signal.aborted).toBe(true);
      await thread.adapter.removeReaction(thread.id, message.id, "eyes");
      await thread.startTyping();
      const fetched = await thread.adapter.fetchMessages(thread.id);
      history = fetched.messages.map((entry) => entry.id);
      failure = await thread.post("late").catch((error) => error);
    });
    await deliver(mention);
    expect(calls("reactions.remove")).toMatchObject([
      { channel: CODE, timestamp: mention.ts, name: "eyes" },
    ]);
    expect(history).toEqual([followUp.ts]);
    expect(failure).toMatchObject({ name: "AbortError" });
    expect(calls("chat.postMessage")).toHaveLength(0);
    // Typing after Stop is skipped quietly. It is not attempted and logged.
    expect(calls("agents.sessions.setStatus")).toHaveLength(0);
    expect(mockLogger.warn).not.toHaveBeenCalledWith(
      "Slack API: agents.sessions.setStatus failed",
      expect.anything()
    );
  });

  it("posts and sets status when the code channel cache cannot be read", async () => {
    const { bot, deliver, slack, state } = worker();
    bot.onNewMention(vi.fn());
    await deliver(mention);
    vi.spyOn(state, "get").mockRejectedValue(new Error("state unavailable"));

    const posted = await slack.postChannelMessage(`slack:${CODE}`, "Top level");
    expect(posted).toMatchObject({
      id: SUMMARY,
      threadId: `${THREAD}${SUMMARY}`,
    });
    expect(calls("chat.postMessage")).toHaveLength(1);
    await expect(slack.startTyping(THREAD)).resolves.toBeUndefined();
    await expect(slack.endTyping(THREAD)).resolves.toBeUndefined();
    expect(
      await slack.stream(THREAD, text("hello"), {
        recipientUserId: origin.user,
        recipientTeamId: TEAM,
      })
    ).toBeNull();
    expect(calls("agents.sessions.setStatus")).toHaveLength(0);
  });

  it("opens one channel per turn and none from a card inside a code channel", async () => {
    const { bot, deliver, deliverAction, slack } = worker();
    const failures: unknown[] = [];
    bot.onNewMention(async (_thread, message) => {
      await slack.code.create({ origin: message });
      failures.push(
        await slack.code.create({ origin: message }).catch((error) => error)
      );
    });
    bot.onAction("open-code-channel", async (event) => {
      failures.push(
        await slack.code
          .openFromAction(event, { originMessageId: origin.ts })
          .catch((error) => error)
      );
    });
    await deliver(origin);
    await deliverAction({
      ...codeAction,
      channel: { id: CODE },
      container: { ...codeAction.container, channel_id: CODE },
    });
    expect(failures).toHaveLength(2);
    for (const failure of failures) {
      expect(failure).toMatchObject({
        message: expect.stringContaining("Already in a code channel"),
      });
    }
    expect(calls("agents.conversations.create")).toHaveLength(1);
  });

  it("omits the thread from status calls for a reply thread inside a session", async () => {
    const { bot, deliver, slack } = worker();
    bot.onNewMention(async (thread) => {
      expect(await slack.code.from(thread)).not.toBeNull();
      await slack.startTyping(`${THREAD}${mention.ts}`);
    });
    await deliver(mention);
    expect(calls("agents.sessions.setStatus")).toMatchObject([
      { channel_id: CODE, status: "processing" },
    ]);
    expect(calls("agents.sessions.setStatus")[0]?.thread_ts).toBeUndefined();
  });

  it("treats a stream that Slack stopped for the user as a stopped, handled turn", async () => {
    const { bot, deliver, slack } = worker(createState(), {
      code: true,
      agentView: true,
    });
    respondToStreams();
    respond("chat.appendStream", () => {
      throw platformError("stopped_by_user");
    });
    const root = "1766458000.000001";
    const failures: unknown[] = [];
    bot.onNewMention(async (thread, message) => {
      await thread.startTyping();
      const session = await slack.code.create({ origin: message });
      // Each chunk is long enough for the Slack SDK to send it right away.
      const reply = text(`${"x".repeat(300)}\n\n`, `${"y".repeat(300)}\n\n`);
      failures.push(await session.post(reply).catch((error) => error));
      // The stop event has not arrived, so only the stream reported the stop.
      expect(thread.signal.aborted).toBe(false);
      for (const output of [
        () => session.post("late"),
        () => session.post(text("another stream")),
        () => session.setStatus("active"),
        () => session.rename("Renamed"),
        () => session.archive(),
        () => slack.setSessionStatus(session.channelId, "", "active"),
      ]) {
        failures.push(await output().catch((error) => error));
      }
      throw failures[0];
    });
    // The handler's error is the stop, so the delivery succeeds.
    await deliver({ ...origin, thread_ts: root });
    expect(failures[0]).toMatchObject({ name: "AbortError" });
    expect(failures).toHaveLength(7);
    for (const failure of failures) {
      expect(failure).toBe(failures[0]);
    }
    expect(calls("chat.startStream")).toHaveLength(1);
    expect(calls("chat.appendStream")).toHaveLength(1);
    expect(calls("chat.stopStream")).toHaveLength(0);
    expect(calls("chat.postMessage")).toHaveLength(0);
    expect(calls("agents.sessions.rename")).toHaveLength(0);
    expect(calls("agents.conversations.archive")).toHaveLength(0);
    // Slack resets the code channel. The origin thread is reset here.
    expect(calls("agents.sessions.setStatus")).toMatchObject([
      { channel_id: origin.channel, thread_ts: root, status: "processing" },
      { channel_id: origin.channel, thread_ts: root, status: "active" },
    ]);
  });

  describe("when Stop arrives while the bot token is resolving", () => {
    type Session = NonNullable<
      Awaited<ReturnType<SlackAdapter["code"]["from"]>>
    >;
    interface Turn {
      message: Parameters<Parameters<Chat["onNewMention"]>[0]>[1];
      session: Session;
      slack: SlackAdapter;
      thread: Parameters<Parameters<Chat["onNewMention"]>[0]>[0];
    }

    /** Start `output` in a code channel turn, deliver Stop, then let the token resolve. */
    async function race(output: (turn: Turn) => Promise<unknown>) {
      let resolving: Promise<void> | undefined;
      const { bot, deliver, slack } = worker(createState(), {
        code: true,
        botToken: async () => {
          await resolving;
          return "xoxb-test-token";
        },
      });
      for (const method of ["reactions.remove", "chat.update"]) {
        respond(method, () => ({ ok: true }));
      }
      respond("chat.postEphemeral", () => ({ ok: true, message_ts: SUMMARY }));
      respond("chat.scheduleMessage", () => ({
        ok: true,
        scheduled_message_id: "Q00FAKE0001",
      }));
      respondToStreams();
      let outcome: unknown;
      let stopped = false;
      bot.onNewMention(async (thread, message) => {
        const session = await slack.code.from(thread);
        if (!session) {
          throw new Error("Expected a code channel session");
        }
        let resolved!: () => void;
        resolving = new Promise<void>((resolve) => {
          resolved = resolve;
        });
        const pending = output({ message, session, slack, thread }).then(
          () => "sent",
          (error) => error
        );
        await deliver(stop);
        stopped = thread.signal.aborted;
        resolving = undefined;
        resolved();
        outcome = await pending;
      });
      await deliver(mention);
      return { outcome, stopped };
    }

    it.each<[string, string, (turn: Turn) => Promise<unknown>]>([
      [
        "a context bar update",
        "agents.conversations.setProperties",
        ({ session }) => session.setContext([]),
      ],
      [
        "a PR status update",
        "agents.conversations.setProperties",
        ({ session }) => session.setPrStatus("merged"),
      ],
      [
        "a diff",
        "agents.conversations.setView",
        ({ session }) => session.setView({ type: "diff", diff: "late" }),
      ],
      [
        "a view listing",
        "agents.conversations.listViews",
        ({ session }) => session.listViews(),
      ],
      [
        "a view removal",
        "agents.conversations.removeView",
        ({ session }) => session.removeView("diff"),
      ],
      ["a post", "chat.postMessage", ({ thread }) => thread.post("late")],
      [
        "a stream",
        "chat.startStream",
        ({ thread }) => thread.post(text("late")),
      ],
      [
        "an ephemeral message",
        "chat.postEphemeral",
        ({ thread, message }) =>
          thread.postEphemeral(message.author, "late", { fallbackToDM: false }),
      ],
      [
        "a scheduled message",
        "chat.scheduleMessage",
        ({ thread }) =>
          thread.schedule("late", { postAt: new Date(Date.now() + 60_000) }),
      ],
      [
        "an edit",
        "chat.update",
        ({ slack, thread }) => slack.editMessage(thread.id, SUMMARY, "late"),
      ],
      [
        "a session status",
        "agents.sessions.setStatus",
        ({ session }) => session.setStatus("active"),
      ],
      [
        "an adapter status call",
        "agents.sessions.setStatus",
        ({ slack }) => slack.setSessionStatus(CODE, "", "active"),
      ],
      [
        "a rename",
        "agents.sessions.rename",
        ({ session }) => session.rename("late"),
      ],
      [
        "an archive",
        "agents.conversations.archive",
        ({ session }) => session.archive(),
      ],
    ])("does not send %s", async (_name, method, output) => {
      expect(await race(output)).toMatchObject({
        outcome: { name: "AbortError" },
        stopped: true,
      });
      expect(calls(method)).toHaveLength(0);
    });

    it.each<[string, string, (turn: Turn) => Promise<unknown>]>([
      [
        "removes a reaction",
        "reactions.remove",
        ({ slack, thread, message }) =>
          slack.removeReaction(thread.id, message.id, "eyes"),
      ],
      [
        "reads history",
        "conversations.history",
        ({ slack, thread }) => slack.fetchMessages(thread.id),
      ],
    ])("still %s", async (_name, method, output) => {
      expect(await race(output)).toEqual({ outcome: "sent", stopped: true });
      expect(calls(method)).toHaveLength(1);
    });
  });
});
