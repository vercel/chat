import { randomUUID } from "node:crypto";
import { createSlackAdapter } from "@chat-adapter/slack";
import { createIoRedisState } from "@chat-adapter/state-ioredis";
import { createPostgresState } from "@chat-adapter/state-pg";
import { createRedisState } from "@chat-adapter/state-redis";
import { Chat, type StateAdapter } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSlackEmulator,
  type SlackEmulatorHandle,
  silentLogger,
} from "../emulator/slack/utils";
import { createSlackEvent, createSlackWebhookRequest } from "../slack-utils";
import { createWaitUntilTracker } from "../test-scenarios";

const redis = process.env.REDIS_TEST_URL;
const postgres = process.env.POSTGRES_TEST_URL;
if (!(redis && postgres)) {
  throw new Error(
    "Set REDIS_TEST_URL and POSTGRES_TEST_URL to disposable test databases."
  );
}

const threadTs = "1800000000.000100";

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function worker(slack: SlackEmulatorHandle, state: StateAdapter) {
  const errors: unknown[] = [];
  const logger = {
    ...silentLogger,
    child: () => logger,
    error: (...args: unknown[]) => {
      errors.push(args);
    },
  };
  const adapter = createSlackAdapter({
    agentView: true,
    apiUrl: slack.apiUrl,
    botToken: slack.botToken,
    signingSecret: slack.signingSecret,
    userName: slack.botName,
    logger,
  });
  const chat = new Chat({
    adapters: { slack: adapter },
    state,
    userName: slack.botName,
    concurrency: { strategy: "queue" },
    logger,
  });

  async function send(id: number, text: string, parent = threadTs) {
    const tracker = createWaitUntilTracker();
    const event = createSlackEvent({
      channel: slack.channelId,
      userId: slack.humanUserId,
      teamId: slack.teamId,
      eventId: `Ev${id}`,
      messageTs: `1800000000.${String(id).padStart(6, "0")}`,
      threadTs: parent,
      text,
    });
    const response = await chat.webhooks.slack(
      createSlackWebhookRequest(event, slack.signingSecret),
      { waitUntil: tracker.waitUntil }
    );
    if (response.status !== 200) {
      throw new Error(`Slack webhook returned ${response.status}`);
    }
    if (tracker.taskCount() === 0) {
      throw new Error("Slack did not register any background work");
    }
    await tracker.waitForAll();
    if (errors.length > 0) {
      throw new AggregateError(errors, "Slack delivery failed");
    }
  }
  return { chat, send };
}

describe.each([
  { name: "redis", url: redis, create: createRedisState },
  { name: "ioredis", url: redis, create: createIoRedisState },
  { name: "postgres", url: postgres, create: createPostgresState },
])("Slack workers sharing $name", ({ create, url }) => {
  let slack: SlackEmulatorHandle;
  let keyPrefix: string;
  const workers = new Set<ReturnType<typeof worker>>();

  beforeEach(async () => {
    slack = await createSlackEmulator();
    keyPrefix = `e2e-${randomUUID()}`;
  });
  afterEach(async () => {
    const shutdown = [...workers].map(({ chat }) => chat.shutdown());
    workers.clear();
    const results = await Promise.allSettled([...shutdown, slack.close()]);
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
  });

  async function start() {
    const instance = worker(
      slack,
      create({ url, keyPrefix, logger: silentLogger })
    );
    workers.add(instance);
    await instance.chat.initialize();
    return instance;
  }

  it("posts one reply per message when both workers receive the same deliveries", async () => {
    const a = await start();
    const b = await start();
    for (const { chat } of [a, b]) {
      chat.onNewMessage(async (thread, message) => {
        await thread.post(`Reply to ${message.text}`);
      });
    }
    // Two single deliveries check that neither worker is silently ignoring events.
    const recipients = [[a], [b], ...Array.from({ length: 8 }, () => [a, b])];
    const threads = recipients.map((_, i) => `1800000000.00010${i}`);
    await Promise.all(
      threads.flatMap((parent, i) =>
        recipients[i].map(({ send }) => send(200 + i, `question ${i}`, parent))
      )
    );
    const replies = slack.slackStore.messages
      .all()
      .filter((m) => m.user === slack.botUserId);
    expect(replies.map((m) => [m.thread_ts, m.text]).sort()).toEqual(
      threads.map((ts, i) => [ts, `Reply to question ${i}`])
    );
  });

  it("drains another worker's messages in order without overlapping handlers", async () => {
    const a = await start();
    const b = await start();
    const entered = deferred();
    const gate = deferred();
    const seen: string[][] = [];
    for (const { chat } of [a, b]) {
      chat.onNewMessage(async (_thread, message, context) => {
        seen.push([
          ...(context?.skipped ?? []).map((m) => m.text),
          message.text,
        ]);
        if (message.text === "first") {
          entered.resolve();
          await gate.promise;
        }
      });
    }
    const first = a.send(201, "first");
    try {
      await Promise.race([entered.promise, first]);
      expect(seen).toEqual([["first"]]);
      await b.send(202, "second");
      await b.send(203, "third");
      expect(seen).toEqual([["first"]]);
    } finally {
      gate.resolve();
      await first;
    }
    expect(seen).toEqual([["first"], ["second", "third"]]);
  });

  it("routes a reply to a persisted subscription after a cold start", async () => {
    const a = await start();
    a.chat.onNewMessage(async (thread, message) => {
      await thread.setState({ topic: message.text });
      await thread.subscribe();
    });
    await a.send(201, "launch");
    await a.chat.shutdown();
    workers.delete(a);
    const b = await start();
    const seen: { text: string; state: unknown }[] = [];
    b.chat.onSubscribedMessage(async (thread, message) => {
      seen.push({ text: message.text, state: await thread.state });
      await thread.unsubscribe();
    });
    await b.send(201, "launch");
    await b.send(202, "when?");
    expect(seen).toEqual([{ text: "when?", state: { topic: "launch" } }]);
  });

  it("cancels a running handler remotely without cancelling the next turn", async () => {
    const a = await start();
    const b = await start();
    const entered = deferred();
    const gate = deferred();
    const signals: AbortSignal[] = [];
    a.chat.onNewMessage(async (thread) => {
      signals.push(thread.signal);
      entered.resolve();
      await gate.promise;
    });
    const first = a.send(201, "first");
    try {
      await Promise.race([entered.promise, first]);
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(false);
      await b.chat.abortTurn(`slack:${slack.channelId}:${threadTs}`);
      await vi.waitFor(() => expect(signals[0].aborted).toBe(true), 5000);
    } finally {
      gate.resolve();
      await first;
    }
    await a.send(202, "second");
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
  });
});
