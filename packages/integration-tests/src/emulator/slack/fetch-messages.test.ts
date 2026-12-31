/**
 * Verifies `fetchChannelMessages` and `fetchMessages` against the emulator's
 * conversations.history and conversations.replies APIs using real HTTP rather
 * than mock WebClient calls.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  createEmulatorChatHarness,
  createSlackEmulator,
  deliverMention,
  type EmulatorChatHarness,
  postAsHuman,
  type SlackEmulatorHandle,
} from "./utils";

describe("Slack emulator: fetchMessages round-trip", () => {
  let emulator: SlackEmulatorHandle;
  let harness: EmulatorChatHarness;

  beforeAll(async () => {
    emulator = await createSlackEmulator();
  });

  afterAll(async () => {
    await emulator.close();
  });

  beforeEach(async () => {
    harness = await createEmulatorChatHarness(emulator);
  });

  afterEach(async () => {
    await harness.teardown();
  });

  it("returns channel history seeded via the emulator store", async () => {
    await postAsHuman(emulator, { text: "older human note" });
    await postAsHuman(emulator, { text: "newer human note" });

    // fetchChannelMessages takes the channel-level id (`slack:CHANNEL`).
    const result = await harness.adapter.fetchChannelMessages(
      `slack:${emulator.channelId}`,
      { limit: 10 }
    );

    expect(result.messages.length).toBeGreaterThanOrEqual(2);
    expect(result.messages.map((m) => m.text)).toEqual(
      expect.arrayContaining(["older human note", "newer human note"])
    );
  });

  it("returns every parent exactly once across dense history pages", async () => {
    const channelId = `slack:${emulator.channelId}`;
    for (const text of ["first", "second", "third", "fourth", "fifth"]) {
      const { ts } = await postAsHuman(emulator, { text });
      await postAsHuman(emulator, { text: "reply", threadTs: ts });
    }

    const history = harness.chat.history.channel;
    const first = await history.listThreads(channelId, { limit: 2 });
    expect(first.threads.map((t) => t.rootMessage.text)).toEqual([
      "fifth",
      "fourth",
    ]);
    expect(first.nextCursor).toBeTruthy();
    const second = await history.listThreads(channelId, {
      cursor: first.nextCursor,
      limit: 2,
    });
    expect(second.threads.map((t) => t.rootMessage.text)).toEqual([
      "third",
      "second",
    ]);
    expect(second.nextCursor).toBeTruthy();
    const last = await history.listThreads(channelId, {
      cursor: second.nextCursor,
      limit: 2,
    });
    expect(last.threads.map((t) => t.rootMessage.text)).toEqual(["first"]);
    expect(last.nextCursor).toBeUndefined();
  });

  it("returns threaded replies via conversations.replies", async () => {
    harness.chat.onNewMention(async (thread) => {
      await thread.post("bot reply one");
      await thread.post("bot reply two");
    });

    const threadTs = "1700000000.300001";
    await deliverMention(emulator, harness, threadTs, "thread please");

    const threadId = harness.adapter.encodeThreadId({
      channel: emulator.channelId,
      threadTs,
    });
    const result = await harness.adapter.fetchMessages(threadId, { limit: 10 });

    expect(result.messages.map((m) => m.text)).toEqual(
      expect.arrayContaining(["bot reply one", "bot reply two"])
    );
  });
});
