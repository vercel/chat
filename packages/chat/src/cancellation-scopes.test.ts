import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "./chat";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
  mockLogger,
} from "./mock-adapter";
import type {
  ConcurrencyConfig,
  ConcurrencyStrategy,
  MessageContext,
  StateAdapter,
  StreamOptions,
} from "./types";

function worker(state: StateAdapter, installation = "T1", name = "slack") {
  const adapter = {
    ...createMockAdapter(name),
    getConcurrencyScope: () => installation,
    supportsTurnCancellation: true,
  };
  const chat = new Chat({
    adapters: { [name]: adapter },
    userName: "bot",
    state,
    concurrency: "concurrent",
    logger: mockLogger,
  });
  return { adapter, chat };
}

const origin = "slack:origin:1";
const room = "room:42";

describe("turn cancellation scopes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops concurrent turns across threads and workers, but leaves newer work running", async () => {
    const state = createMockState();
    const { chat, adapter } = worker(state);
    const remote = worker(state);
    const signals = new Map<string, AbortSignal>();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    chat.onNewMention(async (thread, message) => {
      await chat.addCancellationScope(adapter, room, Number(message.id));
      signals.set(message.id, thread.signal);
      await done;
    });
    const runs = [
      [origin, "1"],
      [origin, "2"],
      ["slack:room:", "3"],
      [origin, "5"],
    ].map(([id, time]) =>
      chat.processMessage(
        adapter,
        id,
        createTestMessage(time, "hello", { threadId: id, isMention: true })
      )
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(signals.size).toBe(4);
      await remote.chat.abortScope(remote.adapter, room, 4);
      await vi.advanceTimersByTimeAsync(500);
      expect(signals.get("1")?.aborted).toBe(true);
      expect(signals.get("2")?.aborted).toBe(true);
      expect(signals.get("3")?.aborted).toBe(true);
      expect(signals.get("5")?.aborted).toBe(false);
    } finally {
      finish();
      await Promise.all(runs);
    }
  });

  it("keeps the original thread stop and allows a narrower scope to stop a single turn", async () => {
    const { chat, adapter } = worker(createMockState());
    const results: boolean[] = [];
    chat.onNewMention(async (thread, message) => {
      await chat.addCancellationScope(adapter, room, 1);
      await chat.addCancellationScope(adapter, "reply:1", 1);
      if (message.id === "first") {
        await chat.abortTurn(origin);
      } else {
        await chat.abortScope(adapter, "reply:2", 2);
        results.push(thread.signal.aborted);
        await chat.abortScope(adapter, "reply:1", 2);
      }
      results.push(thread.signal.aborted);
    });
    for (const id of ["first", "second"]) {
      await chat.processMessage(
        adapter,
        origin,
        createTestMessage(id, "hello", { isMention: true })
      );
    }
    expect(results).toEqual([true, false, true]);
  });

  it("records what stopped the turn as an AbortError on the signal", async () => {
    const state = createMockState();
    const { chat, adapter } = worker(state);
    const remote = worker(state);
    const reasons = new Map<string, unknown>();
    const stops: Record<string, () => Promise<void>> = {
      "local turn": () => chat.abortTurn(origin),
      "remote turn": () => remote.chat.abortTurn(origin),
      "local scope": () => chat.abortScope(adapter, room, 2),
      "remote scope": () => remote.chat.abortScope(remote.adapter, room, 2),
    };
    chat.onNewMention(async (thread, message) => {
      await chat.addCancellationScope(adapter, room, 1);
      expect(thread.signal.aborted).toBe(false);
      await stops[message.id]?.();
      await vi.advanceTimersByTimeAsync(500);
      reasons.set(message.id, thread.signal.reason);
    });
    for (const id of Object.keys(stops)) {
      // Each stop must reach only its own turn.
      await state.delete(
        `abort-scope:${JSON.stringify(["slack", "T1", room])}`
      );
      await chat.processMessage(
        adapter,
        origin,
        createTestMessage(id, "hello", { isMention: true })
      );
    }
    for (const reason of reasons.values()) {
      expect(reason).toBeInstanceOf(DOMException);
      expect(reason).toMatchObject({ name: "AbortError" });
    }
    expect(
      Object.fromEntries(
        Array.from(reasons, ([id, reason]) => [
          id,
          (reason as { turnAbort?: unknown }).turnAbort,
        ])
      )
    ).toEqual({
      "local turn": { type: "turn" },
      "remote turn": { type: "turn" },
      "local scope": { type: "scope", id: room },
      "remote scope": { type: "scope", id: room },
    });
  });

  it("builds a turn thread with the Chat configuration, message and signal of the turn", async () => {
    const { chat, adapter } = worker(createMockState());
    const configured = new Chat({
      adapters: { slack: adapter },
      userName: "bot",
      state: createMockState(),
      logger: mockLogger,
      fallbackStreamingPlaceholderText: null,
    });
    const posts: string[] = [];
    const authors: string[] = [];
    const recipients: unknown[] = [];
    Object.assign(adapter, {
      stream: (_threadId: string, _text: unknown, options?: StreamOptions) => {
        recipients.push(options?.recipientUserId);
        return Promise.resolve(null);
      },
    });
    adapter.postMessage.mockImplementation(async (threadId, message) => {
      posts.push(`${threadId}:${JSON.stringify(message)}`);
      return { id: "m1", threadId, raw: {} };
    });
    for (const instance of [chat, configured]) {
      instance.onNewMention(async (thread, message) => {
        const other = instance.createTurnThread(
          adapter,
          "slack:room:",
          message,
          thread.signal
        );
        expect(other.id).toBe("slack:room:");
        expect(other.signal).toBe(thread.signal);
        expect(other.recentMessages).toEqual([]);
        expect(message.author.userId).toBeTruthy();
        authors.push(message.author.userId);
        async function* text() {
          yield "hi";
        }
        await other.post(text());
      });
      await instance.processMessage(
        adapter,
        origin,
        createTestMessage(instance === chat ? "a" : "b", "hello", {
          isMention: true,
        })
      );
    }
    // Streams are addressed to the author of the turn's message.
    expect(recipients).toEqual(authors);
    // The default placeholder is posted first. A null placeholder waits for text.
    expect(posts).toEqual([
      'slack:room::"..."',
      'slack:room::{"markdown":"hi"}',
    ]);
  });

  it("handles a stop during handoff and ignores retries and out-of-order delivery", async () => {
    const state = createMockState();
    const { chat, adapter } = worker(state);
    const remote = worker(state);
    await Promise.all(
      [20, 10].map((time) => remote.chat.abortScope(remote.adapter, room, time))
    );
    const results: boolean[] = [];
    chat.onNewMention(async (thread, message) => {
      await chat.addCancellationScope(adapter, room, Number(message.id));
      await remote.chat.abortScope(remote.adapter, room, 20);
      results.push(thread.signal.aborted);
    });
    for (const id of ["15", "21"]) {
      await chat.processMessage(
        adapter,
        origin,
        createTestMessage(id, "hello", { isMention: true })
      );
    }
    expect(results).toEqual([true, false]);
  });

  it("isolates the same ID by adapter and authenticated installation", async () => {
    const state = createMockState();
    const { chat, adapter } = worker(state);
    const others = [worker(state, "T2"), worker(state, "T1", "other")];
    for (const other of others) {
      await other.chat.abortScope(other.adapter, room, 20);
    }
    let signal: AbortSignal | undefined;
    chat.onNewMention(async (thread) => {
      await chat.addCancellationScope(adapter, room, 10);
      signal = thread.signal;
    });
    await chat.processMessage(
      adapter,
      origin,
      createTestMessage("a", "hello", { isMention: true })
    );
    await chat.abortScope(adapter, room, 20);
    expect(signal?.aborted).toBe(false);
  });

  it("does not read stop state for unregistered turns", async () => {
    const state = createMockState();
    const { chat, adapter } = worker(state);
    chat.onNewMention(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await chat.processMessage(
      adapter,
      origin,
      createTestMessage("a", "hello", { isMention: true })
    );
    const scopeReads = vi
      .mocked(state.get)
      .mock.calls.filter(([key]) => key.startsWith("abort-scope:"));
    expect(scopeReads).toHaveLength(0);
  });

  it("keeps polling after a transient scope read failure", async () => {
    const state = createMockState();
    const { chat, adapter } = worker(state);
    const remote = worker(state);
    let signal: AbortSignal | undefined;
    chat.onNewMention(async (thread) => {
      signal = thread.signal;
      await chat.addCancellationScope(adapter, room, 10);
      await remote.chat.abortScope(remote.adapter, room, 11);
      const getMock = vi.mocked(state.get);
      const originalGet = getMock.getMockImplementation();
      let failedOnce = false;
      getMock.mockImplementation((key: string) => {
        if (!failedOnce && key.startsWith("abort-scope:")) {
          failedOnce = true;
          return Promise.reject(new Error("temporary outage"));
        }
        return originalGet ? originalGet(key) : Promise.resolve(null);
      });
      await vi.advanceTimersByTimeAsync(750);
    });
    await chat.processMessage(
      adapter,
      origin,
      createTestMessage("a", "hello", { isMention: true })
    );
    expect(signal?.aborted).toBe(true);
  });

  it("rejects registration outside an active turn, including a detached continuation", async () => {
    const { chat, adapter } = worker(createMockState());
    const register = () => chat.addCancellationScope(adapter, room, 1);
    await expect(register()).rejects.toMatchObject({
      code: "INVALID_CANCELLATION_CONTEXT",
    });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let late: Promise<void> | undefined;
    chat.onNewMention(async () => {
      await register();
      late = gate.then(register);
    });
    await chat.processMessage(
      adapter,
      origin,
      createTestMessage("a", "hello", { isMention: true })
    );
    resume();
    await expect(late).rejects.toMatchObject({
      code: "INVALID_CANCELLATION_CONTEXT",
    });
  });

  it("keeps the latest stop across concurrent duplicate and distinct stale stops", async () => {
    vi.useRealTimers();
    const state = createMockState();
    const { chat, adapter } = worker(state);
    const remote = worker(state);

    await Promise.all([
      chat.abortScope(adapter, room, 100),
      ...Array.from({ length: 32 }, (_, i) =>
        chat.abortScope(adapter, room, i + 1)
      ),
      ...Array.from({ length: 32 }, () => chat.abortScope(adapter, room, 1)),
    ]);

    const aborted: boolean[] = [];
    remote.chat.onNewMention(async (thread, message) => {
      await remote.chat.addCancellationScope(
        remote.adapter,
        room,
        Number(message.id)
      );
      aborted.push(thread.signal.aborted);
    });
    for (const id of ["100", "101"]) {
      await remote.chat.processMessage(
        remote.adapter,
        origin,
        createTestMessage(id, "hello", { isMention: true })
      );
    }
    expect(aborted).toEqual([true, false]);
  });

  it("allows retrying a stop with the same timestamp after a transient write failure", async () => {
    const state = createMockState();
    const { chat, adapter } = worker(state);
    const remote = worker(state);

    if (!state.setMax) {
      throw new Error("Expected mock state to implement setMax");
    }
    vi.mocked(state.setMax).mockRejectedValueOnce(
      new Error("temporary write failure")
    );
    await expect(chat.abortScope(adapter, room, 100)).rejects.toThrow(
      "temporary write failure"
    );

    await chat.abortScope(adapter, room, 100);

    let signal: AbortSignal | undefined;
    remote.chat.onNewMention(async (thread) => {
      await remote.chat.addCancellationScope(remote.adapter, room, 50);
      signal = thread.signal;
    });
    await remote.chat.processMessage(
      remote.adapter,
      origin,
      createTestMessage("a", "hello", { isMention: true })
    );
    expect(signal?.aborted).toBe(true);
  });
});

describe("queued messages cancelled by a stop", () => {
  /** A worker whose message IDs are the times the messages were sent. */
  function queueWorker(
    state: StateAdapter,
    concurrency: ConcurrencyStrategy | ConcurrencyConfig
  ) {
    const adapter = {
      ...createMockAdapter("slack"),
      getConcurrencyScope: () => "T1",
      getMessageCancellationScope: (message: { id: string }) => ({
        id: room,
        startedAt: Number(message.id),
      }),
      supportsTurnCancellation: true,
    };
    const chat = new Chat({
      adapters: { slack: adapter },
      userName: "bot",
      state,
      concurrency,
      logger: mockLogger,
    });
    const handled: { id: string; skipped: string[] }[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    chat.onNewMention(async (_thread, message, context?: MessageContext) => {
      handled.push({
        id: message.id,
        skipped: context?.skipped.map((skipped) => skipped.id) ?? [],
      });
      if (handled.length === 1) {
        await held;
      }
    });
    const send = (time: number) =>
      chat.processMessage(
        adapter,
        origin,
        createTestMessage(String(time), "hello", {
          threadId: origin,
          isMention: true,
        })
      );
    return { adapter, chat, handled, release, send };
  }

  beforeEach(() => {
    vi.mocked(mockLogger.info).mockClear();
    vi.mocked(mockLogger.warn).mockClear();
  });

  it.each([
    ["the stop arrives before the messages", "before"],
    ["the stop arrives after the messages are queued", "after"],
  ])("runs a message sent after the stop when an earlier one is queued behind it and %s", async (_name, stopArrives) => {
    const state = createMockState();
    const { adapter, chat, handled, release, send } = queueWorker(
      state,
      "queue"
    );
    const stop = () => chat.abortScope(adapter, room, 4);
    const first = send(1);
    await vi.waitFor(() => expect(handled).toHaveLength(1));
    if (stopArrives === "before") {
      await stop();
    }
    // The message sent at 5 is delivered before the one sent at 3.
    await send(5);
    await send(3);
    if (stopArrives === "after") {
      await stop();
    }
    release();
    await first;

    expect(handled).toEqual([
      { id: "1", skipped: [] },
      { id: "5", skipped: [] },
    ]);
    expect(mockLogger.info).toHaveBeenCalledWith(
      "message-cancelled",
      expect.objectContaining({ messageId: "3", threadId: origin })
    );
  });

  it.each([
    "queue",
    "debounce",
    "burst",
  ] as const)("%s drains a new arrival while filtering a fully cancelled batch", async (strategy) => {
    const state = createMockState();
    const { adapter, chat, handled, release, send } = queueWorker(state, {
      strategy,
      debounceMs: 10,
    });
    await chat.abortScope(adapter, room, 4);
    const get = vi.mocked(state.get).getMockImplementation();
    let arrived = false;
    vi.mocked(state.get).mockImplementation(async (key: string) => {
      if (!arrived && key.startsWith("abort-scope:")) {
        // The worker has dequeued the last entry but still owns the lock.
        arrived = true;
        await send(5);
      }
      return await get?.(key);
    });
    if (strategy === "queue") {
      const first = send(1);
      try {
        await vi.waitFor(() => expect(handled).toHaveLength(1));
        await send(3);
      } finally {
        release();
        await first;
      }
    } else {
      release();
      await send(3);
    }
    expect(handled.at(-1)).toEqual({ id: "5", skipped: [] });
  });

  it("drops every queued message sent before the stop", async () => {
    const state = createMockState();
    const { adapter, chat, handled, release, send } = queueWorker(
      state,
      "queue"
    );
    const first = send(1);
    await vi.waitFor(() => expect(handled).toHaveLength(1));
    await send(2);
    await send(3);
    await chat.abortScope(adapter, room, 4);
    release();
    await first;

    expect(handled).toEqual([{ id: "1", skipped: [] }]);
  });

  it("debounces to a message sent after the stop when a cancelled one arrives last", async () => {
    const state = createMockState();
    const { adapter, chat, handled, release, send } = queueWorker(state, {
      strategy: "debounce",
      debounceMs: 100,
    });
    release();
    await chat.abortScope(adapter, room, 4);
    const first = send(5);
    await vi.waitFor(() => expect(state.enqueue).toHaveBeenCalledTimes(1));
    // The message sent at 3 is delivered inside the debounce window.
    await send(3);
    await first;

    expect(handled).toEqual([{ id: "5", skipped: [] }]);
    expect(mockLogger.info).toHaveBeenCalledWith(
      "message-cancelled",
      expect.objectContaining({ messageId: "3" })
    );
  });

  it.each([
    "queue",
    "debounce",
    "burst",
  ] as const)("%s does not revive skipped messages after abortTurn during turn setup", async (strategy) => {
    const state = createMockState();
    const { adapter, chat, handled, release, send } = queueWorker(state, {
      strategy,
      debounceMs: 10,
    });
    const prepared: string[] = [];
    Object.assign(adapter, {
      runMessageTurn: async (
        thread: { signal: AbortSignal },
        message: { id: string },
        _hasMention: boolean,
        dispatch: () => Promise<boolean>
      ) => {
        prepared.push(message.id);
        if (message.id === "3") {
          await chat.abortTurn(origin);
        }
        return thread.signal.aborted ? true : await dispatch();
      },
    });
    const first = send(1);
    try {
      await vi.waitFor(() => expect(handled).toHaveLength(1));
      await send(2);
      await send(3);
    } finally {
      release();
      await first;
    }
    expect(prepared).toEqual(["1", "3"]);
    expect(handled).toEqual([{ id: "1", skipped: [] }]);
  });

  it("runs the next newest message when a stop cancels the newest after it left the queue", async () => {
    const state = createMockState();
    const { adapter, chat, handled, release, send } = queueWorker(
      state,
      "queue"
    );
    // Bind each turn to the room, as an adapter does before its handlers run.
    // The stop arrives while the message sent at 3 is being bound.
    Object.assign(adapter, {
      runMessageTurn: async (
        thread: { signal: AbortSignal },
        message: { id: string },
        _hasMention: boolean,
        dispatch: () => Promise<boolean>
      ) => {
        if (message.id === "3") {
          await chat.abortScope(adapter, room, 4);
        }
        await chat.addCancellationScope(adapter, room, Number(message.id));
        return thread.signal.aborted ? true : await dispatch();
      },
    });
    const first = send(1);
    await vi.waitFor(() => expect(handled).toHaveLength(1));
    await send(2);
    await send(5);
    await send(3);
    release();
    await first;

    expect(handled).toEqual([
      { id: "1", skipped: [] },
      { id: "5", skipped: [] },
    ]);
  });

  it("keeps the earlier messages of a burst as skipped context across debounce windows", async () => {
    const state = createMockState();
    const { handled, release, send } = queueWorker(state, {
      strategy: "debounce",
      debounceMs: 60,
    });
    release();
    // A message arrives after the window's queue was read.
    vi.mocked(state.queueDepth).mockImplementationOnce(async () => {
      await send(6);
      return 1;
    });
    await send(5);

    expect(handled).toEqual([{ id: "6", skipped: ["5"] }]);
  });

  it("drops a message carried from an earlier debounce window when a stop cancels it", async () => {
    const state = createMockState();
    const { adapter, chat, handled, release, send } = queueWorker(state, {
      strategy: "debounce",
      debounceMs: 60,
    });
    release();
    // After the window's queue was read, a newer message and the stop arrive.
    vi.mocked(state.queueDepth).mockImplementationOnce(async () => {
      await send(5);
      await chat.abortScope(adapter, room, 4);
      return 1;
    });
    await send(3);

    expect(handled).toEqual([{ id: "5", skipped: [] }]);
    expect(mockLogger.info).toHaveBeenCalledWith(
      "message-cancelled",
      expect.objectContaining({ messageId: "3" })
    );
  });

  it("keeps the queue when the adapter cannot name a message's stop target", async () => {
    const state = createMockState();
    const { adapter, handled, release, send } = queueWorker(state, "queue");
    const scope = adapter.getMessageCancellationScope;
    adapter.getMessageCancellationScope = (message) => {
      if (message.id === "3") {
        throw new Error("Unknown thread");
      }
      return scope(message);
    };
    const first = send(1);
    await vi.waitFor(() => expect(handled).toHaveLength(1));
    await send(2);
    await send(3);
    await send(5);
    release();
    await first;

    expect(handled).toEqual([
      { id: "1", skipped: [] },
      { id: "5", skipped: ["2", "3"] },
    ]);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Could not read cancellation state for queued message",
      expect.objectContaining({ messageId: "3" })
    );
  });

  it("keeps a queued message when the stop cannot be read", async () => {
    const state = createMockState();
    const { adapter, chat, handled, release, send } = queueWorker(
      state,
      "queue"
    );
    const first = send(1);
    await vi.waitFor(() => expect(handled).toHaveLength(1));
    await send(3);
    await chat.abortScope(adapter, room, 4);
    const get = vi.mocked(state.get).getMockImplementation();
    vi.mocked(state.get).mockImplementation(async (key: string) => {
      if (key.startsWith("abort-scope:")) {
        throw new Error("State unavailable");
      }
      return await get?.(key);
    });
    release();
    await first;

    expect(handled).toEqual([
      { id: "1", skipped: [] },
      { id: "3", skipped: [] },
    ]);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Could not read cancellation state for queued message",
      expect.objectContaining({ messageId: "3" })
    );
  });

  it("keeps a stop for one hour unless the adapter asks for longer", async () => {
    const state = createMockState();
    const { adapter, chat } = queueWorker(state, "queue");
    await chat.abortScope(adapter, room, 4);
    await chat.abortScope(adapter, "room:long", 4, 8 * 60 * 60 * 1000);

    expect(vi.mocked(state.setMax).mock.calls.map((call) => call[2])).toEqual([
      60 * 60 * 1000,
      8 * 60 * 60 * 1000,
    ]);
  });
});
