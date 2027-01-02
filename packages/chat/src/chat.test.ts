import { inspect } from "node:util";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

const ANY_REGEX = /.*/;
const HELP_REGEX = /help/i;
const HELLO_REGEX = /hello/i;
const GLOBAL_HELP_REGEX = /help/g;
const FROZEN_HELP_REGEX = Object.freeze(/help/i);
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CALLBACK_SECRET = "s3cr3t-webhook-token";
const RECEIPT_KEY_PREFIX = "chat:callback-receipt:";

// Every argument the shared logger received, with Errors expanded, so a
// secret anywhere in a message, context object, or error shows up.
function loggedText(): string {
  return inspect(
    [mockLogger.debug, mockLogger.info, mockLogger.warn, mockLogger.error].map(
      (fn) => (fn as Mock).mock.calls
    ),
    { depth: 10 }
  );
}

function clearLogger(): void {
  for (const fn of [
    mockLogger.debug,
    mockLogger.info,
    mockLogger.warn,
    mockLogger.error,
  ]) {
    (fn as Mock).mockClear();
  }
}

async function* chunks(): AsyncGenerator<string> {
  yield "Hello";
}

import { readCallbackReceipt } from "./callback-url";
import { Chat } from "./chat";
import { activeConversation } from "./context";
import { getEmoji } from "./emoji";
import { ChatError, LockError } from "./errors";
import { jsx } from "./jsx-runtime";
import { Message } from "./message";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
  type MockStateAdapter,
  mockLogger,
} from "./mock-adapter";
import { Modal, type ModalElement, TextInput } from "./modals";
import type {
  ActionEvent,
  Adapter,
  Lock,
  MentionHandler,
  ModalSubmitEvent,
  ReactionEvent,
  StateAdapter,
  Thread,
  WebhookOptions,
} from "./types";

describe("Chat", () => {
  let chat: Chat<{ slack: Adapter }>;
  let mockAdapter: Adapter;
  let mockState: StateAdapter;

  beforeEach(async () => {
    mockAdapter = createMockAdapter("slack");
    mockState = createMockState();

    chat = new Chat({
      userName: "testbot",
      adapters: { slack: mockAdapter },
      state: mockState,
      logger: mockLogger,
    });

    // Trigger initialization by calling webhooks
    await chat.webhooks.slack(
      new Request("http://test.com", { method: "POST" })
    );
  });

  it("should initialize adapters", () => {
    expect(mockAdapter.initialize).toHaveBeenCalledWith(chat);
    expect(mockState.connect).toHaveBeenCalled();
  });

  it("should return adapter by name", () => {
    expect(chat.getAdapter("slack")).toBe(mockAdapter);
  });

  it("should wire adapter on message for subject access", async () => {
    const subject = { type: "issue", id: "ENG-123", raw: {} };
    mockAdapter.fetchSubject = vi.fn().mockResolvedValue(subject);
    const handler = vi.fn<MentionHandler>();
    chat.onNewMention(handler);

    const raw = { issueId: "ENG-123" };
    const message = createTestMessage("msg-subject", "Hey @slack-bot test", {
      raw,
    });
    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      message
    );

    expect(handler).toHaveBeenCalledOnce();
    const receivedMessage = handler.mock.calls[0][1];
    await expect(receivedMessage.subject).resolves.toEqual(subject);
    expect(mockAdapter.fetchSubject).toHaveBeenCalledExactlyOnceWith(raw);
  });

  it("should disconnect adapters during shutdown", async () => {
    await chat.shutdown();

    expect(mockAdapter.disconnect).toHaveBeenCalledTimes(1);
    expect(mockState.disconnect).toHaveBeenCalledTimes(1);
  });

  it("should disconnect adapter before state adapter during shutdown", async () => {
    await chat.shutdown();

    const adapterDisconnectCall = (
      mockAdapter.disconnect as ReturnType<typeof vi.fn>
    ).mock.invocationCallOrder[0];
    const stateDisconnectCall = (
      mockState.disconnect as ReturnType<typeof vi.fn>
    ).mock.invocationCallOrder[0];
    expect(adapterDisconnectCall).toBeLessThan(stateDisconnectCall);
  });

  it("should allow adapters without disconnect during shutdown", async () => {
    const adapterWithoutDisconnect: Adapter = {
      ...createMockAdapter("slack"),
      disconnect: undefined,
    };
    const state = createMockState();
    const localChat = new Chat({
      userName: "testbot",
      adapters: { slack: adapterWithoutDisconnect },
      state,
      logger: mockLogger,
    });

    await localChat.webhooks.slack(
      new Request("http://test.com", { method: "POST" })
    );
    await expect(localChat.shutdown()).resolves.toBeUndefined();
    expect(state.disconnect).toHaveBeenCalledTimes(1);
  });

  it("should disconnect all adapters during shutdown", async () => {
    const slackAdapter = createMockAdapter("slack");
    const discordAdapter = createMockAdapter("discord");
    const state = createMockState();
    const multiAdapterChat = new Chat({
      userName: "testbot",
      adapters: { slack: slackAdapter, discord: discordAdapter },
      state,
      logger: mockLogger,
    });

    await multiAdapterChat.webhooks.slack(
      new Request("http://test.com", { method: "POST" })
    );
    await multiAdapterChat.shutdown();

    expect(slackAdapter.disconnect).toHaveBeenCalledTimes(1);
    expect(discordAdapter.disconnect).toHaveBeenCalledTimes(1);
    expect(state.disconnect).toHaveBeenCalledTimes(1);
  });

  it("should continue shutdown even if an adapter disconnect fails", async () => {
    const failingAdapter = createMockAdapter("slack");
    const healthyAdapter = createMockAdapter("discord");
    (failingAdapter.disconnect as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("connection lost")
    );
    const state = createMockState();
    const multiAdapterChat = new Chat({
      userName: "testbot",
      adapters: { slack: failingAdapter, discord: healthyAdapter },
      state,
      logger: mockLogger,
    });

    await multiAdapterChat.webhooks.slack(
      new Request("http://test.com", { method: "POST" })
    );
    await expect(multiAdapterChat.shutdown()).resolves.toBeUndefined();

    expect(healthyAdapter.disconnect).toHaveBeenCalledTimes(1);
    expect(state.disconnect).toHaveBeenCalledTimes(1);
  });

  it("routes a dynamic webhook by configured key with the original request and options", async () => {
    const discord = createMockAdapter("discord");
    const bot = new Chat({
      userName: "testbot",
      adapters: { slack: createMockAdapter("slack"), support: discord },
      state: createMockState(),
      logger: mockLogger,
    });
    const request = new Request("https://example.com/webhooks/support");
    const options = { waitUntil: vi.fn() };
    const response = new Response("challenge", { status: 202 });
    vi.mocked(discord.handleWebhook).mockResolvedValue(response);

    expect(bot.getWebhook("discord")).toBeUndefined();
    const handler = bot.getWebhook("support");
    expect(handler).toBe(bot.webhooks.support);
    expect(discord.initialize).not.toHaveBeenCalled();
    expect(await handler?.(request, options)).toBe(response);
    expect(discord.initialize).toHaveBeenCalledExactlyOnceWith(bot);
    expect(discord.handleWebhook).toHaveBeenCalledExactlyOnceWith(
      request,
      options
    );
  });

  it.each([
    "unknown",
    "Slack",
    "constructor",
    "toString",
    "__proto__",
  ])("does not route unregistered webhook key %s", (key) => {
    expect(chat.getWebhook("slack")).toBe(chat.webhooks.slack);
    expect(chat.getWebhook(key)).toBeUndefined();
  });

  it("routes an explicitly configured __proto__ key", async () => {
    const adapter = createMockAdapter("slack");
    const bot = new Chat({
      userName: "testbot",
      adapters: { ["__proto__"]: adapter },
      state: createMockState(),
      logger: mockLogger,
    });
    const request = new Request("https://example.com/webhooks/__proto__");
    await bot.getWebhook("__proto__")?.(request);
    expect(adapter.handleWebhook).toHaveBeenCalledExactlyOnceWith(
      request,
      undefined
    );
  });

  it("should preserve null fallback streaming placeholder config", async () => {
    mockAdapter.stream = undefined;

    const customChat = new Chat({
      userName: "testbot",
      adapters: { slack: mockAdapter },
      state: mockState,
      logger: mockLogger,
      fallbackStreamingPlaceholderText: null,
    });

    await customChat.webhooks.slack(
      new Request("http://test.com", { method: "POST" })
    );

    // Use a mention handler to exercise the full Chat → Thread pipeline
    customChat.onNewMention(async (_thread, _message) => {
      await _thread.post({
        async *[Symbol.asyncIterator]() {
          yield "H";
          yield "i";
        },
      });
    });

    const message = createTestMessage("msg-1", "Hey @slack-bot help me");
    await customChat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      message
    );

    expect(mockAdapter.postMessage).not.toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      "..."
    );
    expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
      "slack:C123:1234.5678",
      "msg-1",
      { markdown: "Hi" }
    );
  });

  it("should call onNewMention handler when bot is mentioned", async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMention(handler);

    // Note: mockAdapter has userName "slack-bot", so we mention that
    const message = createTestMessage("msg-1", "Hey @slack-bot help me");

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      message
    );

    expect(handler).toHaveBeenCalled();
    expect(mockState.acquireLock).toHaveBeenCalled();
    expect(mockState.releaseLock).toHaveBeenCalled();
  });

  it("should call onNewMention for newline-separated GitHub bot mentions", async () => {
    const githubAdapter = {
      ...createMockAdapter("github"),
      userName: "test-bot",
    };
    const state = createMockState();
    const githubChat = new Chat({
      userName: "fallback-bot",
      adapters: { github: githubAdapter },
      state,
      logger: mockLogger,
    });

    await githubChat.webhooks.github(
      new Request("http://test.com", { method: "POST" })
    );

    const handler = vi.fn().mockResolvedValue(undefined);
    githubChat.onNewMention(handler);

    const message = createTestMessage("msg-1", "@test-bot\nhi there");

    await githubChat.handleIncomingMessage(
      githubAdapter,
      "github:acme/app:42",
      message
    );

    expect(handler).toHaveBeenCalled();
    const [, receivedMessage] = handler.mock.calls[0];
    expect(receivedMessage.isMention).toBe(true);
  });

  it("should not call onNewMention for concatenated GitHub bot mention text", async () => {
    const githubAdapter = {
      ...createMockAdapter("github"),
      userName: "test-bot",
    };
    const state = createMockState();
    const githubChat = new Chat({
      userName: "fallback-bot",
      adapters: { github: githubAdapter },
      state,
      logger: mockLogger,
    });

    await githubChat.webhooks.github(
      new Request("http://test.com", { method: "POST" })
    );

    const handler = vi.fn().mockResolvedValue(undefined);
    githubChat.onNewMention(handler);

    const message = createTestMessage("msg-1", "@test-bothi there");

    await githubChat.handleIncomingMessage(
      githubAdapter,
      "github:acme/app:42",
      message
    );

    expect(handler).not.toHaveBeenCalled();
  });

  it("should call onSubscribedMessage handler for subscribed threads", async () => {
    const mentionHandler = vi.fn().mockResolvedValue(undefined);
    const subscribedHandler = vi.fn().mockResolvedValue(undefined);

    chat.onNewMention(mentionHandler);
    chat.onSubscribedMessage(subscribedHandler);

    // Subscribe to the thread
    await mockState.subscribe("slack:C123:1234.5678");

    const message = createTestMessage("msg-1", "Follow up message");

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      message
    );

    expect(subscribedHandler).toHaveBeenCalled();
    expect(mentionHandler).not.toHaveBeenCalled();
  });

  it("should skip messages from self", async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMention(handler);

    const message = createTestMessage("msg-1", "I am the bot", {
      author: {
        userId: "BOT",
        userName: "testbot",
        fullName: "Test Bot",
        isBot: true,
        isMe: true,
      },
    });

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      message
    );

    expect(handler).not.toHaveBeenCalled();
  });

  it("should return an awaitable Promise from processMessage", async () => {
    let resolveHandler: () => void = () => {
      throw new Error("resolveHandler not assigned");
    };
    const handlerStarted = vi.fn();
    chat.onNewMention(async () => {
      handlerStarted();
      await new Promise<void>((r) => {
        resolveHandler = r;
      });
    });

    const message = createTestMessage("msg-await-1", "Hey @slack-bot ping");
    const task = chat.processMessage(
      mockAdapter,
      "slack:C123:await.1",
      message
    );

    expect(task).toBeInstanceOf(Promise);

    // Yield so the handler kicks off but cannot complete until we resolve.
    await new Promise((r) => setTimeout(r, 0));
    expect(handlerStarted).toHaveBeenCalled();

    let resolved = false;
    const tracker = task.then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(resolved).toBe(false);

    resolveHandler();
    await tracker;
    expect(resolved).toBe(true);
  });

  it("should optionally propagate handler errors through waitUntil", async () => {
    const handlerError = new Error("handler failed");
    const fail = vi.fn().mockRejectedValue(handlerError);
    const user = {
      userId: "U123",
      userName: "user",
      fullName: "Test User",
      isBot: false,
      isMe: false,
    };
    const errorSpy = mockLogger.error as ReturnType<typeof vi.fn>;

    chat.onNewMention(fail);
    chat.onAction("fail", fail);
    chat.onSlashCommand("/fail", fail);

    const dispatches: Array<{
      kind: string;
      direct: "fulfilled" | "rejected" | "void";
      logMessage: string;
      metadata: (suffix: string) => Record<string, unknown>;
      dispatch: (
        options: WebhookOptions,
        suffix: string
      ) => Promise<void> | void;
    }> = [
      {
        kind: "message",
        direct: "rejected",
        logMessage: "Message processing error",
        metadata: (suffix) => ({
          error: handlerError,
          threadId: `slack:C123:${suffix}`,
        }),
        dispatch: (options, suffix) =>
          chat.processMessage(
            mockAdapter,
            `slack:C123:${suffix}`,
            createTestMessage(`msg-${suffix}`, "Hey @slack-bot fail"),
            options
          ),
      },
      {
        kind: "action",
        direct: "rejected",
        logMessage: "Action processing error",
        metadata: (suffix) => ({
          error: handlerError,
          actionId: "fail",
          messageId: suffix,
        }),
        dispatch: (options, suffix) =>
          chat.processAction(
            {
              actionId: "fail",
              user,
              messageId: suffix,
              threadId: `slack:C123:${suffix}`,
              adapter: mockAdapter,
              raw: {},
            },
            options
          ),
      },
      {
        kind: "command",
        direct: "rejected",
        logMessage: "Slash command processing error",
        metadata: (suffix) => ({
          error: handlerError,
          command: "/fail",
          text: suffix,
        }),
        dispatch: (options, suffix) =>
          chat.processSlashCommand(
            {
              command: "/fail",
              text: suffix,
              user,
              adapter: mockAdapter,
              raw: {},
              channelId: "slack:C123",
            },
            options
          ),
      },
    ];

    for (const dispatch of dispatches) {
      for (const propagateHandlerErrors of [false, true]) {
        errorSpy.mockClear();
        const tasks: Promise<unknown>[] = [];
        const suffix = `${dispatch.kind}-${propagateHandlerErrors}`;
        const returned = dispatch.dispatch(
          {
            waitUntil: (task) => tasks.push(task),
            ...(propagateHandlerErrors && { propagateHandlerErrors: true }),
          },
          suffix
        );
        const [direct] = await Promise.allSettled([returned]);
        const [background] = await Promise.allSettled(tasks);

        expect(tasks).toHaveLength(1);
        expect(returned === undefined ? "void" : direct.status).toBe(
          dispatch.direct
        );
        if (direct.status === "rejected") {
          expect(direct.reason).toBe(handlerError);
        }
        expect(background.status).toBe(
          propagateHandlerErrors ? "rejected" : "fulfilled"
        );
        if (background.status === "rejected") {
          expect(background.reason).toBe(handlerError);
        }
        expect(errorSpy).toHaveBeenCalledWith(
          dispatch.logMessage,
          dispatch.metadata(suffix)
        );
      }
    }
  });

  it("aborts an active thread signal from another Chat instance", async () => {
    const sharedState = createMockState();
    const cancellableAdapter = {
      ...mockAdapter,
      supportsTurnCancellation: true,
    };
    const processingChat = new Chat({
      userName: "testbot",
      adapters: { slack: cancellableAdapter },
      state: sharedState,
      logger: mockLogger,
    });
    const stoppingChat = new Chat({
      userName: "testbot",
      adapters: {
        slack: {
          ...createMockAdapter("slack"),
          supportsTurnCancellation: true,
        },
      },
      state: sharedState,
      logger: mockLogger,
    });
    const threadId = "slack:C123:agent-stop.1";
    let signal: AbortSignal | undefined;
    let notifyStarted: () => void = () => {
      throw new Error("notifyStarted not assigned");
    };
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });

    processingChat.onNewMention(async (thread) => {
      signal = thread.signal;
      notifyStarted();
      await new Promise<void>((resolve) => {
        if (thread.signal.aborted) {
          resolve();
          return;
        }
        thread.signal.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
    });

    const message = createTestMessage("agent-stop-message", "@testbot stop");
    message.isMention = true;
    const processing = processingChat.processMessage(
      cancellableAdapter,
      threadId,
      message
    );
    await started;

    await stoppingChat.abortTurn(threadId);
    await processing;

    expect(signal?.aborted).toBe(true);
  });

  it("should dispatch message updates without normal message routing", async () => {
    const updateHandler = vi.fn().mockResolvedValue(undefined);
    const mentionHandler = vi.fn().mockResolvedValue(undefined);
    chat.onMessageUpdated(updateHandler);
    chat.onNewMention(mentionHandler);

    const message = createTestMessage("msg-update-1", "Edited @slack-bot");
    message.metadata.edited = true;
    message.metadata.editedAt = new Date("2026-05-21T12:00:00.000Z");

    const previousMessage = createTestMessage(
      "msg-update-1",
      "Original @slack-bot"
    );

    await chat.processMessageUpdated({
      adapter: mockAdapter,
      message,
      previousMessage,
      threadId: "slack:C123:update.1",
    });

    expect(updateHandler).toHaveBeenCalledTimes(1);
    expect(updateHandler.mock.calls[0][0].id).toBe("slack:C123:update.1");
    expect(updateHandler.mock.calls[0][1]).toBe(message);
    expect(updateHandler.mock.calls[0][2]).toBe(previousMessage);
    expect(mentionHandler).not.toHaveBeenCalled();
  });

  it("should dispatch message deletes with normalized event data", async () => {
    const deleteHandler = vi.fn().mockResolvedValue(undefined);
    chat.onMessageDeleted(deleteHandler);

    await chat.processMessageDeleted({
      adapter: mockAdapter,
      channelId: "C123",
      deletedAt: new Date("2026-05-21T12:00:00.000Z"),
      messageId: "1234.5678",
      raw: { subtype: "message_deleted" },
      threadId: "slack:C123:1234.5678",
    });

    expect(deleteHandler).toHaveBeenCalledWith({
      adapter: mockAdapter,
      channelId: "C123",
      deletedAt: new Date("2026-05-21T12:00:00.000Z"),
      messageId: "1234.5678",
      platform: "slack",
      raw: { subtype: "message_deleted" },
      threadId: "slack:C123:1234.5678",
    });
  });

  describe("message deduplication", () => {
    it("lets transports own deduplication when retrying admission", async () => {
      const failure = new Error("Admission failed");
      const handler = vi.fn().mockRejectedValueOnce(failure);
      chat.onNewMention(handler);
      const message = createTestMessage("retry", "Hey @slack-bot help");
      const dispatch = () =>
        chat.processMessage(mockAdapter, "slack:C123:1234.5678", message, {
          deduplicate: false,
        });

      await expect(dispatch()).rejects.toBe(failure);
      await dispatch();
      expect(handler).toHaveBeenCalledTimes(2);
      expect(mockState.setIfNotExists).not.toHaveBeenCalledWith(
        "dedupe:slack:retry",
        expect.anything(),
        expect.anything()
      );
    });

    it("should skip duplicate messages with the same id", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      const message1 = createTestMessage("msg-1", "Hey @slack-bot help");
      const message2 = createTestMessage("msg-1", "Hey @slack-bot help");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message1
      );
      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message2
      );

      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("should use default dedupe TTL of 10 minutes", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      const message = createTestMessage("msg-1", "Hey @slack-bot help");
      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(mockState.setIfNotExists).toHaveBeenCalledWith(
        "dedupe:slack:msg-1",
        true,
        600_000
      );
    });

    it("should use custom dedupeTtlMs when configured", async () => {
      const customChat = new Chat({
        userName: "testbot",
        adapters: { slack: mockAdapter },
        state: mockState,
        logger: mockLogger,
        dedupeTtlMs: 300_000,
      });

      await customChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      customChat.onNewMention(handler);

      const message = createTestMessage("msg-2", "Hey @slack-bot help");
      await customChat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(mockState.setIfNotExists).toHaveBeenCalledWith(
        "dedupe:slack:msg-2",
        true,
        300_000
      );
    });

    it("should use atomic setIfNotExists for deduplication", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      const message = createTestMessage("msg-1", "Hey @slack-bot help");
      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      // Verify setIfNotExists was called (not separate get+set)
      expect(mockState.setIfNotExists).toHaveBeenCalledTimes(1);
      expect(mockState.get).not.toHaveBeenCalledWith(
        expect.stringContaining("dedupe:")
      );
    });

    it("should handle concurrent duplicates atomically", async () => {
      // Simulate the race: make setIfNotExists return false on second call
      let callCount = 0;
      (mockState.setIfNotExists as ReturnType<typeof vi.fn>).mockImplementation(
        async () => {
          callCount++;
          return callCount === 1;
        }
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      const msg1 = createTestMessage("ts-1", "Hey @slack-bot help");
      const msg2 = createTestMessage("ts-1", "Hey @slack-bot help");

      // Send both concurrently
      await Promise.allSettled([
        chat.handleIncomingMessage(mockAdapter, "slack:C123:ts-1", msg1),
        chat.handleIncomingMessage(mockAdapter, "slack:C123:ts-1", msg2),
      ]);

      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("should trigger onNewMention for message events containing a bot mention", async () => {
      // Simulates the Slack message.channels event (not app_mention) that
      // contains <@BOT_ID> — detectMention should still identify it
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      const message = createTestMessage("msg-1", "Hey @slack-bot help");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("should not trigger onNewMention when message event has no bot mention", async () => {
      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      const patternHandler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(mentionHandler);
      chat.onNewMessage(HELLO_REGEX, patternHandler);

      const message = createTestMessage("msg-1", "hello everyone");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(mentionHandler).not.toHaveBeenCalled();
      expect(patternHandler).toHaveBeenCalledTimes(1);
    });

    it("should not trigger onNewMention when a bot with a hyphen-suffixed name is mentioned", async () => {
      // @slack-bot should not react when @slack-bot-dev is mentioned
      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(mentionHandler);

      const message = createTestMessage("msg-1", "Hey @slack-bot-dev help me");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(mentionHandler).not.toHaveBeenCalled();
    });

    it("should not trigger onNewMention when a hyphen-suffixed user ID is mentioned", async () => {
      // Bot with ID UBOT123 should not react when @UBOT123-canary is mentioned
      const adapterWithId = {
        ...createMockAdapter("slack"),
        botUserId: "UBOT123",
      };
      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(mentionHandler);

      const message = createTestMessage("msg-1", "deploy @UBOT123-canary now");

      await chat.handleIncomingMessage(
        adapterWithId,
        "slack:C123:1234.5678",
        message
      );

      expect(mentionHandler).not.toHaveBeenCalled();
    });
  });

  it("should match message patterns", async () => {
    const helpHandler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMessage(HELP_REGEX, helpHandler);

    const message = createTestMessage("msg-1", "Can someone help me?");

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      message
    );

    expect(helpHandler).toHaveBeenCalled();
  });

  it("should call an unfiltered handler for messages without text", async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMessage(handler);

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      createTestMessage("msg-1", "", {
        attachments: [
          {
            type: "file",
            url: "https://example.com/report.pdf",
            name: "report.pdf",
          },
        ],
      })
    );

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("should run unfiltered and pattern handlers in registration order", async () => {
    const calls: string[] = [];
    const unfilteredHandler = vi.fn().mockImplementation(async () => {
      calls.push("unfiltered");
    });
    const patternHandler = vi.fn().mockImplementation(async () => {
      calls.push("pattern");
    });
    chat.onNewMessage(unfilteredHandler);
    chat.onNewMessage(HELLO_REGEX, patternHandler);

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      createTestMessage("msg-1", "hello")
    );

    expect(unfilteredHandler).toHaveBeenCalledTimes(1);
    expect(patternHandler).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["unfiltered", "pattern"]);
  });

  it("should match a global regex pattern on consecutive messages", async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMessage(GLOBAL_HELP_REGEX, handler);

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      createTestMessage("msg-1", "help")
    );
    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      createTestMessage("msg-2", "help")
    );

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("should match a frozen non-global regex pattern", async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMessage(FROZEN_HELP_REGEX, handler);

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      createTestMessage("msg-1", "help")
    );

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("should not call an unfiltered handler for DMs handled by onDirectMessage", async () => {
    const unfilteredHandler = vi.fn().mockResolvedValue(undefined);
    const dmHandler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMessage(unfilteredHandler);
    chat.onDirectMessage(dmHandler);

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:DU123:1234.5678",
      createTestMessage("msg-dm", "hello")
    );

    expect(dmHandler).toHaveBeenCalledTimes(1);
    expect(unfilteredHandler).not.toHaveBeenCalled();
  });

  it("should not call an unfiltered handler for DMs routed to onNewMention", async () => {
    const unfilteredHandler = vi.fn().mockResolvedValue(undefined);
    const mentionHandler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMessage(unfilteredHandler);
    chat.onNewMention(mentionHandler);

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:DU123:1234.5678",
      createTestMessage("msg-dm", "hello")
    );

    expect(mentionHandler).toHaveBeenCalledTimes(1);
    expect(unfilteredHandler).not.toHaveBeenCalled();
  });

  it("should not call an unfiltered handler for channel mentions", async () => {
    const unfilteredHandler = vi.fn().mockResolvedValue(undefined);
    const mentionHandler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMessage(unfilteredHandler);
    chat.onNewMention(mentionHandler);

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      createTestMessage("msg-mention", "hello", { isMention: true })
    );

    expect(mentionHandler).toHaveBeenCalledTimes(1);
    expect(unfilteredHandler).not.toHaveBeenCalled();
  });

  it("should not call an unfiltered handler in subscribed threads", async () => {
    const unfilteredHandler = vi.fn().mockResolvedValue(undefined);
    const subscribedHandler = vi.fn().mockResolvedValue(undefined);
    chat.onNewMessage(unfilteredHandler);
    chat.onSubscribedMessage(subscribedHandler);
    await mockState.subscribe("slack:C123:1234.5678");

    await chat.handleIncomingMessage(
      mockAdapter,
      "slack:C123:1234.5678",
      createTestMessage("msg-subscribed", "hello")
    );

    expect(subscribedHandler).toHaveBeenCalledTimes(1);
    expect(unfilteredHandler).not.toHaveBeenCalled();
  });

  describe("onNewMessage validation", () => {
    function captureError(register: () => void): unknown {
      try {
        register();
      } catch (error) {
        return error;
      }
      return undefined;
    }

    it("should throw when a handler is passed with a second argument", () => {
      const handler = vi.fn();
      const error = captureError(() =>
        (chat.onNewMessage as unknown as (a: unknown, b: unknown) => void).call(
          chat,
          handler,
          HELP_REGEX
        )
      );
      expect(error).toBeInstanceOf(ChatError);
      expect((error as ChatError).code).toBe("INVALID_PATTERN");
    });

    it("should throw when the first argument is not a RegExp or function", () => {
      const error = captureError(() =>
        (chat.onNewMessage as unknown as (a: unknown, b: unknown) => void).call(
          chat,
          "help",
          vi.fn()
        )
      );
      expect(error).toBeInstanceOf(ChatError);
      expect((error as ChatError).code).toBe("INVALID_PATTERN");
    });

    it("should throw when a pattern is passed without a handler function", () => {
      const error = captureError(() =>
        (
          chat.onNewMessage as unknown as (a: unknown, b?: unknown) => void
        ).call(chat, HELP_REGEX)
      );
      expect(error).toBeInstanceOf(ChatError);
      expect((error as ChatError).code).toBe("INVALID_HANDLER");
    });
  });

  describe("isMention property", () => {
    it("should set isMention=true when bot is mentioned", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      const message = createTestMessage("msg-1", "Hey @slack-bot help me");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(handler).toHaveBeenCalled();
      // The message passed to handler should have isMention set
      const [, receivedMessage] = handler.mock.calls[0];
      expect(receivedMessage.isMention).toBe(true);
    });

    it("should set isMention=false when bot is not mentioned", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMessage(HELP_REGEX, handler);

      const message = createTestMessage("msg-1", "I need help");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(handler).toHaveBeenCalled();
      const [, receivedMessage] = handler.mock.calls[0];
      expect(receivedMessage.isMention).toBe(false);
    });

    it.each([
      ["jane@slack-bot.com", "an email whose domain starts with the bot name"],
      ["foo.bar@slack-bot.com", "a dotted email local part"],
      ["foo-bar@slack-bot.com", "a hyphenated email local part"],
      ["https://user@slack-bot.com", "url userinfo"],
    ])("should not treat %s as a mention (%s)", async (text) => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMessage(ANY_REGEX, handler);

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-1", text)
      );

      expect(handler).toHaveBeenCalled();
      const [, receivedMessage] = handler.mock.calls[0];
      expect(receivedMessage.isMention).toBe(false);
    });

    it.each([
      ["@slack-bot help", "at the start"],
      ["hey @slack-bot", "after a space"],
      ["(@slack-bot)", "wrapped in parentheses"],
      ["cc:@slack-bot", "after a colon"],
      ["wait...@slack-bot", "after an ellipsis"],
    ])("should still detect %s as a mention (%s)", async (text) => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-1", text)
      );

      expect(handler).toHaveBeenCalled();
      const [, receivedMessage] = handler.mock.calls[0];
      expect(receivedMessage.isMention).toBe(true);
    });

    it("should set isMention=true in subscribed thread when mentioned", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onSubscribedMessage(handler);

      // Subscribe to the thread
      await mockState.subscribe("slack:C123:1234.5678");

      // Message with @mention
      const message = createTestMessage(
        "msg-1",
        "Hey @slack-bot what about this?"
      );

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(handler).toHaveBeenCalled();
      const [, receivedMessage] = handler.mock.calls[0];
      expect(receivedMessage.isMention).toBe(true);
    });

    it("should keep a definitive non-mention reported by the adapter", async () => {
      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      const messageHandler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(mentionHandler);
      chat.onNewMessage(ANY_REGEX, messageHandler);

      // The adapter inspected structured content and found no mention, even
      // though the flattened text contains @username (e.g. a code sample).
      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-1", "docs mention `@slack-bot` in a snippet", {
          isMention: false,
        })
      );

      expect(mentionHandler).not.toHaveBeenCalled();
      expect(messageHandler).toHaveBeenCalled();
      const [, receivedMessage] = messageHandler.mock.calls[0];
      expect(receivedMessage.isMention).toBe(false);
    });

    it("should keep a definitive mention reported by the adapter", async () => {
      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(mentionHandler);

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-1", "no resolvable mention text here", {
          isMention: true,
        })
      );

      expect(mentionHandler).toHaveBeenCalled();
      const [, receivedMessage] = mentionHandler.mock.calls[0];
      expect(receivedMessage.isMention).toBe(true);
    });
  });

  describe("onNewMention behavior in subscribed threads", () => {
    it("should NOT call onNewMention for mentions in subscribed threads", async () => {
      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      const subscribedHandler = vi.fn().mockResolvedValue(undefined);

      chat.onNewMention(mentionHandler);
      chat.onSubscribedMessage(subscribedHandler);

      // Subscribe to the thread first
      await mockState.subscribe("slack:C123:1234.5678");

      // Now send a message WITH @mention in the subscribed thread
      const message = createTestMessage(
        "msg-1",
        "Hey @slack-bot are you there?"
      );

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      // onSubscribedMessage should fire, NOT onNewMention
      expect(subscribedHandler).toHaveBeenCalled();
      expect(mentionHandler).not.toHaveBeenCalled();
    });

    it("should call onNewMention only for mentions in unsubscribed threads", async () => {
      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      const subscribedHandler = vi.fn().mockResolvedValue(undefined);

      chat.onNewMention(mentionHandler);
      chat.onSubscribedMessage(subscribedHandler);

      // Thread is NOT subscribed - send a message with @mention
      const message = createTestMessage("msg-1", "Hey @slack-bot help me");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      // onNewMention should fire, NOT onSubscribedMessage
      expect(mentionHandler).toHaveBeenCalled();
      expect(subscribedHandler).not.toHaveBeenCalled();
    });
  });

  describe("onDirectMessage", () => {
    it("should route DMs to directMessage handler with channel", async () => {
      const dmHandler = vi.fn().mockResolvedValue(undefined);
      const mentionHandler = vi.fn().mockResolvedValue(undefined);

      chat.onDirectMessage(dmHandler);
      chat.onNewMention(mentionHandler);

      const message = createTestMessage("msg-1", "Hello bot");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:DU123:1234.5678",
        message
      );

      expect(dmHandler).toHaveBeenCalled();
      expect(mentionHandler).not.toHaveBeenCalled();
      // Verify channel is passed as third argument
      const callArgs = dmHandler.mock.calls[0];
      expect(callArgs.length).toBeGreaterThanOrEqual(3);
      expect(callArgs[2]).toBeDefined();
      expect(callArgs[2].id).toBe("slack:DU123");
    });

    it("should fall through to onNewMention when no DM handlers registered", async () => {
      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(mentionHandler);

      const message = createTestMessage("msg-1", "Hello bot");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:DU123:1234.5678",
        message
      );

      expect(mentionHandler).toHaveBeenCalled();
    });

    it("should route subscribed DM threads to onDirectMessage, not onSubscribedMessage", async () => {
      const dmHandler = vi.fn().mockResolvedValue(undefined);
      const subscribedHandler = vi.fn().mockResolvedValue(undefined);

      chat.onDirectMessage(dmHandler);
      chat.onSubscribedMessage(subscribedHandler);

      await mockState.subscribe("slack:DU123:1234.5678");
      const message = createTestMessage("msg-1", "Follow up DM");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:DU123:1234.5678",
        message
      );

      expect(dmHandler).toHaveBeenCalled();
      expect(subscribedHandler).not.toHaveBeenCalled();
    });

    it("should not route non-DM mentions to directMessage handler", async () => {
      const dmHandler = vi.fn().mockResolvedValue(undefined);
      const mentionHandler = vi.fn().mockResolvedValue(undefined);

      chat.onDirectMessage(dmHandler);
      chat.onNewMention(mentionHandler);

      const message = createTestMessage("msg-1", "Hey @slack-bot help");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(mentionHandler).toHaveBeenCalled();
      expect(dmHandler).not.toHaveBeenCalled();
    });
  });

  describe("thread.isSubscribed()", () => {
    it("reflects unsubscribe and resubscribe within a subscribed handler", async () => {
      const message = createTestMessage("msg-1", "Follow up");
      await mockState.subscribe(message.threadId);
      const statuses: boolean[] = [];
      chat.onSubscribedMessage(async (thread) => {
        statuses.push(await thread.isSubscribed());
        await thread.unsubscribe();
        statuses.push(await thread.isSubscribed());
        await thread.subscribe();
        statuses.push(await thread.isSubscribed());
      });

      await chat.handleIncomingMessage(mockAdapter, message.threadId, message);

      expect(statuses).toEqual([true, false, true]);
    });

    it("should return true for subscribed threads", async () => {
      let capturedThread: { isSubscribed: () => Promise<boolean> } | null =
        null;
      const handler = vi.fn().mockImplementation(async (thread) => {
        capturedThread = thread;
      });
      chat.onSubscribedMessage(handler);

      await mockState.subscribe("slack:C123:1234.5678");
      const message = createTestMessage("msg-1", "Follow up");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(capturedThread).not.toBeNull();
      // In subscribed context, isSubscribed() should short-circuit to true
      const isSubscribed = await capturedThread?.isSubscribed();
      expect(isSubscribed).toBe(true);
    });

    it("should return false for unsubscribed threads", async () => {
      let capturedThread: { isSubscribed: () => Promise<boolean> } | null =
        null;
      const handler = vi.fn().mockImplementation(async (thread) => {
        capturedThread = thread;
      });
      chat.onNewMention(handler);

      const message = createTestMessage("msg-1", "Hey @slack-bot help");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(capturedThread).not.toBeNull();
      const isSubscribed = await capturedThread?.isSubscribed();
      expect(isSubscribed).toBe(false);
    });
  });

  describe("Reactions", () => {
    it("should call onReaction handler for all reactions", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onReaction(handler);

      const event: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"),
        rawEmoji: "+1",
        added: true,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(event);
      // Wait for async processing
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      // Verify the event includes thread and all original properties
      const receivedEvent = handler.mock.calls[0][0] as ReactionEvent;
      expect(receivedEvent.emoji).toBe(event.emoji);
      expect(receivedEvent.rawEmoji).toBe(event.rawEmoji);
      expect(receivedEvent.thread).toBeDefined();
    });

    it("runs reaction handlers only after a successful claim", async () => {
      const handler = vi.fn();
      chat.onReaction(handler);
      const process = (claim: () => Promise<boolean>) =>
        chat.processReaction(
          {
            emoji: getEmoji("thumbs_up"),
            rawEmoji: "+1",
            added: true,
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            messageId: "msg-1",
            threadId: "slack:C123:1234.5678",
            adapter: mockAdapter,
            raw: {},
          },
          { claim }
        );

      await process(async () => false);
      await expect(
        process(() => Promise.reject(new Error("State is down")))
      ).rejects.toThrow("State is down");
      expect(handler).not.toHaveBeenCalled();

      await process(async () => true);
      expect(handler).toHaveBeenCalledOnce();
    });

    it("should call onReaction handler for specific emoji", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onReaction(["thumbs_up", "heart"], handler);

      const thumbsUpEvent: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"),
        rawEmoji: "+1",
        added: true,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      const fireEvent: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("fire"),
        rawEmoji: "fire",
        added: true,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(thumbsUpEvent);
      chat.processReaction(fireEvent);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalledTimes(1);
      // Check the handler was called with thumbs_up emoji
      const receivedEvent = handler.mock.calls[0][0] as ReactionEvent;
      expect(receivedEvent.emoji).toBe(thumbsUpEvent.emoji);
    });

    it("should skip reactions from self", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onReaction(handler);

      const event: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"),
        rawEmoji: "+1",
        added: true,
        user: {
          userId: "BOT",
          userName: "testbot",
          fullName: "Test Bot",
          isBot: true,
          isMe: true,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).not.toHaveBeenCalled();
    });

    it("should match by rawEmoji when specified in filter", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      // Filter by raw emoji format
      chat.onReaction(["+1"], handler);

      const event: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"),
        rawEmoji: "+1",
        added: true,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      const receivedEvent = handler.mock.calls[0][0] as ReactionEvent;
      expect(receivedEvent.rawEmoji).toBe(event.rawEmoji);
    });

    it("should handle removed reactions", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onReaction(handler);

      const event: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"),
        rawEmoji: "+1",
        added: false,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      expect(handler.mock.calls[0][0].added).toBe(false);
    });

    it("should match Teams-style reactions (EmojiValue with string filter)", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      // Register with string filter (as done in bot.ts)
      chat.onReaction(["thumbs_up", "heart", "fire", "rocket"], handler);

      // Teams sends rawEmoji: "like" which gets normalized to EmojiValue with name: "thumbs_up"
      const teamsEvent: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"), // Normalized by fromTeams()
        rawEmoji: "like", // Teams format
        added: true,
        user: {
          userId: "29:abc123",
          userName: "unknown",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "1767297849909",
        threadId: "teams:abc:def",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(teamsEvent);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalledTimes(1);
      const receivedEvent = handler.mock.calls[0][0] as ReactionEvent;
      expect(receivedEvent.emoji).toBe(teamsEvent.emoji);
    });

    it("should match EmojiValue by object identity", async () => {
      const thumbsUp = getEmoji("thumbs_up");
      const handler = vi.fn().mockResolvedValue(undefined);
      // Register with EmojiValue object
      chat.onReaction([thumbsUp], handler);

      const event: Omit<ReactionEvent, "thread"> = {
        emoji: thumbsUp, // Same EmojiValue singleton
        rawEmoji: "like",
        added: true,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
    });

    it("should include thread property in ReactionEvent", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onReaction(handler);

      const event: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"),
        rawEmoji: "+1",
        added: true,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      const receivedEvent = handler.mock.calls[0][0] as ReactionEvent;
      // Verify thread is present and has expected properties
      expect(receivedEvent.thread).toBeDefined();
      expect(receivedEvent.thread.id).toBe("slack:C123:1234.5678");
      expect(typeof receivedEvent.thread.post).toBe("function");
      expect(typeof receivedEvent.thread.isSubscribed).toBe("function");
    });

    it("should allow posting from reaction thread", async () => {
      const handler = vi
        .fn()
        .mockImplementation(async (event: ReactionEvent) => {
          await event.thread.post("Thanks for the reaction!");
        });
      chat.onReaction(handler);

      const event: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"),
        rawEmoji: "+1",
        added: true,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(event);
      await new Promise((r) => setTimeout(r, 20));

      expect(handler).toHaveBeenCalled();
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "Thanks for the reaction!"
      );
    });

    it("should allow streaming from a reaction without message context", async () => {
      chat.onReaction(async (event) => {
        await event.thread.post(chunks());
      });

      const event: Omit<ReactionEvent, "thread"> = {
        emoji: getEmoji("thumbs_up"),
        rawEmoji: "+1",
        added: true,
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processReaction(event);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(mockAdapter.editMessage).toHaveBeenCalled();
    });
  });

  describe("Actions", () => {
    it("should call onAction handler for all actions", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onAction(handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "approve",
        value: "order-123",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      const receivedEvent = handler.mock.calls[0][0] as ActionEvent;
      expect(receivedEvent.actionId).toBe("approve");
      expect(receivedEvent.value).toBe("order-123");
      expect(receivedEvent.thread).toBeDefined();
    });

    it("should hand the card's input values to the handler", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onAction("approve", handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "approve",
        value: "order-123",
        values: { notes: "ship it" },
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      await chat.processAction(event, undefined);

      const receivedEvent = handler.mock.calls[0][0] as ActionEvent;
      expect(receivedEvent.values).toEqual({ notes: "ship it" });
    });

    it("should allow streaming from an action without message context", async () => {
      chat.onAction(async (event) => {
        await event.thread?.post(chunks());
      });

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "approve",
        value: "order-123",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      await chat.processAction(event, undefined);

      expect(mockAdapter.editMessage).toHaveBeenCalled();
    });

    it("should call onAction handler for specific action IDs", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onAction(["approve", "reject"], handler);

      const approveEvent: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "approve",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      const skipEvent: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "skip",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processAction(approveEvent, undefined);
      chat.processAction(skipEvent, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalledTimes(1);
      const receivedEvent = handler.mock.calls[0][0] as ActionEvent;
      expect(receivedEvent.actionId).toBe("approve");
    });

    it("should call onAction handler for single action ID", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onAction("approve", handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "approve",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
    });

    it("should skip actions from self", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onAction(handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "approve",
        user: {
          userId: "BOT",
          userName: "testbot",
          fullName: "Test Bot",
          isBot: true,
          isMe: true,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).not.toHaveBeenCalled();
    });

    it("should include thread property in ActionEvent", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onAction(handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "approve",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      const receivedEvent = handler.mock.calls[0][0] as ActionEvent;
      expect(receivedEvent.thread).toBeDefined();
      expect(receivedEvent.thread.id).toBe("slack:C123:1234.5678");
      expect(typeof receivedEvent.thread.post).toBe("function");
    });

    it("should allow posting from action thread", async () => {
      const handler = vi.fn().mockImplementation(async (event: ActionEvent) => {
        await event.thread.post("Action received!");
      });
      chat.onAction(handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "approve",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 20));

      expect(handler).toHaveBeenCalled();
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "Action received!"
      );
    });

    it("should provide openModal method that calls adapter.openModal", async () => {
      let capturedEvent: ActionEvent | undefined;
      const handler = vi.fn().mockImplementation(async (event: ActionEvent) => {
        capturedEvent = event;
      });
      chat.onAction(handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "open_form",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
        triggerId: "trigger-123",
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      expect(capturedEvent?.openModal).toBeDefined();

      // Call openModal with a ModalElement
      const modal: ModalElement = {
        type: "modal",
        callbackId: "test_modal",
        title: "Test Modal",
        children: [],
      };
      const result = await capturedEvent?.openModal(modal);

      // openModal should be called with triggerId, modal, and a contextId string
      expect(mockAdapter.openModal).toHaveBeenCalledWith(
        "trigger-123",
        modal,
        expect.any(String) // contextId (UUID)
      );
      expect(result).toEqual({ viewId: "V123" });

      // Verify context was stored in state (contextId is a UUID)
      const calls = (mockState.set as ReturnType<typeof vi.fn>).mock.calls;
      const modalContextCall = calls.find((c: unknown[]) =>
        (c[0] as string).startsWith("modal-context:")
      );
      expect(modalContextCall).toBeDefined();
      expect(modalContextCall?.[1]).toMatchObject({
        thread: expect.objectContaining({
          _type: "chat:Thread",
          id: "slack:C123:1234.5678",
        }),
      });
    });

    it("should convert JSX Modal to ModalElement in openModal", async () => {
      let capturedEvent: ActionEvent | undefined;
      const handler = vi.fn().mockImplementation(async (event: ActionEvent) => {
        capturedEvent = event;
      });
      chat.onAction(handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "open_form",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
        triggerId: "trigger-123",
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      // Call openModal with a JSX Modal element
      const jsxModal = jsx(Modal, {
        callbackId: "jsx_modal",
        title: "JSX Modal",
        children: [jsx(TextInput, { id: "name", label: "Name" })],
      });
      const result = await capturedEvent?.openModal(jsxModal);

      // Should have converted JSX to ModalElement before calling adapter
      // openModal should be called with triggerId, modal, and a contextId string
      expect(mockAdapter.openModal).toHaveBeenCalledWith(
        "trigger-123",
        expect.objectContaining({
          type: "modal",
          callbackId: "jsx_modal",
          title: "JSX Modal",
        }),
        expect.any(String) // contextId (UUID)
      );
      expect(result).toEqual({ viewId: "V123" });
    });

    it("should return undefined from openModal when triggerId is missing", async () => {
      let capturedEvent: ActionEvent | undefined;
      const handler = vi.fn().mockImplementation(async (event: ActionEvent) => {
        capturedEvent = event;
      });
      chat.onAction(handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "open_form",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: mockAdapter,
        raw: {},
        // No triggerId
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();

      const modal: ModalElement = {
        type: "modal",
        callbackId: "test_modal",
        title: "Test Modal",
        children: [],
      };
      const result = await capturedEvent?.openModal(modal);

      expect(result).toBeUndefined();
      expect(mockAdapter.openModal).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Cannot open modal: no triggerId available"
      );
    });

    it("should return undefined from openModal when adapter does not support modals", async () => {
      // Create adapter without openModal
      const adapterWithoutModals: Adapter = {
        ...mockAdapter,
        openModal: undefined,
      };

      let capturedEvent: ActionEvent | undefined;
      const handler = vi.fn().mockImplementation(async (event: ActionEvent) => {
        capturedEvent = event;
      });
      chat.onAction(handler);

      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "open_form",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C123:1234.5678",
        adapter: adapterWithoutModals,
        raw: {},
        triggerId: "trigger-123",
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();

      const modal: ModalElement = {
        type: "modal",
        callbackId: "test_modal",
        title: "Test Modal",
        children: [],
      };
      const result = await capturedEvent?.openModal(modal);

      expect(result).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Cannot open modal: slack does not support modals"
      );
    });

    it("should open modal when action has empty threadId (no thread context)", async () => {
      let capturedEvent: ActionEvent | undefined;
      const handler = vi.fn().mockImplementation(async (event: ActionEvent) => {
        capturedEvent = event;
      });
      chat.onAction(handler);

      // Home tab actions have no thread context → empty threadId
      const event: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "home_select_scope",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "",
        threadId: "",
        adapter: mockAdapter,
        raw: {},
        triggerId: "trigger-456",
      };

      chat.processAction(event, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      // thread should be null for empty threadId
      expect(capturedEvent?.thread).toBeNull();
      expect(capturedEvent?.openModal).toBeDefined();

      const modal: ModalElement = {
        type: "modal",
        callbackId: "select_scope_form",
        title: "Select a team",
        children: [],
      };
      const result = await capturedEvent?.openModal(modal);

      expect(mockAdapter.openModal).toHaveBeenCalledWith(
        "trigger-456",
        modal,
        expect.any(String)
      );
      expect(result).toEqual({ viewId: "V123" });

      // Modal context should store undefined thread
      const calls = (mockState.set as ReturnType<typeof vi.fn>).mock.calls;
      const modalContextCall = calls.find((c: unknown[]) =>
        (c[0] as string).startsWith("modal-context:")
      );
      expect(modalContextCall).toBeDefined();
      expect(modalContextCall?.[1]).toMatchObject({
        thread: undefined,
      });
    });

    it("should decode callbackUrl token and POST to it with a stored receipt", async () => {
      const cache = (mockState as MockStateAdapter).cache;
      let receiptAtPost: unknown;
      const mockFetch = vi.fn(async (_url: string, init: RequestInit) => {
        const { receipt } = JSON.parse(init.body as string);
        receiptAtPost = cache.get(`${RECEIPT_KEY_PREFIX}${receipt}`);
        return new Response("ok");
      });
      vi.stubGlobal("fetch", mockFetch);

      try {
        const handler = vi.fn().mockResolvedValue(undefined);
        chat.onAction("approve", handler);

        (mockState as MockStateAdapter).cache.set(
          "chat:callback:testtoken123",
          {
            actionId: "approve",
            url: "https://example.com/webhook/hook1",
            originalValue: "order-789",
            scope: { id: "slack:C123", type: "channel" },
          }
        );

        const event: Omit<ActionEvent, "thread" | "openModal"> = {
          actionId: "approve",
          value: "__cb:testtoken123",
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: "slack:C123:1234.5678",
          adapter: mockAdapter,
          raw: {},
        };

        await chat.processAction(event, undefined);

        expect(handler).toHaveBeenCalled();
        const receivedEvent = handler.mock.calls[0][0] as ActionEvent;
        expect(receivedEvent.value).toBe("order-789");

        expect(mockFetch).toHaveBeenCalledWith(
          "https://example.com/webhook/hook1",
          expect.objectContaining({
            method: "POST",
            headers: { "Content-Type": "application/json" },
          })
        );

        const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
        expect(body).toEqual({
          type: "action",
          actionId: "approve",
          value: "order-789",
          user: { id: "U123", name: "user" },
          threadId: "slack:C123:1234.5678",
          messageId: "msg-1",
          receipt: expect.stringMatching(UUID_REGEX),
        });

        const expectedReceipt = {
          url: "https://example.com/webhook/hook1",
          actionId: "approve",
          value: "order-789",
          user: { id: "U123", name: "user" },
          threadId: "slack:C123:1234.5678",
          messageId: "msg-1",
        };
        expect(receiptAtPost).toEqual(expectedReceipt);
        await expect(
          readCallbackReceipt(mockState, body.receipt, {
            url: "https://example.com/webhook/hook1",
            threadId: "slack:C123:1234.5678",
          })
        ).resolves.toEqual(expectedReceipt);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should skip the POST and restore the callback token when storing the receipt fails, then accept a retry", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);
      const set = mockState.set as Mock;
      const storeSet = set.getMockImplementation();
      const writeError = new Error("state down");
      // Only the first receipt write fails, so the retry can succeed.
      set.mockImplementation((key: string, ...rest: unknown[]) => {
        if (key.startsWith(RECEIPT_KEY_PREFIX)) {
          set.mockImplementation(storeSet);
          return Promise.reject(writeError);
        }
        return storeSet?.(key, ...rest);
      });
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onAction("approve", handler);
      clearLogger();

      try {
        const callbackUrl = `https://example.com/webhook/${CALLBACK_SECRET}`;
        const stored = {
          actionId: "approve",
          url: callbackUrl,
          scope: { id: "slack:C123:1234.5678", type: "thread" },
        };
        const cache = (mockState as MockStateAdapter).cache;
        cache.set("chat:callback:tokfail", stored);
        const click = () =>
          chat.processAction(
            {
              actionId: "approve",
              value: "__cb:tokfail",
              user: {
                userId: "U123",
                userName: "user",
                fullName: "Test User",
                isBot: false,
                isMe: false,
              },
              messageId: "msg-1",
              threadId: "slack:C123:1234.5678",
              adapter: mockAdapter,
              raw: {},
            },
            undefined
          );

        await click();

        expect(mockFetch).not.toHaveBeenCalled();
        expect(handler).toHaveBeenCalledOnce();
        expect(set).toHaveBeenCalledWith(
          "chat:callback:tokfail",
          stored,
          7 * 24 * 60 * 60 * 1000
        );
        expect(cache.get("chat:callback:tokfail")).toEqual(stored);
        expect(mockLogger.error).toHaveBeenCalledWith(
          "Button callbackUrl receipt write failed",
          {
            callbackOrigin: "https://example.com",
            actionId: "approve",
            error: writeError,
          }
        );
        expect(loggedText()).not.toContain(CALLBACK_SECRET);

        await click();

        expect(handler).toHaveBeenCalledTimes(2);
        expect(mockFetch).toHaveBeenCalledOnce();
        expect(mockFetch.mock.calls[0][0]).toBe(callbackUrl);
        const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
        await expect(
          readCallbackReceipt(mockState, body.receipt, {
            url: callbackUrl,
            threadId: "slack:C123:1234.5678",
          })
        ).resolves.toEqual({
          url: callbackUrl,
          actionId: "approve",
          user: { id: "U123", name: "user" },
          threadId: "slack:C123:1234.5678",
          messageId: "msg-1",
        });
        expect(cache.has("chat:callback:tokfail")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should log both failures without the URL's secret path when the token restore also fails", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);
      const set = mockState.set as Mock;
      const storeSet = set.getMockImplementation();
      const writeError = new Error("receipt write failed");
      const restoreError = new Error("restore failed");
      set.mockImplementation((key: string, ...rest: unknown[]) => {
        if (key.startsWith(RECEIPT_KEY_PREFIX)) {
          return Promise.reject(writeError);
        }
        if (key.startsWith("chat:callback:")) {
          return Promise.reject(restoreError);
        }
        return storeSet?.(key, ...rest);
      });
      clearLogger();

      try {
        (mockState as MockStateAdapter).cache.set("chat:callback:toklost", {
          actionId: "approve",
          url: `https://example.com/webhook/${CALLBACK_SECRET}`,
          scope: { id: "slack:C123:1234.5678", type: "thread" },
        });

        await expect(
          chat.processAction(
            {
              actionId: "approve",
              value: "__cb:toklost",
              user: {
                userId: "U123",
                userName: "user",
                fullName: "Test User",
                isBot: false,
                isMe: false,
              },
              messageId: "msg-1",
              threadId: "slack:C123:1234.5678",
              adapter: mockAdapter,
              raw: {},
            },
            undefined
          )
        ).resolves.toBeUndefined();

        expect(mockFetch).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(
          "Button callbackUrl receipt write failed",
          {
            callbackOrigin: "https://example.com",
            actionId: "approve",
            error: writeError,
          }
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          "Button callback token restore failed",
          {
            callbackOrigin: "https://example.com",
            actionId: "approve",
            error: restoreError,
          }
        );
        expect(loggedText()).not.toContain(CALLBACK_SECRET);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should forward the card's input values to the callbackUrl", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);

      try {
        (mockState as MockStateAdapter).cache.set("chat:callback:tokvals", {
          actionId: "approve",
          url: "https://example.com/webhook/hook3",
          originalValue: "order-789",
          scope: { id: "slack:C123", type: "channel" },
        });

        const event: Omit<ActionEvent, "thread" | "openModal"> = {
          actionId: "approve",
          value: "__cb:tokvals",
          // A card carrying a TextInput reports what was typed here, and a
          // callbackUrl flow has no handler to read it any other way.
          values: { notes: "ship it" },
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: "slack:C123:1234.5678",
          adapter: mockAdapter,
          raw: {},
        };

        await chat.processAction(event, undefined);

        const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
        expect(body).toMatchObject({
          type: "action",
          actionId: "approve",
          values: { notes: "ship it" },
        });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should omit values from the callbackUrl body when the card has none", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);

      try {
        (mockState as MockStateAdapter).cache.set("chat:callback:tokplain", {
          actionId: "approve",
          url: "https://example.com/webhook/hook4",
          scope: { id: "slack:C123", type: "channel" },
        });

        const event: Omit<ActionEvent, "thread" | "openModal"> = {
          actionId: "approve",
          value: "__cb:tokplain",
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: "slack:C123:1234.5678",
          adapter: mockAdapter,
          raw: {},
        };

        await chat.processAction(event, undefined);

        const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
        expect(body).not.toHaveProperty("values");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should decode callbackUrl token with no original value", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);

      try {
        const handler = vi.fn().mockResolvedValue(undefined);
        chat.onAction(handler);

        (mockState as MockStateAdapter).cache.set("chat:callback:tok999", {
          actionId: "deny",
          url: "https://example.com/webhook/hook2",
          scope: { id: "slack:C123:1234.5678", type: "thread" },
        });

        const event: Omit<ActionEvent, "thread" | "openModal"> = {
          actionId: "deny",
          value: "__cb:tok999",
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: "slack:C123:1234.5678",
          adapter: mockAdapter,
          raw: {},
        };

        await chat.processAction(event, undefined);

        const receivedEvent = handler.mock.calls[0][0] as ActionEvent;
        expect(receivedEvent.value).toBeUndefined();

        const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
        expect(body.value).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should preserve callback-like values when no callbackUrl is stored", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);

      try {
        const handler = vi.fn().mockResolvedValue(undefined);
        chat.onAction("approve", handler);

        const event: Omit<ActionEvent, "thread" | "openModal"> = {
          actionId: "approve",
          value: "__cb:not-a-stored-token",
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: "slack:C123:1234.5678",
          adapter: mockAdapter,
          raw: {},
        };

        await chat.processAction(event, undefined);

        const receivedEvent = handler.mock.calls[0][0] as ActionEvent;
        expect(receivedEvent.value).toBe("__cb:not-a-stored-token");
        expect(mockFetch).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should fire onAction handlers alongside callbackUrl POST", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);

      try {
        const catchAllHandler = vi.fn().mockResolvedValue(undefined);
        const specificHandler = vi.fn().mockResolvedValue(undefined);
        chat.onAction(catchAllHandler);
        chat.onAction("approve", specificHandler);

        (mockState as MockStateAdapter).cache.set("chat:callback:tok555", {
          actionId: "approve",
          url: "https://example.com/webhook/hook3",
          scope: { id: "slack:C123:1234.5678", type: "thread" },
        });

        const event: Omit<ActionEvent, "thread" | "openModal"> = {
          actionId: "approve",
          value: "__cb:tok555",
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: "slack:C123:1234.5678",
          adapter: mockAdapter,
          raw: {},
        };

        await chat.processAction(event, undefined);

        expect(catchAllHandler).toHaveBeenCalledOnce();
        expect(specificHandler).toHaveBeenCalledOnce();
        expect(mockFetch).toHaveBeenCalledWith(
          "https://example.com/webhook/hook3",
          expect.objectContaining({ method: "POST" })
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("openDM", () => {
    it("should infer Slack adapter from U... userId", async () => {
      const thread = await chat.openDM("U123456");

      expect(mockAdapter.openDM).toHaveBeenCalledWith("U123456");
      expect(thread).toBeDefined();
      expect(thread.id).toBe("slack:DU123456:");
    });

    it("should accept Author object and extract userId", async () => {
      const author = {
        userId: "U789ABC",
        userName: "testuser",
        fullName: "Test User",
        isBot: false,
        isMe: false,
      };
      const thread = await chat.openDM(author);

      expect(mockAdapter.openDM).toHaveBeenCalledWith("U789ABC");
      expect(thread).toBeDefined();
      expect(thread.id).toBe("slack:DU789ABC:");
    });

    it("should throw error for unknown userId format", async () => {
      await expect(chat.openDM("invalid-user-id")).rejects.toThrow(
        'Cannot infer adapter from userId "invalid-user-id"'
      );
    });

    it("should allow posting to DM thread", async () => {
      const thread = await chat.openDM("U123456");
      await thread.post("Hello via DM!");

      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:DU123456:",
        "Hello via DM!"
      );
    });

    it("should allow streaming to a DM thread", async () => {
      const thread = await chat.openDM("U123456");

      await thread.post(chunks());

      expect(mockAdapter.editMessage).toHaveBeenCalled();
    });

    it("should use the adapter key given in options, skipping inference", async () => {
      const telegramAdapter = createMockAdapter("telegram");
      const messengerAdapter = createMockAdapter("messenger");
      const multi = new Chat({
        userName: "testbot",
        adapters: { telegram: telegramAdapter, messenger: messengerAdapter },
        state: createMockState(),
        logger: mockLogger,
      });

      const thread = await multi.openDM("24000000000000001", {
        adapter: "messenger",
      });

      expect(messengerAdapter.openDM).toHaveBeenCalledWith("24000000000000001");
      expect(telegramAdapter.openDM).not.toHaveBeenCalled();
      expect(thread.id).toBe("messenger:D24000000000000001:");
    });

    it("should open the DM on the instance that received the message when two adapters share a name", async () => {
      // Both report name === "twilio"; the message arrives on twilioUk
      const twilio = createMockAdapter("twilio");
      const twilioUk = createMockAdapter("twilio");
      const multi = new Chat({
        userName: "testbot",
        adapters: { twilio, twilioUk },
        state: createMockState(),
        logger: mockLogger,
      });
      let received: Thread | undefined;
      multi.onNewMention(async (thread) => {
        received = thread;
      });
      await multi.handleIncomingMessage(
        twilioUk,
        "twilio:+14155550100:",
        createTestMessage("msg-uk", "Hey @twilio-bot")
      );
      expect(received?.adapter).toBe(twilioUk);

      await multi.openDM("+14155550123", {
        adapter: received?.adapter as Adapter,
      });
      await multi.openDM("+14155550123", { adapter: "twilioUk" });

      expect(twilioUk.openDM).toHaveBeenCalledTimes(2);
      expect(twilio.openDM).not.toHaveBeenCalled();
    });

    it("should treat a string option strictly as a registered key", async () => {
      // "twilio" is the adapter's name but not its key
      const sms = createMockAdapter("twilio");
      const multi = new Chat({
        userName: "testbot",
        adapters: { slack: mockAdapter, sms },
        state: createMockState(),
        logger: mockLogger,
      });

      await expect(
        multi.openDM("+14155550123", { adapter: "twilio" })
      ).rejects.toMatchObject({ code: "ADAPTER_NOT_FOUND" });
      expect(sms.openDM).not.toHaveBeenCalled();
    });

    it("should throw ADAPTER_NOT_FOUND for an unknown adapter key", async () => {
      await expect(
        chat.openDM("U123456", { adapter: "discord" })
      ).rejects.toMatchObject({ code: "ADAPTER_NOT_FOUND" });
      expect(mockAdapter.openDM).not.toHaveBeenCalled();
    });

    it("should reject an adapter instance registered with another Chat", async () => {
      const other = createMockAdapter("slack");
      new Chat({
        userName: "otherbot",
        adapters: { slack: other },
        state: createMockState(),
        logger: mockLogger,
      });

      await expect(
        chat.openDM("U123456", { adapter: other })
      ).rejects.toMatchObject({ code: "ADAPTER_NOT_FOUND" });
      expect(other.openDM).not.toHaveBeenCalled();
      expect(mockAdapter.openDM).not.toHaveBeenCalled();
    });

    it("should name openDM and the option in the hint for an ambiguous numeric id", async () => {
      const multi = new Chat({
        userName: "testbot",
        adapters: {
          discord: createMockAdapter("discord"),
          telegram: createMockAdapter("telegram"),
        },
        state: createMockState(),
        logger: mockLogger,
      });

      const error = await multi.openDM("175928847299117063").catch((e) => e);
      expect(error).toMatchObject({ code: "AMBIGUOUS_USER_ID" });
      expect(error.message).toContain("discord, telegram");
      expect(error.message).toContain(
        'chat.openDM(userId, { adapter: "discord" })'
      );
    });

    it("should mention the adapter option for an unknown format", async () => {
      await expect(chat.openDM("invalid-user-id")).rejects.toThrow(
        "chat.openDM(userId, { adapter:"
      );
    });
  });

  describe("Options Load", () => {
    it("should call onOptionsLoad handler for a matching action ID", async () => {
      const handler = vi
        .fn()
        .mockResolvedValue([{ label: "Maria Garcia", value: "person_123" }]);
      chat.onOptionsLoad("person_select", handler);

      const options = await chat.processOptionsLoad({
        actionId: "person_select",
        query: "mar",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: {},
      });

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          actionId: "person_select",
          query: "mar",
        })
      );
      expect(options).toEqual([{ label: "Maria Garcia", value: "person_123" }]);
    });

    it("should prefer specific handlers before catch-all handlers", async () => {
      const catchAll = vi
        .fn()
        .mockResolvedValue([{ label: "Fallback", value: "fallback" }]);
      const specific = vi
        .fn()
        .mockResolvedValue([{ label: "Specific", value: "specific" }]);
      chat.onOptionsLoad(catchAll);
      chat.onOptionsLoad("person_select", specific);

      const options = await chat.processOptionsLoad({
        actionId: "person_select",
        query: "mar",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: {},
      });

      expect(specific).toHaveBeenCalledTimes(1);
      expect(catchAll).not.toHaveBeenCalled();
      expect(options).toEqual([{ label: "Specific", value: "specific" }]);
    });

    it("should fall back to catch-all handlers when no specific handler matches", async () => {
      const catchAll = vi
        .fn()
        .mockResolvedValue([{ label: "Fallback", value: "fallback" }]);
      chat.onOptionsLoad(catchAll);

      const options = await chat.processOptionsLoad({
        actionId: "unknown_select",
        query: "test",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: {},
      });

      expect(catchAll).toHaveBeenCalledTimes(1);
      expect(options).toEqual([{ label: "Fallback", value: "fallback" }]);
    });

    it("should continue after handler errors", async () => {
      const failingHandler = vi.fn().mockRejectedValue(new Error("boom"));
      const fallbackHandler = vi
        .fn()
        .mockResolvedValue([{ label: "Recovered", value: "recovered" }]);
      chat.onOptionsLoad("person_select", failingHandler);
      chat.onOptionsLoad(fallbackHandler);

      const options = await chat.processOptionsLoad({
        actionId: "person_select",
        query: "mar",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: {},
      });

      expect(failingHandler).toHaveBeenCalledTimes(1);
      expect(fallbackHandler).toHaveBeenCalledTimes(1);
      expect(options).toEqual([{ label: "Recovered", value: "recovered" }]);
      expect(mockLogger.error).toHaveBeenCalledWith(
        "Options load handler error",
        expect.objectContaining({ actionId: "person_select" })
      );
    });

    it("should support returning option groups", async () => {
      const handler = vi.fn().mockResolvedValue([
        {
          label: "Recent",
          options: [{ label: "Alice", value: "u1" }],
        },
        {
          label: "All",
          options: [
            { label: "Bob", value: "u2" },
            { label: "Carol", value: "u3" },
          ],
        },
      ]);
      chat.onOptionsLoad("user_select", handler);

      const result = await chat.processOptionsLoad({
        actionId: "user_select",
        query: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: {},
      });

      expect(result).toHaveLength(2);
      expect((result as Array<{ label: string }>)[0].label).toBe("Recent");
    });
  });

  describe("thread", () => {
    it("should return a Thread handle for a valid thread ID", () => {
      const thread = chat.thread("slack:C123:1234.5678");
      expect(thread).toBeDefined();
      expect(thread.id).toBe("slack:C123:1234.5678");
    });

    it("should allow posting to a thread handle", async () => {
      const thread = chat.thread("slack:C123:1234.5678");
      await thread.post("Hello from outside a webhook!");
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "Hello from outside a webhook!"
      );
    });

    it("should allow streaming to a thread handle", async () => {
      const thread = chat.thread("slack:C123:1234.5678");

      await thread.post(chunks());

      expect(mockAdapter.editMessage).toHaveBeenCalled();
    });

    it.each([
      [{}, undefined],
      [{ fallbackStreamingPlaceholderText: "Working..." }, "Working..."],
      [{ fallbackStreamingPlaceholderText: null }, null],
    ] as const)("passes only explicit placeholder config to adapter streaming", async (placeholderConfig, expected) => {
      const adapter = createMockAdapter("teams");
      const stream = vi.fn().mockResolvedValue({
        id: "answer-id",
        threadId: "teams:C123:1234.5678",
        raw: {},
      });
      adapter.stream = stream;
      const customChat = new Chat({
        userName: "testbot",
        adapters: { teams: adapter },
        state: createMockState(),
        ...placeholderConfig,
      });

      await customChat.thread("teams:C123:1234.5678").post(chunks());

      const options = stream.mock.calls[0]?.[2];
      if (expected !== undefined) {
        expect(options).toHaveProperty(
          "fallbackStreamingPlaceholderText",
          expected
        );
      } else {
        expect(options).not.toHaveProperty("fallbackStreamingPlaceholderText");
      }
    });

    it("should throw for an invalid thread ID", () => {
      expect(() => chat.thread("")).toThrow("Invalid thread ID");
    });

    it("should throw for an unknown adapter prefix", () => {
      expect(() => chat.thread("unknown:C123:1234.5678")).toThrow(
        'Adapter "unknown" not found'
      );
    });
  });

  describe("getUser", () => {
    it("should return user info from adapter", async () => {
      mockAdapter.getUser = vi.fn().mockResolvedValue({
        userId: "U123456",
        userName: "alice",
        fullName: "Alice Smith",
        email: "alice@example.com",
        avatarUrl: "https://example.com/alice.png",
        isBot: false,
      });

      const user = await chat.getUser("U123456");
      expect(user).not.toBeNull();
      expect(user?.email).toBe("alice@example.com");
      expect(user?.fullName).toBe("Alice Smith");
      expect(mockAdapter.getUser).toHaveBeenCalledWith("U123456");
    });

    it("should accept Author object", async () => {
      mockAdapter.getUser = vi.fn().mockResolvedValue({
        userId: "U789",
        userName: "bob",
        fullName: "Bob Jones",
        isBot: false,
      });

      const user = await chat.getUser({
        userId: "U789",
        userName: "bob",
        fullName: "Bob Jones",
        isBot: false,
        isMe: false,
      });
      expect(mockAdapter.getUser).toHaveBeenCalledWith("U789");
      expect(user?.fullName).toBe("Bob Jones");
    });

    it("should throw when adapter does not support getUser", async () => {
      await expect(chat.getUser("U123456")).rejects.toThrow(
        "does not support getUser"
      );
    });

    it("should return null when user is not found", async () => {
      mockAdapter.getUser = vi.fn().mockResolvedValue(null);
      const user = await chat.getUser("U999999");
      expect(user).toBeNull();
    });

    it("should throw error for unknown userId format", async () => {
      mockAdapter.getUser = vi.fn().mockResolvedValue(null);
      await expect(chat.getUser("invalid-user-id")).rejects.toThrow(
        'Cannot infer adapter from userId "invalid-user-id"'
      );
    });

    it("should infer linear adapter from a UUID", async () => {
      const linearAdapter = createMockAdapter("linear");
      linearAdapter.getUser = vi.fn().mockResolvedValue({
        userId: "8f1f3c7e-d4e1-4f9a-bf2b-1c3d4e5f6a7b",
        userName: "ben",
        fullName: "Ben Sabic",
        isBot: false,
      });
      const multi = new Chat({
        userName: "testbot",
        adapters: { slack: mockAdapter, linear: linearAdapter },
        state: createMockState(),
        logger: mockLogger,
      });

      const user = await multi.getUser("8f1f3c7e-d4e1-4f9a-bf2b-1c3d4e5f6a7b");
      expect(user?.fullName).toBe("Ben Sabic");
      expect(linearAdapter.getUser).toHaveBeenCalledWith(
        "8f1f3c7e-d4e1-4f9a-bf2b-1c3d4e5f6a7b"
      );
    });

    it("should infer telegram from numeric id when only telegram is registered", async () => {
      const telegramAdapter = createMockAdapter("telegram");
      telegramAdapter.getUser = vi.fn().mockResolvedValue({
        userId: "987654321",
        userName: "alice",
        fullName: "Alice",
        isBot: false,
      });
      const multi = new Chat({
        userName: "testbot",
        adapters: { telegram: telegramAdapter },
        state: createMockState(),
        logger: mockLogger,
      });

      const user = await multi.getUser("987654321");
      expect(user?.userName).toBe("alice");
      expect(telegramAdapter.getUser).toHaveBeenCalledWith("987654321");
    });

    it("should infer github from numeric id when only github is registered", async () => {
      const githubAdapter = createMockAdapter("github");
      githubAdapter.getUser = vi.fn().mockResolvedValue({
        userId: "12345",
        userName: "octocat",
        fullName: "The Octocat",
        isBot: false,
      });
      const multi = new Chat({
        userName: "testbot",
        adapters: { github: githubAdapter },
        state: createMockState(),
        logger: mockLogger,
      });

      const user = await multi.getUser("12345");
      expect(user?.userName).toBe("octocat");
    });

    it("should infer discord for 17-19 digit snowflake when only discord is registered", async () => {
      const discordAdapter = createMockAdapter("discord");
      discordAdapter.getUser = vi.fn().mockResolvedValue({
        userId: "175928847299117063",
        userName: "discordbot",
        fullName: "Discord User",
        isBot: false,
      });
      const multi = new Chat({
        userName: "testbot",
        adapters: { discord: discordAdapter },
        state: createMockState(),
        logger: mockLogger,
      });

      const user = await multi.getUser("175928847299117063");
      expect(user?.fullName).toBe("Discord User");
    });

    it("should throw AMBIGUOUS_USER_ID when numeric id matches multiple registered adapters", async () => {
      const discordAdapter = createMockAdapter("discord");
      const telegramAdapter = createMockAdapter("telegram");
      const multi = new Chat({
        userName: "testbot",
        adapters: { discord: discordAdapter, telegram: telegramAdapter },
        state: createMockState(),
        logger: mockLogger,
      });

      await expect(multi.getUser("175928847299117063")).rejects.toThrow(
        "ambiguous"
      );
    });

    it("should use the adapter key given in options for an ambiguous numeric id", async () => {
      const discordAdapter = createMockAdapter("discord");
      const telegramAdapter = createMockAdapter("telegram");
      telegramAdapter.getUser = vi.fn().mockResolvedValue({
        userId: "175928847299117063",
        userName: "alice",
        fullName: "Alice",
        isBot: false,
      });
      const multi = new Chat({
        userName: "testbot",
        adapters: { discord: discordAdapter, telegram: telegramAdapter },
        state: createMockState(),
        logger: mockLogger,
      });

      const user = await multi.getUser("175928847299117063", {
        adapter: "telegram",
      });
      expect(user?.userName).toBe("alice");
      expect(telegramAdapter.getUser).toHaveBeenCalledWith(
        "175928847299117063"
      );
    });

    it("should look the user up on the instance that received the message when two adapters share a name", async () => {
      const twilio = createMockAdapter("twilio");
      const twilioUk = createMockAdapter("twilio");
      twilio.getUser = vi.fn().mockResolvedValue(null);
      twilioUk.getUser = vi.fn().mockResolvedValue(null);
      const multi = new Chat({
        userName: "testbot",
        adapters: { twilio, twilioUk },
        state: createMockState(),
        logger: mockLogger,
      });
      let received: Thread | undefined;
      multi.onNewMention(async (thread) => {
        received = thread;
      });
      await multi.handleIncomingMessage(
        twilioUk,
        "twilio:+14155550100:",
        createTestMessage("msg-uk", "Hey @twilio-bot")
      );
      expect(received?.adapter).toBe(twilioUk);

      await multi.getUser("+14155550123", {
        adapter: received?.adapter as Adapter,
      });
      await multi.getUser("+14155550123", { adapter: "twilioUk" });

      expect(twilioUk.getUser).toHaveBeenCalledTimes(2);
      expect(twilio.getUser).not.toHaveBeenCalled();
    });

    it("should throw ADAPTER_NOT_FOUND for an unknown adapter key", async () => {
      mockAdapter.getUser = vi.fn().mockResolvedValue(null);
      await expect(
        chat.getUser("U123456", { adapter: "discord" })
      ).rejects.toMatchObject({ code: "ADAPTER_NOT_FOUND" });
      expect(mockAdapter.getUser).not.toHaveBeenCalled();
    });

    it("should reject an adapter instance registered with another Chat", async () => {
      mockAdapter.getUser = vi.fn().mockResolvedValue(null);
      const other = createMockAdapter("slack");
      other.getUser = vi.fn().mockResolvedValue(null);
      new Chat({
        userName: "otherbot",
        adapters: { slack: other },
        state: createMockState(),
        logger: mockLogger,
      });

      await expect(
        chat.getUser("U123456", { adapter: other })
      ).rejects.toMatchObject({ code: "ADAPTER_NOT_FOUND" });
      expect(other.getUser).not.toHaveBeenCalled();
      expect(mockAdapter.getUser).not.toHaveBeenCalled();
    });

    it("should not match GitHub-style logins as Slack ids (case sensitivity)", async () => {
      // "user123" used to match the case-insensitive Slack regex; now must not.
      const githubAdapter = createMockAdapter("github");
      const multi = new Chat({
        userName: "testbot",
        adapters: { slack: mockAdapter, github: githubAdapter },
        state: createMockState(),
        logger: mockLogger,
      });

      await expect(multi.getUser("user123")).rejects.toThrow(
        'Cannot infer adapter from userId "user123"'
      );
    });
  });

  describe("isDM", () => {
    it("should return true for DM threads", async () => {
      const thread = await chat.openDM("U123456");

      expect(thread.isDM).toBe(true);
    });

    it("should return false for non-DM threads", async () => {
      let capturedThread: { isDM: boolean } | null = null;
      const handler = vi.fn().mockImplementation(async (thread) => {
        capturedThread = thread;
      });
      chat.onNewMention(handler);

      const message = createTestMessage("msg-1", "Hey @slack-bot help");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(capturedThread).not.toBeNull();
      expect(capturedThread?.isDM).toBe(false);
    });

    it("should use adapter isDM method for detection", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      const message = createTestMessage("msg-1", "Hey @slack-bot help");

      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(mockAdapter.isDM).toHaveBeenCalledWith("slack:C123:1234.5678");
    });
  });

  describe("Slash Commands", () => {
    it("should call onSlashCommand handler for all commands", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onSlashCommand(handler);

      const event = {
        command: "/help",
        text: "topic",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
        triggerId: "trigger-123",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      const receivedEvent = handler.mock.calls[0][0];
      expect(receivedEvent.command).toBe("/help");
      expect(receivedEvent.text).toBe("topic");
      expect(receivedEvent.channel).toBeDefined();
    });

    it("should call onSlashCommand handler for specific command", async () => {
      const helpHandler = vi.fn().mockResolvedValue(undefined);
      const statusHandler = vi.fn().mockResolvedValue(undefined);

      chat.onSlashCommand("/help", helpHandler);
      chat.onSlashCommand("/status", statusHandler);

      const helpEvent = {
        command: "/help",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      chat.processSlashCommand(helpEvent);
      await new Promise((r) => setTimeout(r, 10));

      expect(helpHandler).toHaveBeenCalled();
      expect(statusHandler).not.toHaveBeenCalled();
    });

    it("should call onSlashCommand handler for multiple commands", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onSlashCommand(["/status", "/health"], handler);

      const statusEvent = {
        command: "/status",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      const healthEvent = {
        command: "/health",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      const helpEvent = {
        command: "/help",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      chat.processSlashCommand(statusEvent);
      chat.processSlashCommand(healthEvent);
      chat.processSlashCommand(helpEvent);
      await new Promise((r) => setTimeout(r, 10));

      // Should be called for /status and /health, but not /help
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it("should skip slash commands from self", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onSlashCommand(handler);

      const event = {
        command: "/help",
        text: "",
        user: {
          userId: "BOT",
          userName: "testbot",
          fullName: "Test Bot",
          isBot: true,
          isMe: true,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).not.toHaveBeenCalled();
    });

    it("should normalize command names without leading slash", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      // Register with "help" (no slash) - should be normalized to "/help"
      chat.onSlashCommand("help", handler);

      const event = {
        command: "/help",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
    });

    it("should provide channel.post method", async () => {
      const handler = vi.fn().mockImplementation(async (event) => {
        await event.channel.post("Hello from slash command!");
      });
      chat.onSlashCommand(handler);

      const event = {
        command: "/help",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 20));

      expect(handler).toHaveBeenCalled();
      expect(mockAdapter.postChannelMessage).toHaveBeenCalledWith(
        "slack:C456",
        "Hello from slash command!"
      );
    });

    it("should provide openModal method that calls adapter.openModal", async () => {
      let capturedEvent:
        | {
            openModal: (
              modal: ModalElement
            ) => Promise<{ viewId: string } | undefined>;
          }
        | undefined;
      const handler = vi.fn().mockImplementation(async (event) => {
        capturedEvent = event;
      });
      chat.onSlashCommand(handler);

      const event = {
        command: "/feedback",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
        triggerId: "trigger-123",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();
      expect(capturedEvent?.openModal).toBeDefined();

      // Call openModal with a ModalElement
      const modal: ModalElement = {
        type: "modal",
        callbackId: "feedback_modal",
        title: "Feedback",
        children: [],
      };
      const result = await capturedEvent?.openModal(modal);

      expect(mockAdapter.openModal).toHaveBeenCalledWith(
        "trigger-123",
        modal,
        expect.any(String) // contextId
      );
      expect(result).toEqual({ viewId: "V123" });
    });

    it("should convert JSX Modal to ModalElement in openModal", async () => {
      let capturedEvent:
        | {
            openModal: (
              modal: unknown
            ) => Promise<{ viewId: string } | undefined>;
          }
        | undefined;
      const handler = vi.fn().mockImplementation(async (event) => {
        capturedEvent = event;
      });
      chat.onSlashCommand(handler);

      const event = {
        command: "/feedback",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
        triggerId: "trigger-123",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 10));

      const jsxModal = jsx(Modal, {
        callbackId: "jsx_modal",
        title: "JSX Modal",
        children: [jsx(TextInput, { id: "name", label: "Name" })],
      });
      const result = await capturedEvent?.openModal(jsxModal);

      expect(mockAdapter.openModal).toHaveBeenCalledWith(
        "trigger-123",
        expect.objectContaining({
          type: "modal",
          callbackId: "jsx_modal",
          title: "JSX Modal",
        }),
        expect.any(String) // contextId
      );
      expect(result).toEqual({ viewId: "V123" });
    });

    it("should return undefined from openModal when triggerId is missing", async () => {
      let capturedEvent:
        | {
            openModal: (
              modal: ModalElement
            ) => Promise<{ viewId: string } | undefined>;
          }
        | undefined;
      const handler = vi.fn().mockImplementation(async (event) => {
        capturedEvent = event;
      });
      chat.onSlashCommand(handler);

      const event = {
        command: "/feedback",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();

      const modal: ModalElement = {
        type: "modal",
        callbackId: "test_modal",
        title: "Test Modal",
        children: [],
      };
      const result = await capturedEvent?.openModal(modal);

      expect(result).toBeUndefined();
      expect(mockAdapter.openModal).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Cannot open modal: no triggerId available"
      );
    });

    it("should return undefined from openModal when adapter does not support modals", async () => {
      const adapterWithoutModals: Adapter = {
        ...mockAdapter,
        openModal: undefined,
      };

      let capturedEvent:
        | {
            openModal: (
              modal: ModalElement
            ) => Promise<{ viewId: string } | undefined>;
          }
        | undefined;
      const handler = vi.fn().mockImplementation(async (event) => {
        capturedEvent = event;
      });
      chat.onSlashCommand(handler);

      const event = {
        command: "/feedback",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: adapterWithoutModals,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
        triggerId: "trigger-123",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(handler).toHaveBeenCalled();

      const modal: ModalElement = {
        type: "modal",
        callbackId: "test_modal",
        title: "Test Modal",
        children: [],
      };
      const result = await capturedEvent?.openModal(modal);

      expect(result).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Cannot open modal: slack does not support modals"
      );
    });

    it("should run both specific and catch-all handlers", async () => {
      const specificHandler = vi.fn().mockResolvedValue(undefined);
      const catchAllHandler = vi.fn().mockResolvedValue(undefined);

      chat.onSlashCommand("/help", specificHandler);
      chat.onSlashCommand(catchAllHandler);

      const event = {
        command: "/help",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
      };

      chat.processSlashCommand(event);
      await new Promise((r) => setTimeout(r, 10));

      expect(specificHandler).toHaveBeenCalled();
      expect(catchAllHandler).toHaveBeenCalled();
    });

    it("should store channel context when opening modal and provide relatedChannel in modal submit", async () => {
      // Open a modal from slash command
      let capturedEvent:
        | {
            openModal: (
              modal: ModalElement
            ) => Promise<{ viewId: string } | undefined>;
          }
        | undefined;
      const slashHandler = vi.fn().mockImplementation(async (event) => {
        capturedEvent = event;
      });
      chat.onSlashCommand(slashHandler);

      const slashCommandEvent = {
        command: "/feedback",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
        triggerId: "trigger-123",
      };

      chat.processSlashCommand(slashCommandEvent);
      await new Promise((r) => setTimeout(r, 10));

      // Open modal
      const modal: ModalElement = {
        type: "modal",
        callbackId: "slash_feedback",
        title: "Feedback",
        children: [],
      };
      await capturedEvent?.openModal(modal);

      // Get the contextId from the openModal call
      const contextId = (mockAdapter.openModal as ReturnType<typeof vi.fn>).mock
        .calls[0]?.[2];

      // Now submit the modal
      let modalSubmitEvent: ModalSubmitEvent | undefined;
      const modalSubmitHandler = vi
        .fn()
        .mockImplementation(async (event: ModalSubmitEvent) => {
          modalSubmitEvent = event;
        });
      chat.onModalSubmit("slash_feedback", modalSubmitHandler);

      await chat.processModalSubmit(
        {
          callbackId: "slash_feedback",
          viewId: "V123",
          values: { message: "Great feedback!" },
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          adapter: mockAdapter,
          raw: {},
        },
        contextId
      );

      expect(modalSubmitHandler).toHaveBeenCalled();
      expect(modalSubmitEvent?.relatedChannel).toBeDefined();
      expect(modalSubmitEvent?.relatedChannel?.id).toBe("slack:C456");
      expect(modalSubmitEvent?.relatedThread).toBeUndefined();
      expect(modalSubmitEvent?.relatedMessage).toBeUndefined();
    });

    it("should allow posting to relatedChannel from modal submit handler", async () => {
      let capturedEvent:
        | {
            openModal: (
              modal: ModalElement
            ) => Promise<{ viewId: string } | undefined>;
          }
        | undefined;
      const slashHandler = vi.fn().mockImplementation(async (event) => {
        capturedEvent = event;
      });
      chat.onSlashCommand(slashHandler);

      const slashCommandEvent = {
        command: "/feedback",
        text: "",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: { channel_id: "C456" },
        channelId: "slack:C456",
        triggerId: "trigger-123",
      };

      chat.processSlashCommand(slashCommandEvent);
      await new Promise((r) => setTimeout(r, 10));

      const modal: ModalElement = {
        type: "modal",
        callbackId: "slash_feedback_post",
        title: "Feedback",
        children: [],
      };
      await capturedEvent?.openModal(modal);
      const contextId = (mockAdapter.openModal as ReturnType<typeof vi.fn>).mock
        .calls[0]?.[2];
      chat.onModalSubmit("slash_feedback_post", async (event) => {
        if (event.relatedChannel) {
          await event.relatedChannel.post("Thank you for your feedback!");
        }
        return undefined;
      });

      await chat.processModalSubmit(
        {
          callbackId: "slash_feedback_post",
          viewId: "V123",
          values: { message: "Great feedback!" },
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          adapter: mockAdapter,
          raw: {},
        },
        contextId
      );

      expect(mockAdapter.postChannelMessage).toHaveBeenCalledWith(
        "slack:C456",
        "Thank you for your feedback!"
      );
    });

    it("should provide relatedChannel from action-triggered modal (extracted from thread)", async () => {
      let capturedActionEvent: ActionEvent | undefined;
      const actionHandler = vi
        .fn()
        .mockImplementation(async (event: ActionEvent) => {
          capturedActionEvent = event;
        });
      chat.onAction("feedback_button", actionHandler);

      const actionEvent: Omit<ActionEvent, "thread" | "openModal"> = {
        actionId: "feedback_button",
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        messageId: "msg-1",
        threadId: "slack:C789:1234.5678",
        adapter: mockAdapter,
        raw: {},
        triggerId: "trigger-action-123",
      };

      chat.processAction(actionEvent, undefined);
      await new Promise((r) => setTimeout(r, 10));

      expect(actionHandler).toHaveBeenCalled();

      const modal: ModalElement = {
        type: "modal",
        callbackId: "action_feedback",
        title: "Feedback",
        children: [],
      };
      await capturedActionEvent?.openModal(modal);

      let modalSubmitEvent: ModalSubmitEvent | undefined;
      const modalSubmitHandler = vi
        .fn()
        .mockImplementation(async (event: ModalSubmitEvent) => {
          modalSubmitEvent = event;
        });
      chat.onModalSubmit("action_feedback", modalSubmitHandler);

      const contextId = (mockAdapter.openModal as ReturnType<typeof vi.fn>).mock
        .calls[0]?.[2];

      await chat.processModalSubmit(
        {
          callbackId: "action_feedback",
          viewId: "V456",
          values: { message: "Button feedback!" },
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          adapter: mockAdapter,
          raw: {},
        },
        contextId
      );

      expect(modalSubmitHandler).toHaveBeenCalled();
      expect(modalSubmitEvent?.relatedChannel).toBeDefined();
      expect(modalSubmitEvent?.relatedChannel?.id).toBe("slack:C789");
      expect(modalSubmitEvent?.relatedThread).toBeDefined();
      expect(modalSubmitEvent?.relatedThread?.id).toBe("slack:C789:1234.5678");
    });

    it("should POST to modal callbackUrl on submit", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);

      try {
        let capturedActionEvent: ActionEvent | undefined;
        chat.onAction("open_form", async (event: ActionEvent) => {
          capturedActionEvent = event;
        });

        const actionEvent: Omit<ActionEvent, "thread" | "openModal"> = {
          actionId: "open_form",
          user: {
            userId: "U123",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: "slack:C123:1234.5678",
          adapter: mockAdapter,
          raw: {},
          triggerId: "trigger-123",
        };

        await chat.processAction(actionEvent, undefined);

        const modal: ModalElement = {
          type: "modal",
          callbackId: "feedback_modal",
          title: "Feedback",
          callbackUrl: "https://example.com/webhook/modal-hook",
          children: [],
        };
        await capturedActionEvent?.openModal(modal);

        const contextId = (mockAdapter.openModal as ReturnType<typeof vi.fn>)
          .mock.calls[0]?.[2];

        const modalHandler = vi.fn().mockResolvedValue(undefined);
        chat.onModalSubmit("feedback_modal", modalHandler);
        const tasks: Promise<unknown>[] = [];

        await chat.processModalSubmit(
          {
            callbackId: "feedback_modal",
            viewId: "V789",
            values: { message: "Great!" },
            multiValues: { projects: ["web", "api"], options: [] },
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            adapter: mockAdapter,
            raw: {},
          },
          contextId,
          {
            waitUntil: (task) => {
              tasks.push(task);
            },
          }
        );
        await Promise.all(tasks);

        expect(modalHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            multiValues: { projects: ["web", "api"], options: [] },
          })
        );
        expect(mockFetch).toHaveBeenCalledWith(
          "https://example.com/webhook/modal-hook",
          expect.objectContaining({ method: "POST" })
        );

        const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
        expect(body).toMatchObject({
          type: "modal_submit",
          callbackId: "feedback_modal",
          values: { message: "Great!" },
          multiValues: { projects: ["web", "api"], options: [] },
        });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should not POST to modal callbackUrl when submit returns errors", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);

      try {
        const waitUntil = vi.fn();
        (mockState as MockStateAdapter).cache.set(
          "modal-context:slack:ctx-errors",
          {
            callbackUrl: "https://example.com/webhook/modal-hook",
          }
        );

        chat.onModalSubmit("feedback_modal", async () => ({
          action: "errors",
          errors: { message: "Required" },
        }));

        const response = await chat.processModalSubmit(
          {
            callbackId: "feedback_modal",
            viewId: "V789",
            values: { message: "" },
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            adapter: mockAdapter,
            raw: {},
          },
          "ctx-errors",
          { waitUntil }
        );

        expect(response).toEqual({
          action: "errors",
          errors: { message: "Required" },
        });
        expect(waitUntil).not.toHaveBeenCalled();
        expect(mockFetch).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    describe("modal context lifetime", () => {
      const submitEvent = (callbackId: string) => ({
        callbackId,
        viewId: "V789",
        values: { message: "" },
        user: {
          userId: "U123",
          userName: "user",
          fullName: "Test User",
          isBot: false,
          isMe: false,
        },
        adapter: mockAdapter,
        raw: {},
      });

      const openModalFromAction = async (
        callbackId: string,
        callbackUrl?: string
      ): Promise<string> => {
        let capturedActionEvent: ActionEvent | undefined;
        chat.onAction("open_form", async (event: ActionEvent) => {
          capturedActionEvent = event;
        });
        await chat.processAction(
          {
            actionId: "open_form",
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            messageId: "msg-1",
            threadId: "slack:C123:1234.5678",
            adapter: mockAdapter,
            raw: {},
            triggerId: "trigger-123",
          },
          undefined
        );
        await capturedActionEvent?.openModal({
          type: "modal",
          callbackId,
          title: "Feedback",
          callbackUrl,
          children: [],
        });
        const contextId = (mockAdapter.openModal as ReturnType<typeof vi.fn>)
          .mock.calls[0]?.[2] as string;
        return contextId;
      };

      const hasContext = (contextId: string) =>
        (mockState as MockStateAdapter).cache.has(
          `modal-context:slack:${contextId}`
        );

      it("should keep relatedThread when a submit returning errors is resubmitted", async () => {
        const contextId = await openModalFromAction("retry_modal");
        const threadIds: (string | undefined)[] = [];
        let attempt = 0;
        chat.onModalSubmit("retry_modal", (event) => {
          threadIds.push(event.relatedThread?.id);
          attempt++;
          if (attempt === 1) {
            return { action: "errors", errors: { message: "Required" } };
          }
          return { action: "close" };
        });

        await chat.processModalSubmit(submitEvent("retry_modal"), contextId);
        expect(hasContext(contextId)).toBe(true);

        await chat.processModalSubmit(submitEvent("retry_modal"), contextId);
        expect(threadIds).toEqual([
          "slack:C123:1234.5678",
          "slack:C123:1234.5678",
        ]);
        expect(hasContext(contextId)).toBe(false);
      });

      it.each([
        "update",
        "push",
      ] as const)("should keep context when submit returns %s", async (action) => {
        const contextId = await openModalFromAction("stay_open");
        chat.onModalSubmit("stay_open", () => ({
          action,
          modal: {
            type: "modal",
            callbackId: "stay_open",
            title: "Next",
            children: [],
          },
        }));

        await chat.processModalSubmit(submitEvent("stay_open"), contextId);

        expect(hasContext(contextId)).toBe(true);
      });

      it.each([
        ["close", { action: "close" } as const],
        ["clear", { action: "clear" } as const],
        ["no response", undefined],
      ])("should delete context when submit returns %s", async (_label, response) => {
        const contextId = await openModalFromAction("closing");
        chat.onModalSubmit("closing", () => response);

        await chat.processModalSubmit(submitEvent("closing"), contextId);

        expect(hasContext(contextId)).toBe(false);
      });

      it("should delete context when the submit handler throws", async () => {
        const contextId = await openModalFromAction("throwing");
        chat.onModalSubmit("throwing", () => {
          throw new Error("boom");
        });

        await chat.processModalSubmit(submitEvent("throwing"), contextId);

        expect(hasContext(contextId)).toBe(false);
      });

      it("should delete context on modal close even when the handler throws", async () => {
        const contextId = await openModalFromAction("close_modal");
        chat.onModalClose("close_modal", () => {
          throw new Error("boom");
        });
        const tasks: Promise<unknown>[] = [];

        chat.processModalClose(
          {
            callbackId: "close_modal",
            viewId: "V789",
            user: submitEvent("close_modal").user,
            adapter: mockAdapter,
            raw: {},
          },
          contextId,
          { waitUntil: (task) => tasks.push(task) }
        );
        await Promise.all(tasks);

        expect(hasContext(contextId)).toBe(false);
      });

      it("should POST to callbackUrl only once across an update and a later submit", async () => {
        const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
        vi.stubGlobal("fetch", mockFetch);

        try {
          const contextId = await openModalFromAction(
            "multi_step",
            "https://example.com/webhook/modal-hook"
          );
          let attempt = 0;
          chat.onModalSubmit("multi_step", () => {
            attempt++;
            if (attempt === 1) {
              return {
                action: "update",
                modal: {
                  type: "modal",
                  callbackId: "multi_step",
                  title: "Step 2",
                  children: [],
                },
              };
            }
            return { action: "close" };
          });
          const tasks: Promise<unknown>[] = [];
          const options = {
            waitUntil: (task: Promise<unknown>) => {
              tasks.push(task);
            },
          };

          await chat.processModalSubmit(
            submitEvent("multi_step"),
            contextId,
            options
          );
          expect(hasContext(contextId)).toBe(true);
          await chat.processModalSubmit(
            submitEvent("multi_step"),
            contextId,
            options
          );
          await Promise.all(tasks);

          expect(mockFetch).toHaveBeenCalledTimes(1);
          expect(hasContext(contextId)).toBe(false);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it("should POST to callbackUrl once when a resubmit succeeds after errors", async () => {
        const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
        vi.stubGlobal("fetch", mockFetch);

        try {
          const contextId = await openModalFromAction(
            "retry_hook",
            "https://example.com/webhook/modal-hook"
          );
          let attempt = 0;
          chat.onModalSubmit("retry_hook", () => {
            attempt++;
            return attempt === 1
              ? { action: "errors", errors: { message: "Required" } }
              : undefined;
          });
          const tasks: Promise<unknown>[] = [];
          const options = {
            waitUntil: (task: Promise<unknown>) => {
              tasks.push(task);
            },
          };

          await chat.processModalSubmit(
            submitEvent("retry_hook"),
            contextId,
            options
          );
          await chat.processModalSubmit(
            submitEvent("retry_hook"),
            contextId,
            options
          );
          await Promise.all(tasks);

          expect(mockFetch).toHaveBeenCalledTimes(1);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it("should POST to callbackUrl once when duplicate submits overlap", async () => {
        const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
        vi.stubGlobal("fetch", mockFetch);

        try {
          const contextId = await openModalFromAction(
            "slow_hook",
            "https://example.com/webhook/modal-hook"
          );
          let release: () => void = () => undefined;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          chat.onModalSubmit("slow_hook", async () => {
            await gate;
          });
          const tasks: Promise<unknown>[] = [];
          const options = {
            waitUntil: (task: Promise<unknown>) => {
              tasks.push(task);
            },
          };

          const first = chat.processModalSubmit(
            submitEvent("slow_hook"),
            contextId,
            options
          );
          const second = chat.processModalSubmit(
            submitEvent("slow_hook"),
            contextId,
            options
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
          release();
          await Promise.all([first, second]);
          await Promise.all(tasks);

          expect(mockFetch).toHaveBeenCalledTimes(1);
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    it("should not wait for modal callbackUrl before returning response", async () => {
      const mockFetch = vi.fn(() => new Promise<Response>(() => undefined));
      vi.stubGlobal("fetch", mockFetch);

      try {
        const waitUntil = vi.fn();
        (mockState as MockStateAdapter).cache.set(
          "modal-context:slack:ctx-slow",
          {
            callbackUrl: "https://example.com/webhook/modal-hook",
          }
        );

        chat.onModalSubmit("feedback_modal", async () => ({
          action: "clear",
        }));

        const response = await chat.processModalSubmit(
          {
            callbackId: "feedback_modal",
            viewId: "V789",
            values: { message: "Great!" },
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            adapter: mockAdapter,
            raw: {},
          },
          "ctx-slow",
          { waitUntil }
        );

        expect(response).toEqual({ action: "clear" });
        expect(waitUntil).toHaveBeenCalledTimes(1);
        expect(mockFetch).toHaveBeenCalledWith(
          "https://example.com/webhook/modal-hook",
          expect.objectContaining({ method: "POST" })
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should fire-and-forget modal callbackUrl when no waitUntil is provided", async () => {
      let resolveFetch: ((value: Response) => void) | undefined;
      const mockFetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          })
      );
      vi.stubGlobal("fetch", mockFetch);

      try {
        (mockState as MockStateAdapter).cache.set(
          "modal-context:slack:ctx-noWait",
          { callbackUrl: "https://example.com/webhook/modal-noWait" }
        );

        chat.onModalSubmit("feedback_modal", async () => ({ action: "clear" }));

        const response = await chat.processModalSubmit(
          {
            callbackId: "feedback_modal",
            viewId: "V789",
            values: { msg: "ok" },
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            adapter: mockAdapter,
            raw: {},
          },
          "ctx-noWait"
        );

        expect(response).toEqual({ action: "clear" });
        expect(mockFetch).toHaveBeenCalledWith(
          "https://example.com/webhook/modal-noWait",
          expect.objectContaining({ method: "POST" })
        );
        resolveFetch?.(new Response("ok"));
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should not POST when modal context has no callbackUrl", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("ok"));
      vi.stubGlobal("fetch", mockFetch);

      try {
        (mockState as MockStateAdapter).cache.set(
          "modal-context:slack:ctx-nocallback",
          {}
        );

        chat.onModalSubmit("feedback_modal", async () => ({ action: "clear" }));

        await chat.processModalSubmit(
          {
            callbackId: "feedback_modal",
            viewId: "V789",
            values: {},
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            adapter: mockAdapter,
            raw: {},
          },
          "ctx-nocallback"
        );

        expect(mockFetch).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("should log modal callbackUrl POST failures without the URL's secret path", async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValue(new Response("nope", { status: 500 }));
      vi.stubGlobal("fetch", mockFetch);

      try {
        clearLogger();
        const tasks: Promise<unknown>[] = [];

        (mockState as MockStateAdapter).cache.set(
          "modal-context:slack:ctx-fail",
          { callbackUrl: `https://example.com/webhook/${CALLBACK_SECRET}` }
        );

        chat.onModalSubmit("feedback_modal", async () => ({ action: "clear" }));

        await chat.processModalSubmit(
          {
            callbackId: "feedback_modal",
            viewId: "V789",
            values: {},
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            adapter: mockAdapter,
            raw: {},
          },
          "ctx-fail",
          {
            waitUntil: (task) => {
              tasks.push(task);
            },
          }
        );
        await Promise.all(tasks);

        expect(mockFetch).toHaveBeenCalledOnce();
        expect(mockLogger.error).toHaveBeenCalledWith(
          "Modal callbackUrl POST failed",
          { callbackOrigin: "https://example.com", error: expect.any(Error) }
        );
        expect(loggedText()).not.toContain(CALLBACK_SECRET);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("action callbackUrl error logging", () => {
    it("should log action callbackUrl POST failures without the URL's secret path", async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValue(new Response("nope", { status: 500 }));
      vi.stubGlobal("fetch", mockFetch);

      try {
        clearLogger();

        chat.onAction("approve", vi.fn().mockResolvedValue(undefined));

        (mockState as MockStateAdapter).cache.set("chat:callback:bad-token", {
          actionId: "approve",
          url: `https://example.com/webhook/${CALLBACK_SECRET}`,
          scope: { id: "slack:C123:1234.5678", type: "thread" },
        });

        await chat.processAction(
          {
            actionId: "approve",
            value: "__cb:bad-token",
            user: {
              userId: "U123",
              userName: "user",
              fullName: "Test User",
              isBot: false,
              isMe: false,
            },
            messageId: "msg-1",
            threadId: "slack:C123:1234.5678",
            adapter: mockAdapter,
            raw: {},
          },
          undefined
        );

        expect(mockFetch).toHaveBeenCalledOnce();
        expect(mockLogger.error).toHaveBeenCalledWith(
          "Button callbackUrl POST failed",
          {
            callbackOrigin: "https://example.com",
            actionId: "approve",
            error: expect.any(Error),
          }
        );
        expect(loggedText()).not.toContain(CALLBACK_SECRET);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("onLockConflict", () => {
    it("should drop by default when lock is held", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      chat.onNewMention(handler);

      // Acquire lock to simulate another handler
      await mockState.acquireLock("slack:C123:1234.5678", 30000);

      const message = createTestMessage("msg-lock-1", "Hey @slack-bot");

      await expect(
        chat.handleIncomingMessage(mockAdapter, "slack:C123:1234.5678", message)
      ).rejects.toThrow(LockError);

      expect(handler).not.toHaveBeenCalled();
    });

    it("should force-release lock when onLockConflict is 'force'", async () => {
      const forceChat = new Chat({
        userName: "testbot",
        adapters: { slack: mockAdapter },
        state: mockState,
        logger: mockLogger,
        onLockConflict: "force",
      });

      await forceChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      forceChat.onNewMention(handler);

      // Acquire lock to simulate another handler
      await mockState.acquireLock("slack:C123:1234.5678", 30000);

      const message = createTestMessage("msg-lock-2", "Hey @slack-bot");

      await forceChat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(mockState.forceReleaseLock).toHaveBeenCalledWith(
        "slack:C123:1234.5678"
      );
      // Verify lock was re-acquired after force-release
      const lastAcquireCall = mockState.acquireLock.mock.calls.at(-1);
      expect(lastAcquireCall[0]).toBe("slack:C123:1234.5678");
      expect(handler).toHaveBeenCalled();
    });

    it("should support callback returning 'force'", async () => {
      const callbackChat = new Chat({
        userName: "testbot",
        adapters: { slack: mockAdapter },
        state: mockState,
        logger: mockLogger,
        onLockConflict: (_threadId, _message) => "force",
      });

      await callbackChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      callbackChat.onNewMention(handler);

      await mockState.acquireLock("slack:C123:1234.5678", 30000);

      const message = createTestMessage("msg-lock-3", "Hey @slack-bot");

      await callbackChat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(handler).toHaveBeenCalled();
    });

    it("should support callback returning 'drop'", async () => {
      const callbackChat = new Chat({
        userName: "testbot",
        adapters: { slack: mockAdapter },
        state: mockState,
        logger: mockLogger,
        onLockConflict: (_threadId, _message) => "drop",
      });

      await callbackChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      callbackChat.onNewMention(handler);

      await mockState.acquireLock("slack:C123:1234.5678", 30000);

      const message = createTestMessage("msg-lock-4", "Hey @slack-bot");

      await expect(
        callbackChat.handleIncomingMessage(
          mockAdapter,
          "slack:C123:1234.5678",
          message
        )
      ).rejects.toThrow(LockError);

      expect(handler).not.toHaveBeenCalled();
    });

    it("should support async callback", async () => {
      const asyncChat = new Chat({
        userName: "testbot",
        adapters: { slack: mockAdapter },
        state: mockState,
        logger: mockLogger,
        onLockConflict: async (_threadId, _message) => "force",
      });

      await asyncChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      asyncChat.onNewMention(handler);

      await mockState.acquireLock("slack:C123:1234.5678", 30000);

      const message = createTestMessage("msg-lock-5", "Hey @slack-bot");

      await asyncChat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      expect(handler).toHaveBeenCalled();
    });
  });

  describe("concurrency: lock lifetime", () => {
    // Token-checked, expiry-aware lock semantics matching the real state
    // adapters (createMockState's lock mock ignores expiry entirely).
    function installTokenLockMock(state: MockStateAdapter): void {
      let activeLock: Lock | undefined;
      let nextToken = 0;

      vi.mocked(state.acquireLock).mockImplementation(
        async (threadId, ttlMs) => {
          if (activeLock && activeLock.expiresAt > Date.now()) {
            return null;
          }
          activeLock = {
            threadId,
            token: `test-token-${++nextToken}`,
            expiresAt: Date.now() + ttlMs,
          };
          return activeLock;
        }
      );
      vi.mocked(state.extendLock).mockImplementation(async (lock, ttlMs) => {
        if (
          activeLock?.token !== lock.token ||
          activeLock.expiresAt <= Date.now()
        ) {
          return false;
        }
        activeLock.expiresAt = Date.now() + ttlMs;
        return true;
      });
      vi.mocked(state.releaseLock).mockImplementation(async (lock) => {
        if (activeLock?.token === lock.token) {
          activeLock = undefined;
        }
      });
    }

    it.each([
      "queue",
      "burst",
      "debounce",
    ] as const)("should keep the %s lock alive while a handler is running", async (strategy) => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("slack");
        installTokenLockMock(state);

        const queueChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: { strategy, debounceMs: 100 },
        });
        await queueChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        let inFlight = 0;
        let peakInFlight = 0;
        let releaseFirstHandler: (() => void) | undefined;
        const handler = vi.fn().mockImplementation(async (_thread, message) => {
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          if (message.id === "msg-long-1") {
            await new Promise<void>((resolve) => {
              releaseFirstHandler = resolve;
            });
          }
          inFlight--;
        });
        queueChat.onNewMention(handler);

        const first = queueChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-long-1", "Hey @slack-bot first")
        );
        await vi.waitFor(() => {
          expect(handler).toHaveBeenCalledTimes(1);
        });

        await vi.advanceTimersByTimeAsync(30_001);
        const second = queueChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-long-2", "Hey @slack-bot second")
        );
        await vi.advanceTimersByTimeAsync(200);

        const callsBeforeRelease = handler.mock.calls.length;
        releaseFirstHandler?.();
        await vi.waitFor(() => {
          expect(handler).toHaveBeenCalledTimes(2);
        });
        await vi.advanceTimersByTimeAsync(200);
        await Promise.all([first, second]);

        expect(callsBeforeRelease).toBe(1);
        expect(handler.mock.calls[1]?.[1]?.id).toBe("msg-long-2");
        expect(peakInFlight).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should stop renewing after maxLockLifetimeMs so a hung handler frees the thread", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("slack");
        installTokenLockMock(state);

        const queueChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: { strategy: "queue", maxLockLifetimeMs: 60_000 },
        });
        await queueChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        const handler = vi.fn().mockImplementation(async (_thread, message) => {
          if (message.id === "msg-hung-1") {
            // Hangs forever — simulates a handler stuck on an external call
            await new Promise<void>(() => {
              // Intentionally never resolves
            });
          }
        });
        queueChat.onNewMention(handler);

        queueChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-hung-1", "Hey @slack-bot first")
        );
        await vi.waitFor(() => {
          expect(handler).toHaveBeenCalledTimes(1);
        });

        // Renewal stops at 60s; the lock lapses one TTL (30s) later
        await vi.advanceTimersByTimeAsync(90_001);

        await queueChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-hung-2", "Hey @slack-bot second")
        );

        expect(handler).toHaveBeenCalledTimes(2);
        expect(handler.mock.calls[1]?.[1]?.id).toBe("msg-hung-2");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("concurrency: queue", () => {
    it("only bypasses the queue for adapters that opt out", async () => {
      const state = createMockState();
      const inline = {
        ...createMockAdapter("inline"),
        supportsQueuedMessages: false,
      };
      const record = vi.fn();
      const bot = new Chat({
        userName: "testbot",
        adapters: { inline, slack: mockAdapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
        telemetry: { record, startSpan: () => undefined },
      });
      await bot.initialize();
      bot.onDirectMessage(async () => {});

      for (const adapter of [inline, mockAdapter]) {
        const threadId = `${adapter.name}:D123:1`;
        await state.acquireLock(threadId, 30_000);
        await bot.handleIncomingMessage(
          adapter,
          threadId,
          createTestMessage(adapter.name, "hello", { threadId })
        );
      }

      expect(await state.queueDepth("inline:D123:1")).toBe(0);
      expect(await state.queueDepth("slack:D123:1")).toBe(1);
      expect(record).toHaveBeenCalledWith({
        type: "message.processed",
        platform: "inline",
        strategy: "concurrent",
        outcome: "success",
      });
    });

    it("should process queued messages with skipped context after handler finishes", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const receivedContexts: Array<
        { skipped: string[]; totalSinceLastHandler: number } | undefined
      > = [];
      const handler = vi
        .fn()
        .mockImplementation(async (_thread, _message, context) => {
          receivedContexts.push(
            context
              ? {
                  skipped: context.skipped.map((m: { text: string }) => m.text),
                  totalSinceLastHandler: context.totalSinceLastHandler,
                }
              : undefined
          );
        });
      queueChat.onNewMention(handler);

      // First message processes immediately (lock acquired)
      const msg1 = createTestMessage("msg-q-1", "Hey @slack-bot first");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg1
      );

      expect(handler).toHaveBeenCalledTimes(1);
      expect(receivedContexts[0]).toBeUndefined();
    });

    it("should enqueue messages when lock is held and drain after", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const receivedMessages: string[] = [];
      const receivedContexts: Array<
        { skipped: string[]; totalSinceLastHandler: number } | undefined
      > = [];

      const handler = vi
        .fn()
        .mockImplementation(async (_thread, message, context) => {
          receivedMessages.push(message.text);
          receivedContexts.push(
            context
              ? {
                  skipped: context.skipped.map((m: { text: string }) => m.text),
                  totalSinceLastHandler: context.totalSinceLastHandler,
                }
              : undefined
          );
        });
      queueChat.onNewMention(handler);

      // Pre-acquire lock to simulate busy handler
      await state.acquireLock("slack:C123:1234.5678", 30000);

      // These messages should be enqueued
      const msg1 = createTestMessage("msg-q-2", "Hey @slack-bot second");
      const msg2 = createTestMessage("msg-q-3", "Hey @slack-bot third");
      const msg3 = createTestMessage("msg-q-4", "Hey @slack-bot fourth");

      // Messages go to queue (no error thrown)
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg1
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg2
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg3
      );

      // Handler not called yet — lock was held
      expect(handler).not.toHaveBeenCalled();

      // Now release the lock and send a new message that acquires it
      await state.forceReleaseLock("slack:C123:1234.5678");
      const msg4 = createTestMessage("msg-q-5", "Hey @slack-bot fifth");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg4
      );

      // Handler should have been called for msg4 (direct) then msg3 (latest from queue)
      // msg4 runs first (lock holder), then drains queue: gets [msg1, msg2, msg3]
      // and calls handler with msg3 as message, [msg1, msg2] as skipped
      expect(handler).toHaveBeenCalledTimes(2);
      expect(receivedMessages[0]).toBe("Hey @slack-bot fifth");
      expect(receivedContexts[0]).toBeUndefined();
      expect(receivedMessages[1]).toBe("Hey @slack-bot fourth");
      expect(receivedContexts[1]).toEqual({
        skipped: ["Hey @slack-bot second", "Hey @slack-bot third"],
        totalSinceLastHandler: 3,
      });
    });

    it("should call onNewMention when a skipped queued message mentions the bot", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      queueChat.onNewMention(handler);

      await state.acquireLock("slack:C123:1234.5678", 30000);

      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-skip-mention-1", "Hey @slack-bot")
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-skip-mention-2", "please help")
      );

      await state.forceReleaseLock("slack:C123:1234.5678");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-skip-mention-3", "trigger")
      );

      expect(handler).toHaveBeenCalledTimes(1);
      const message = handler.mock.calls[0][1];
      const context = handler.mock.calls[0][2];
      expect(message.text).toBe("please help");
      expect(message.isMention).toBe(false);
      expect(
        context?.skipped.map((skipped) => ({
          text: skipped.text,
          isMention: skipped.isMention,
        }))
      ).toEqual([{ text: "Hey @slack-bot", isMention: true }]);
    });

    it("should keep a definitive non-mention on skipped queued messages", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const mentionHandler = vi.fn().mockResolvedValue(undefined);
      const messageHandler = vi.fn().mockResolvedValue(undefined);
      queueChat.onNewMention(mentionHandler);
      queueChat.onNewMessage(ANY_REGEX, messageHandler);

      await state.acquireLock("slack:C123:1234.5678", 30000);

      // The adapter inspected structured content and reported no mention, so
      // the text-looking mention must not be promoted while draining the queue.
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-skip-coded-1", "docs mention `@slack-bot`", {
          isMention: false,
        })
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-skip-coded-2", "please review this")
      );

      await state.forceReleaseLock("slack:C123:1234.5678");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-skip-coded-3", "trigger")
      );

      expect(mentionHandler).not.toHaveBeenCalled();

      // The earlier queued message must reach the batch as a skipped message
      // and stay a non-mention there.
      const batched = messageHandler.mock.calls.find(
        (call) => (call[2]?.skipped?.length ?? 0) > 0
      );
      expect(batched).toBeDefined();
      expect(batched?.[1].isMention).toBe(false);
      expect(
        batched?.[2]?.skipped.map((skipped) => ({
          text: skipped.text,
          isMention: skipped.isMention,
        }))
      ).toEqual([{ text: "docs mention `@slack-bot`", isMention: false }]);
    });

    it("should continue to message patterns when skipped queued mention has no handler", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      queueChat.onNewMessage(HELP_REGEX, handler);

      await state.acquireLock("slack:C123:1234.5678", 30000);

      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-pattern-1", "Hey @slack-bot")
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-pattern-2", "please help")
      );

      await state.forceReleaseLock("slack:C123:1234.5678");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-q-pattern-3", "trigger")
      );

      expect(handler).toHaveBeenCalledTimes(1);
      const message = handler.mock.calls[0][1];
      const context = handler.mock.calls[0][2];
      expect(message.text).toBe("please help");
      expect(message.isMention).toBe(false);
      expect(
        context?.skipped.map((skipped) => ({
          text: skipped.text,
          isMention: skipped.isMention,
        }))
      ).toEqual([{ text: "Hey @slack-bot", isMention: true }]);
    });
  });

  describe("concurrency: queue attachment rehydration", () => {
    function createJsonRoundtripState() {
      const state = createMockState();
      const realEnqueue = state.enqueue.getMockImplementation();
      if (!realEnqueue) {
        throw new Error("Expected enqueue to have a mock implementation");
      }
      vi.mocked(state.enqueue).mockImplementation(
        async (threadId, entry, maxSize) => {
          // Simulate real state adapter: JSON.stringify strips functions
          const serialized = JSON.parse(JSON.stringify(entry));
          return realEnqueue(threadId, serialized, maxSize);
        }
      );
      return state;
    }

    it("should call rehydrateAttachment on deserialized attachments missing fetchData", async () => {
      const state = createJsonRoundtripState();
      const adapter = createMockAdapter("slack");
      const mockFetchData = vi.fn().mockResolvedValue(Buffer.from("data"));
      adapter.rehydrateAttachment = vi.fn().mockImplementation((att) => ({
        ...att,
        fetchData: mockFetchData,
      }));
      const mockSubject = {
        type: "issue",
        id: "ENG-1",
        title: "Original message subject",
        raw: {},
      };
      adapter.fetchSubject = vi.fn().mockResolvedValue(mockSubject);

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const receivedAttachments: unknown[] = [];
      let receivedReplyTo: Message | undefined;
      let receivedReplyToSubject: unknown;
      queueChat.onNewMention(
        vi.fn().mockImplementation(async (_thread, message) => {
          receivedAttachments.push(message.attachments);
          if (message.replyTo) {
            receivedReplyTo = message.replyTo;
            receivedReplyToSubject = await message.replyTo.subject;
          }
        })
      );

      // Pre-acquire lock so the message gets enqueued (and JSON-serialized)
      await state.acquireLock("slack:C123:1234.5678", 30000);

      const msg = createTestMessage("msg-att-1", "Hey @slack-bot file", {
        attachments: [
          {
            type: "file" as const,
            url: "https://example.com/f.pdf",
            name: "f.pdf",
            fetchMetadata: { url: "https://example.com/f.pdf" },
            fetchData: () => Promise.resolve(Buffer.from("original")),
          },
        ],
        replyTo: createTestMessage("msg-original", "Original", {
          raw: { reply: true },
          attachments: [
            {
              type: "file" as const,
              name: "reply.pdf",
              fetchMetadata: { url: "https://example.com/reply.pdf" },
              fetchData: () => Promise.resolve(Buffer.from("original")),
            },
          ],
        }),
      });

      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg
      );

      // Release lock and trigger drain with a new message
      await state.forceReleaseLock("slack:C123:1234.5678");
      const trigger = createTestMessage("msg-att-2", "Hey @slack-bot trigger");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        trigger
      );

      // rehydrateAttachment should have been called for the queued message
      expect(adapter.rehydrateAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "file",
          fetchMetadata: { url: "https://example.com/f.pdf" },
        }),
        { raw: msg.raw, index: 0 }
      );
      expect(adapter.rehydrateAttachment).toHaveBeenCalledWith(
        expect.objectContaining({ name: "reply.pdf" }),
        { raw: { reply: true }, index: 0 }
      );

      // The handler should receive the attachment with fetchData restored
      expect(receivedAttachments.length).toBeGreaterThanOrEqual(1);
      const queuedAttachments = receivedAttachments.find(
        (atts) =>
          Array.isArray(atts) && atts.length > 0 && atts[0].name === "f.pdf"
      ) as { fetchData?: () => Promise<Buffer> }[];
      expect(queuedAttachments).toBeDefined();
      expect(queuedAttachments[0].fetchData).toBe(mockFetchData);
      expect(receivedReplyTo).toBeInstanceOf(Message);
      expect(receivedReplyTo?.attachments[0]?.fetchData).toBe(mockFetchData);
      expect(receivedReplyToSubject).toEqual(mockSubject);
      expect(adapter.fetchSubject).toHaveBeenCalledWith({ reply: true });
    });

    it("should skip rehydration for attachments that already have fetchData", async () => {
      const state = createMockState(); // no JSON roundtrip — Message survives as instance
      const adapter = createMockAdapter("slack");
      adapter.rehydrateAttachment = vi.fn();

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const originalFetchData = vi
        .fn()
        .mockResolvedValue(Buffer.from("original"));

      const receivedAttachments: unknown[] = [];
      queueChat.onNewMention(
        vi.fn().mockImplementation(async (_thread, message) => {
          receivedAttachments.push(message.attachments);
        })
      );

      await state.acquireLock("slack:C123:1234.5678", 30000);

      const msg = createTestMessage("msg-skip-1", "Hey @slack-bot file", {
        attachments: [
          {
            type: "file" as const,
            url: "https://example.com/f.pdf",
            fetchData: originalFetchData,
          },
        ],
      });

      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg
      );

      await state.forceReleaseLock("slack:C123:1234.5678");
      const trigger = createTestMessage("msg-skip-2", "Hey @slack-bot trigger");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        trigger
      );

      // rehydrateAttachment should NOT have been called — fetchData was already present
      expect(adapter.rehydrateAttachment).not.toHaveBeenCalled();
    });

    it("should leave attachments unchanged when adapter has no rehydrateAttachment", async () => {
      const state = createJsonRoundtripState();
      const adapter = createMockAdapter("slack");
      // adapter has no rehydrateAttachment (default from createMockAdapter)

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const receivedAttachments: unknown[] = [];
      queueChat.onNewMention(
        vi.fn().mockImplementation(async (_thread, message) => {
          receivedAttachments.push(message.attachments);
        })
      );

      await state.acquireLock("slack:C123:1234.5678", 30000);

      const msg = createTestMessage("msg-noop-1", "Hey @slack-bot file", {
        attachments: [
          {
            type: "file" as const,
            url: "https://example.com/f.pdf",
            fetchMetadata: { url: "https://example.com/f.pdf" },
            fetchData: () => Promise.resolve(Buffer.from("data")),
          },
        ],
      });

      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg
      );

      await state.forceReleaseLock("slack:C123:1234.5678");
      const trigger = createTestMessage("msg-noop-2", "Hey @slack-bot trigger");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        trigger
      );

      // Attachment should still have fetchMetadata but no fetchData (lost in JSON roundtrip)
      const queuedAttachments = receivedAttachments.find(
        (atts) =>
          Array.isArray(atts) &&
          atts.length > 0 &&
          atts[0].url === "https://example.com/f.pdf"
      ) as { fetchData?: unknown; fetchMetadata?: unknown }[];
      expect(queuedAttachments).toBeDefined();
      expect(queuedAttachments[0].fetchMetadata).toEqual({
        url: "https://example.com/f.pdf",
      });
      expect(queuedAttachments[0].fetchData).toBeUndefined();
    });
  });

  describe("concurrency: queue subject rehydration", () => {
    it("should wire adapter on queued message so fetchSubject works after JSON roundtrip", async () => {
      const state = createMockState();
      const realEnqueue = state.enqueue.getMockImplementation();
      if (!realEnqueue) {
        throw new Error("Expected enqueue mock");
      }
      vi.mocked(state.enqueue).mockImplementation(
        async (threadId, entry, maxSize) => {
          const serialized = JSON.parse(JSON.stringify(entry));
          return realEnqueue(threadId, serialized, maxSize);
        }
      );

      const adapter = createMockAdapter("slack");
      const mockSubject = {
        type: "issue",
        id: "ENG-1",
        title: "Queue test",
        raw: {},
      };
      adapter.fetchSubject = vi.fn().mockResolvedValue(mockSubject);

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      let receivedSubject: unknown = "not-called";
      queueChat.onNewMention(
        vi.fn().mockImplementation(async (_thread, message) => {
          receivedSubject = await message.subject;
        })
      );

      await state.acquireLock("slack:C123:1234.5678", 30000);

      const msg = createTestMessage("msg-sub-q", "Hey @slack-bot test");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg
      );

      await state.forceReleaseLock("slack:C123:1234.5678");
      const trigger = createTestMessage("msg-sub-trigger", "Hey @slack-bot go");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        trigger
      );

      expect(receivedSubject).toEqual(mockSubject);
      expect(adapter.fetchSubject).toHaveBeenCalledTimes(2);
    });
  });

  describe("concurrency: queue with onSubscribedMessage", () => {
    it("should pass skipped context to subscribed message handlers", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const receivedMessages: string[] = [];
      const receivedContexts: Array<
        { skipped: string[]; totalSinceLastHandler: number } | undefined
      > = [];

      queueChat.onNewMention(async (thread) => {
        await thread.subscribe();
      });

      queueChat.onSubscribedMessage(async (_thread, message, context) => {
        receivedMessages.push(message.text);
        receivedContexts.push(
          context
            ? {
                skipped: context.skipped.map((m: { text: string }) => m.text),
                totalSinceLastHandler: context.totalSinceLastHandler,
              }
            : undefined
        );
      });

      // First message: mention that subscribes the thread
      const msg0 = createTestMessage(
        "msg-sub-0",
        "Hey @slack-bot subscribe me"
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg0
      );

      // Now the thread is subscribed. Pre-acquire lock to simulate busy handler.
      await state.acquireLock("slack:C123:1234.5678", 30000);

      // These messages go to subscribed handler — but lock is held, so they queue
      const msg1 = createTestMessage("msg-sub-1", "first follow-up");
      const msg2 = createTestMessage("msg-sub-2", "second follow-up");
      const msg3 = createTestMessage("msg-sub-3", "third follow-up");

      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg1
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg2
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg3
      );

      // Release lock and send another message
      await state.forceReleaseLock("slack:C123:1234.5678");
      const msg4 = createTestMessage("msg-sub-4", "fourth follow-up");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg4
      );

      // msg4 processed directly (no context), then queue drained:
      // [msg1, msg2, msg3] → handler(msg3, { skipped: [msg1, msg2] })
      expect(receivedMessages).toEqual(["fourth follow-up", "third follow-up"]);
      expect(receivedContexts[0]).toBeUndefined();
      expect(receivedContexts[1]).toEqual({
        skipped: ["first follow-up", "second follow-up"],
        totalSinceLastHandler: 3,
      });
    });
  });

  describe("concurrency: queue edge cases", () => {
    it.each([
      ["queue", "drop-newest", ["one", "two"], 3],
      ["burst", "drop-newest", ["one", "two"], 3],
      ["queue", "drop-oldest", ["two", "three"], 0],
      ["burst", "drop-oldest", ["two", "three"], 0],
      ["debounce", "drop-newest", ["two", "three"], 0],
    ] as const)("%s with %s retains the right messages and only reads depth when needed", async (strategy, onQueueFull, retained, depthReads) => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");
      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: { strategy, maxQueueSize: 2, onQueueFull },
      });
      await queueChat.initialize();
      const threadId = "slack:C123:1234.5678";
      await state.acquireLock(threadId, 30000);

      for (const id of ["one", "two", "three"]) {
        await queueChat.handleIncomingMessage(
          adapter,
          threadId,
          createTestMessage(id, `Hey @slack-bot ${id}`)
        );
      }

      expect(state.queueDepth).toHaveBeenCalledTimes(depthReads);
      for (const id of retained) {
        expect((await state.dequeue(threadId))?.message.id).toBe(id);
      }
      expect(await state.dequeue(threadId)).toBeNull();
    });

    it("should drop oldest when queue is full with drop-oldest policy", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: {
          strategy: "queue",
          maxQueueSize: 2,
          onQueueFull: "drop-oldest",
        },
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const receivedMessages: string[] = [];
      queueChat.onNewMention(
        vi.fn().mockImplementation(async (_thread, message) => {
          receivedMessages.push(message.text);
        })
      );

      // Hold the lock
      await state.acquireLock("slack:C123:1234.5678", 30000);

      // Enqueue 3 messages with maxSize 2 → first should be evicted
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-do-1", "Hey @slack-bot one")
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-do-2", "Hey @slack-bot two")
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-do-3", "Hey @slack-bot three")
      );

      expect(await state.queueDepth("slack:C123:1234.5678")).toBe(2);

      // Release and trigger drain
      await state.forceReleaseLock("slack:C123:1234.5678");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-do-4", "Hey @slack-bot four")
      );

      // msg-do-4 processed directly, then drain gets [msg-do-2, msg-do-3]
      // (msg-do-1 was evicted), processes msg-do-3 with skipped [msg-do-2]
      expect(receivedMessages[0]).toBe("Hey @slack-bot four");
      expect(receivedMessages[1]).toBe("Hey @slack-bot three");
    });

    it("should skip expired entries during drain", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: {
          strategy: "queue",
          queueEntryTtlMs: 1, // Expire almost immediately
        },
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const receivedMessages: string[] = [];
      queueChat.onNewMention(
        vi.fn().mockImplementation(async (_thread, message) => {
          receivedMessages.push(message.text);
        })
      );

      // Hold the lock
      await state.acquireLock("slack:C123:1234.5678", 30000);

      // Enqueue a message with 1ms TTL
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-exp-1", "Hey @slack-bot expired")
      );

      // Wait for TTL to expire
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Release and trigger drain
      await state.forceReleaseLock("slack:C123:1234.5678");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-exp-2", "Hey @slack-bot fresh")
      );

      // Only the fresh message should be processed (expired one skipped)
      expect(receivedMessages).toEqual(["Hey @slack-bot fresh"]);
    });

    it("should work with onNewMessage pattern handlers", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const receivedMessages: string[] = [];
      queueChat.onNewMessage(
        HELP_REGEX,
        vi.fn().mockImplementation(async (_thread, message, context) => {
          receivedMessages.push(message.text);
          if (context) {
            for (const s of context.skipped) {
              receivedMessages.push(`skipped:${s.text}`);
            }
          }
        })
      );

      // Hold the lock
      await state.acquireLock("slack:C123:1234.5678", 30000);

      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-pat-1", "!help first")
      );
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-pat-2", "!help second")
      );

      // Release and trigger drain
      await state.forceReleaseLock("slack:C123:1234.5678");
      await queueChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        createTestMessage("msg-pat-3", "!help third")
      );

      // Direct message processed, then drain with skipped context
      expect(receivedMessages[0]).toBe("!help third");
      expect(receivedMessages[1]).toBe("!help second");
      expect(receivedMessages[2]).toBe("skipped:!help first");
    });
  });

  describe("concurrency: debounce", () => {
    it("should debounce the first message and process after delay", async () => {
      vi.useFakeTimers();
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const debounceChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: { strategy: "debounce", debounceMs: 100 },
      });

      await debounceChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      debounceChat.onNewMention(handler);

      const msg = createTestMessage("msg-d-1", "Hey @slack-bot debounce");

      // Start processing — acquires lock, enters debounce loop
      const promise = debounceChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg
      );

      // Handler should NOT be called yet (debounce timer hasn't fired)
      expect(handler).not.toHaveBeenCalled();

      // Advance past the debounce window, plus the empty-queue check that
      // follows the dispatch
      await vi.advanceTimersByTimeAsync(250);
      await promise;

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0][1].text).toBe("Hey @slack-bot debounce");

      vi.useRealTimers();
    });

    it("should only process the last message in a burst", async () => {
      vi.useFakeTimers();
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const debounceChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: { strategy: "debounce", debounceMs: 100 },
      });

      await debounceChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      debounceChat.onNewMention(handler);

      // First message acquires lock and enters debounce loop
      const msg1 = createTestMessage("msg-d-2", "Hey @slack-bot first");
      const promise = debounceChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg1
      );

      // Second message while debounce is waiting — overwrites pending
      const msg2 = createTestMessage("msg-d-3", "Hey @slack-bot second");
      await debounceChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg2
      );

      // Third message — overwrites again
      const msg3 = createTestMessage("msg-d-4", "Hey @slack-bot third");
      await debounceChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg3
      );

      // Advance past first debounce — should see msg3 replaced msg1
      // but msg3 superseded it, so debounce loops again
      await vi.advanceTimersByTimeAsync(150);
      // Advance past second debounce
      await vi.advanceTimersByTimeAsync(150);
      await promise;

      // Only one handler call with the last message
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0][1].text).toBe("Hey @slack-bot third");

      vi.useRealTimers();
    });

    it("should call onNewMention when a skipped debounced message mentions the bot", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("slack");

        const debounceChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: { strategy: "debounce", debounceMs: 100 },
        });

        await debounceChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        const handler = vi.fn().mockResolvedValue(undefined);
        debounceChat.onNewMention(handler);

        const promise = debounceChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-d-skip-mention-1", "Hey @slack-bot")
        );
        await debounceChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-d-skip-mention-2", "please help")
        );

        await vi.advanceTimersByTimeAsync(250);
        await promise;

        expect(handler).toHaveBeenCalledTimes(1);
        const message = handler.mock.calls[0][1];
        const context = handler.mock.calls[0][2];
        expect(message.text).toBe("please help");
        expect(message.isMention).toBe(false);
        expect(
          context?.skipped.map((skipped) => ({
            text: skipped.text,
            isMention: skipped.isMention,
          }))
        ).toEqual([{ text: "Hey @slack-bot", isMention: true }]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("concurrency: burst", () => {
    it("should collapse an idle burst into the latest message with skipped context", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("slack");

        const burstChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: {
            strategy: "burst",
            debounceMs: 100,
          },
        });

        await burstChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        const receivedMessages: string[] = [];
        const receivedContexts: Array<
          { skipped: string[]; totalSinceLastHandler: number } | undefined
        > = [];

        burstChat.onNewMention(
          vi.fn().mockImplementation(async (_thread, message, context) => {
            receivedMessages.push(message.text);
            receivedContexts.push(
              context
                ? {
                    skipped: context.skipped.map(
                      (m: { text: string }) => m.text
                    ),
                    totalSinceLastHandler: context.totalSinceLastHandler,
                  }
                : undefined
            );
          })
        );

        const msg1 = createTestMessage("msg-burst-1", "Hey @slack-bot first");
        const promise = burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          msg1
        );

        const msg2 = createTestMessage("msg-burst-2", "Hey @slack-bot second");
        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          msg2
        );

        const msg3 = createTestMessage("msg-burst-3", "Hey @slack-bot third");
        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          msg3
        );

        expect(receivedMessages).toEqual([]);

        await vi.advanceTimersByTimeAsync(150);
        await promise;

        expect(receivedMessages).toEqual(["Hey @slack-bot third"]);
        expect(receivedContexts).toEqual([
          {
            skipped: ["Hey @slack-bot first", "Hey @slack-bot second"],
            totalSinceLastHandler: 3,
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should call onNewMention when a skipped burst message mentions the bot", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("slack");

        const burstChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: {
            strategy: "burst",
            debounceMs: 100,
          },
        });

        await burstChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        const handler = vi.fn().mockResolvedValue(undefined);
        burstChat.onNewMention(handler);

        const promise = burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-skip-mention-1", "Hey @slack-bot")
        );
        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-skip-mention-2", "please help")
        );

        await vi.advanceTimersByTimeAsync(150);
        await promise;

        expect(handler).toHaveBeenCalledTimes(1);
        const message = handler.mock.calls[0][1];
        const context = handler.mock.calls[0][2];
        expect(message.text).toBe("please help");
        expect(message.isMention).toBe(false);
        expect(
          context?.skipped.map((skipped) => ({
            text: skipped.text,
            isMention: skipped.isMention,
          }))
        ).toEqual([{ text: "Hey @slack-bot", isMention: true }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should process a lone idle message after the debounce window", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("slack");

        const burstChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: {
            strategy: "burst",
            debounceMs: 100,
          },
        });

        await burstChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        const handler = vi.fn().mockResolvedValue(undefined);
        burstChat.onNewMention(handler);

        const msg = createTestMessage("msg-burst-4", "Hey @slack-bot solo");
        const promise = burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          msg
        );

        expect(handler).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(150);
        await promise;

        expect(handler).toHaveBeenCalledTimes(1);
        expect(handler.mock.calls[0][1].text).toBe("Hey @slack-bot solo");
        expect(handler.mock.calls[0][2]).toEqual({
          skipped: [],
          totalSinceLastHandler: 1,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("should drain messages that arrive while the debounced handler is running", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("slack");

        const burstChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: {
            strategy: "burst",
            debounceMs: 100,
          },
        });

        await burstChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        const receivedMessages: string[] = [];
        const receivedContexts: Array<
          { skipped: string[]; totalSinceLastHandler: number } | undefined
        > = [];
        let releaseFirstHandler: (() => void) | undefined;

        burstChat.onNewMention(
          vi.fn().mockImplementation(async (_thread, message, context) => {
            receivedMessages.push(message.text);
            receivedContexts.push(
              context
                ? {
                    skipped: context.skipped.map(
                      (m: { text: string }) => m.text
                    ),
                    totalSinceLastHandler: context.totalSinceLastHandler,
                  }
                : undefined
            );

            if (message.id === "msg-burst-drain-2") {
              await new Promise<void>((resolve) => {
                releaseFirstHandler = resolve;
              });
            }
          })
        );

        const firstPromise = burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-drain-1", "Hey @slack-bot first")
        );

        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-drain-2", "Hey @slack-bot second")
        );

        await vi.advanceTimersByTimeAsync(150);

        expect(receivedMessages).toEqual(["Hey @slack-bot second"]);

        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-drain-3", "Hey @slack-bot third")
        );
        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-drain-4", "Hey @slack-bot fourth")
        );

        releaseFirstHandler?.();
        await firstPromise;

        expect(receivedMessages).toEqual([
          "Hey @slack-bot second",
          "Hey @slack-bot fourth",
        ]);
        expect(receivedContexts).toEqual([
          {
            skipped: ["Hey @slack-bot first"],
            totalSinceLastHandler: 2,
          },
          {
            skipped: ["Hey @slack-bot third"],
            totalSinceLastHandler: 2,
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should respect drop-newest when the queue fills during debounce", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("slack");

        const burstChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: {
            strategy: "burst",
            debounceMs: 100,
            maxQueueSize: 2,
            onQueueFull: "drop-newest",
          },
        });

        await burstChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        const receivedMessages: string[] = [];
        const receivedContexts: Array<
          { skipped: string[]; totalSinceLastHandler: number } | undefined
        > = [];

        burstChat.onNewMention(
          vi.fn().mockImplementation(async (_thread, message, context) => {
            receivedMessages.push(message.text);
            receivedContexts.push(
              context
                ? {
                    skipped: context.skipped.map(
                      (m: { text: string }) => m.text
                    ),
                    totalSinceLastHandler: context.totalSinceLastHandler,
                  }
                : undefined
            );
          })
        );

        const promise = burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-drop-1", "Hey @slack-bot one")
        );
        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-drop-2", "Hey @slack-bot two")
        );
        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-drop-3", "Hey @slack-bot three")
        );

        expect(await state.queueDepth("slack:C123:1234.5678")).toBe(2);

        await vi.advanceTimersByTimeAsync(150);
        await promise;

        expect(receivedMessages).toEqual(["Hey @slack-bot two"]);
        expect(receivedContexts).toEqual([
          {
            skipped: ["Hey @slack-bot one"],
            totalSinceLastHandler: 2,
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should rehydrate queued messages after JSON roundtrip", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const realEnqueue = state.enqueue.getMockImplementation();
        if (!realEnqueue) {
          throw new Error("Expected enqueue mock");
        }
        vi.mocked(state.enqueue).mockImplementation(
          async (threadId, entry, maxSize) => {
            const serialized = JSON.parse(JSON.stringify(entry));
            return realEnqueue(threadId, serialized, maxSize);
          }
        );

        const adapter = createMockAdapter("slack");
        const mockSubject = {
          type: "issue",
          id: "ENG-414",
          title: "Burst test",
          raw: {},
        };
        adapter.fetchSubject = vi.fn().mockResolvedValue(mockSubject);

        const burstChat = new Chat({
          userName: "testbot",
          adapters: { slack: adapter },
          state,
          logger: mockLogger,
          concurrency: {
            strategy: "burst",
            debounceMs: 100,
          },
        });

        await burstChat.webhooks.slack(
          new Request("http://test.com", { method: "POST" })
        );

        let receivedSubject: unknown = "not-called";
        let receivedSkippedSubject: unknown = "not-called";
        burstChat.onNewMention(
          vi.fn().mockImplementation(async (_thread, message, context) => {
            receivedSubject = await message.subject;
            receivedSkippedSubject = await context?.skipped[0]?.subject;
          })
        );

        const promise = burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-json-1", "Hey @slack-bot one")
        );
        await burstChat.handleIncomingMessage(
          adapter,
          "slack:C123:1234.5678",
          createTestMessage("msg-burst-json-2", "Hey @slack-bot two")
        );

        await vi.advanceTimersByTimeAsync(150);
        await promise;

        expect(receivedSubject).toEqual(mockSubject);
        expect(receivedSkippedSubject).toEqual(mockSubject);
        expect(adapter.fetchSubject).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("concurrency: entries enqueued around lock release", () => {
    const threadId = "slack:C123:1234.5678";
    const strategies = ["queue", "burst", "debounce"] as const;

    function gate(): { open: () => void; opened: Promise<void> } {
      let open: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, opened };
    }

    async function setupQueue(strategy: (typeof strategies)[number]) {
      const state = createMockState();
      const adapter = createMockAdapter("slack");
      const chat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: { strategy, debounceMs: 1 },
      });
      await chat.initialize();
      const send = (id: string) =>
        chat.handleIncomingMessage(
          adapter,
          threadId,
          createTestMessage(id, `Hey @slack-bot ${id}`)
        );
      return { adapter, chat, send, state };
    }

    async function setupGatedChat(strategy: (typeof strategies)[number]) {
      const { adapter, chat, state } = await setupQueue(strategy);
      const acquireLock = vi.mocked(state.acquireLock).getMockImplementation();
      const dequeue = vi.mocked(state.dequeue).getMockImplementation();
      const enqueue = vi.mocked(state.enqueue).getMockImplementation();
      const releaseLock = vi.mocked(state.releaseLock).getMockImplementation();
      if (!(acquireLock && dequeue && enqueue && releaseLock)) {
        throw new Error("Expected state methods to have mock implementations");
      }

      const first = createTestMessage(
        `msg-release-${strategy}-1`,
        "Hey @slack-bot first"
      );
      const second = createTestMessage(
        `msg-release-${strategy}-2`,
        "Hey @slack-bot second"
      );

      // Keeps the first handler running until the second message is on the
      // enqueue path.
      const secondSawBusyLock = gate();
      vi.mocked(state.acquireLock).mockImplementation(async (key, ttlMs) => {
        const lock = await acquireLock(key, ttlMs);
        if (!lock) {
          secondSawBusyLock.open();
        }
        return lock;
      });

      const handled: string[] = [];
      const run: { secondTask?: Promise<void>; firstTurnDone: boolean } = {
        firstTurnDone: false,
      };
      chat.onNewMention(async (_thread, message) => {
        handled.push(message.text);
        if (message.id === first.id) {
          run.secondTask = chat.handleIncomingMessage(
            adapter,
            threadId,
            second
          );
          await secondSawBusyLock.opened;
          run.firstTurnDone = true;
        }
      });

      return {
        adapter,
        chat,
        first,
        handled,
        real: { dequeue, enqueue, releaseLock },
        run,
        second,
        state,
      };
    }

    it.each(
      strategies
    )("keeps draining %s after consecutive failures and rejects with the first error", async (strategy) => {
      const { chat, send, state } = await setupQueue(strategy);
      const firstError = new Error("first failed");
      const secondError = new Error("second failed");
      const handled: string[] = [];
      chat.onNewMention(async (_thread, message) => {
        handled.push(message.id);
        if (message.id === "first") {
          await send("second");
          throw firstError;
        }
        if (message.id === "second") {
          await send("third");
          throw secondError;
        }
      });

      await expect(send("first")).rejects.toBe(firstError);
      expect(handled).toEqual(["first", "second", "third"]);
      expect(await state.queueDepth(threadId)).toBe(0);
      expect(await state.acquireLock(threadId, 30_000)).not.toBeNull();
    });

    it("checks again after a failing re-drain without replaying the first turn", async () => {
      const { chat, send, state } = await setupQueue("queue");
      const release = vi.mocked(state.releaseLock).getMockImplementation();
      if (!release) {
        throw new Error("Expected a lock implementation");
      }
      const pending = ["second", "third"];
      vi.mocked(state.releaseLock).mockImplementation(async (lock) => {
        const next = pending.shift();
        if (next) {
          await send(next);
        }
        await release(lock);
      });
      const failure = new Error("second failed");
      const handled: string[] = [];
      chat.onNewMention(async (_, message) => {
        handled.push(message.id);
        if (message.id === "second") {
          throw failure;
        }
      });
      await expect(send("first")).rejects.toBe(failure);
      expect(handled).toEqual(["first", "second", "third"]);
      expect(await state.queueDepth(threadId)).toBe(0);
    });

    it.each(
      strategies
    )("stops the %s drain when subscription lookup fails", async (strategy) => {
      const { chat, send, state } = await setupQueue(strategy);
      const failure = new Error("subscription unavailable");
      const handled: string[] = [];
      chat.onNewMention(async (_, message) => {
        handled.push(message.id);
      });
      vi.mocked(state.isSubscribed).mockImplementationOnce(async () => {
        await send("second");
        throw failure;
      });

      await expect(send("first")).rejects.toBe(failure);
      expect(handled).toEqual([]);
      expect((await state.dequeue(threadId))?.message.id).toBe("second");
      expect(await state.acquireLock(threadId, 30_000)).not.toBeNull();
    });

    it("stops draining if the adapter fails after a handler ran", async () => {
      const { adapter, chat, send, state } = await setupQueue("queue");
      const failure = new Error("adapter turn failed");
      adapter.runMessageTurn = async (
        _thread,
        _message,
        _mention,
        dispatch
      ) => {
        await dispatch();
        throw failure;
      };
      const handled: string[] = [];
      chat.onNewMention(async (_, message) => {
        handled.push(message.id);
        if (message.id === "first") {
          await send("second");
        }
      });

      await expect(send("first")).rejects.toBe(failure);
      expect(handled).toEqual(["first"]);
      expect((await state.dequeue(threadId))?.message.id).toBe("second");
    });

    it("does not retry a failed dequeue in a loop", async () => {
      const { send, state } = await setupQueue("queue");
      const error = new Error("state unavailable");
      vi.mocked(state.dequeue).mockRejectedValueOnce(error);
      await expect(send("first")).rejects.toBe(error);
      expect(state.dequeue).toHaveBeenCalledTimes(1);
      expect(await state.acquireLock(threadId, 30_000)).not.toBeNull();
    });

    it("preserves the handler error if the post-release check fails", async () => {
      const { chat, send, state } = await setupQueue("queue");
      const failure = new Error("handler failed");
      chat.onNewMention(async () => {
        throw failure;
      });
      vi.mocked(state.queueDepth).mockRejectedValueOnce(
        new Error("read failed")
      );
      await expect(send("first")).rejects.toBe(failure);
      expect(state.queueDepth).toHaveBeenCalledOnce();
      expect(await state.acquireLock(threadId, 30_000)).not.toBeNull();
    });

    it("leaves pending work to the next holder after losing ownership", async () => {
      const { chat, send, state } = await setupQueue("queue");
      const handled: string[] = [];
      chat.onNewMention(async (_, message) => {
        handled.push(message.id);
        if (message.id === "first") {
          await send("second");
        }
      });
      vi.mocked(state.acquireLock)
        .mockResolvedValueOnce({
          threadId,
          token: "expired",
          expiresAt: Date.now() - 1,
        })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      await send("first");
      expect(handled).toEqual(["first"]);
      expect((await state.dequeue(threadId))?.message.id).toBe("second");
    });

    it.each([
      "burst",
      "debounce",
    ] as const)("does not start a %s window when the holder already drained the sender's message", async (strategy) => {
      const { chat, send, state } = await setupQueue(strategy);
      const enqueue = vi.mocked(state.enqueue).getMockImplementation();
      if (!enqueue) {
        throw new Error("Expected an enqueue implementation");
      }
      const written = gate();
      const retry = gate();
      vi.mocked(state.enqueue).mockImplementation(
        async (key, entry, maxSize) => {
          const depth = await enqueue(key, entry, maxSize);
          if (entry.message.id === "second") {
            // The write is visible, but the sender hasn't received its result.
            written.open();
            await retry.opened;
          }
          return depth;
        }
      );
      const handled: string[] = [];
      let second: Promise<void> | undefined;
      chat.onNewMention(async (_, message) => {
        handled.push(message.id);
        if (message.id === "first") {
          second = send("second");
          await written.opened;
        }
      });
      await send("first");
      expect(handled).toEqual(["first", "second"]);
      expect(await state.queueDepth(threadId)).toBe(0);

      vi.useFakeTimers();
      try {
        retry.open();
        await vi.advanceTimersByTimeAsync(0);
        expect(await state.acquireLock(threadId, 30_000)).not.toBeNull();
        await second;
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      "burst",
      "debounce",
    ] as const)("skips the %s window when another worker drained the queue before reacquisition", async (strategy) => {
      const { send, state } = await setupQueue(strategy);
      const release = vi.mocked(state.releaseLock).getMockImplementation();
      if (!release) {
        throw new Error("Expected a release implementation");
      }
      const checked = gate();
      const reacquire = gate();
      vi.mocked(state.releaseLock).mockImplementationOnce(async (lock) => {
        await send("second");
        await release(lock);
        const depth = await state.queueDepth(threadId);
        vi.mocked(state.queueDepth).mockImplementationOnce(async () => {
          checked.open();
          await reacquire.opened;
          return depth;
        });
      });

      const first = send("first");
      await checked.opened;
      const other = await state.acquireLock(threadId, 30_000);
      if (!other) {
        throw new Error("Expected the lock to be free");
      }
      expect((await state.dequeue(threadId))?.message.id).toBe("second");
      await state.releaseLock(other);

      vi.useFakeTimers();
      try {
        reacquire.open();
        await vi.advanceTimersByTimeAsync(0);
        expect(await state.acquireLock(threadId, 30_000)).not.toBeNull();
        await first;
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(
      strategies
    )("should drain a %s entry enqueued between the holder's last dequeue and its lock release", async (strategy) => {
      const { adapter, chat, first, handled, real, run, second, state } =
        await setupGatedChat(strategy);

      const holderDrained = gate();
      vi.mocked(state.dequeue).mockImplementation(async (key) => {
        const entry = await real.dequeue(key);
        if (!entry && run.firstTurnDone) {
          holderDrained.open();
        }
        return entry;
      });
      vi.mocked(state.enqueue).mockImplementation(
        async (key, entry, maxSize) => {
          if (entry.message.id === second.id) {
            await holderDrained.opened;
          }
          return real.enqueue(key, entry, maxSize);
        }
      );
      vi.mocked(state.releaseLock).mockImplementation(async (lock) => {
        // Hold the lock until the second message has given up on it
        await run.secondTask;
        await real.releaseLock(lock);
      });

      await chat.handleIncomingMessage(adapter, threadId, first);
      await run.secondTask;

      expect(handled).toEqual([
        "Hey @slack-bot first",
        "Hey @slack-bot second",
      ]);
      expect(await state.queueDepth(threadId)).toBe(0);
    });

    it.each(
      strategies
    )("should drain a %s entry enqueued after the holder released the lock", async (strategy) => {
      const { adapter, chat, first, handled, real, run, second, state } =
        await setupGatedChat(strategy);

      const firstFinished = gate();
      vi.mocked(state.enqueue).mockImplementation(
        async (key, entry, maxSize) => {
          if (entry.message.id === second.id) {
            await firstFinished.opened;
          }
          return real.enqueue(key, entry, maxSize);
        }
      );

      await chat.handleIncomingMessage(adapter, threadId, first);
      firstFinished.open();
      await run.secondTask;

      expect(handled).toEqual([
        "Hey @slack-bot first",
        "Hey @slack-bot second",
      ]);
      expect(await state.queueDepth(threadId)).toBe(0);
    });
  });

  describe("concurrency: concurrent", () => {
    it("should process messages without acquiring a lock", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const concurrentChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "concurrent",
      });

      await concurrentChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const handler = vi.fn().mockResolvedValue(undefined);
      concurrentChat.onNewMention(handler);

      // Pre-acquire lock — should NOT block concurrent strategy
      await state.acquireLock("slack:C123:1234.5678", 30000);

      const msg = createTestMessage("msg-c-1", "Hey @slack-bot concurrent");
      await concurrentChat.handleIncomingMessage(
        adapter,
        "slack:C123:1234.5678",
        msg
      );

      // Handler should be called even though lock was held
      expect(handler).toHaveBeenCalledTimes(1);
      // Lock methods should not have been called by concurrent strategy
      // (the pre-acquire above is manual)
    });

    it("should cap in-flight handlers at maxConcurrent per thread", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const chat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: { strategy: "concurrent", maxConcurrent: 2 },
      });

      await chat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      let inFlight = 0;
      let peakInFlight = 0;
      const releases: Array<() => void> = [];

      chat.onNewMention(async () => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        inFlight--;
      });

      const threadId = "slack:C123:1234.5678";
      const pending = Array.from({ length: 5 }, (_, i) =>
        chat.handleIncomingMessage(
          adapter,
          threadId,
          createTestMessage(`msg-mc-${i}`, "Hey @slack-bot")
        )
      );

      // Let the first wave of handlers start.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(inFlight).toBe(2);

      // Drain each slot one at a time and assert cap holds.
      while (releases.length > 0) {
        const release = releases.shift();
        release?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(inFlight).toBeLessThanOrEqual(2);
      }

      await Promise.all(pending);
      expect(peakInFlight).toBe(2);
    });

    it("should track slots per thread independently", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const chat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: { strategy: "concurrent", maxConcurrent: 1 },
      });

      await chat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      const releases: Array<() => void> = [];
      const handler = vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            releases.push(resolve);
          })
      );
      chat.onNewMention(handler);

      const pendingA = chat.handleIncomingMessage(
        adapter,
        "slack:C123:thread-A",
        createTestMessage("msg-a", "Hey @slack-bot")
      );
      const pendingB = chat.handleIncomingMessage(
        adapter,
        "slack:C123:thread-B",
        createTestMessage("msg-b", "Hey @slack-bot")
      );

      await new Promise((resolve) => setTimeout(resolve, 0));
      // Both threads dispatch immediately because they are independent.
      expect(handler).toHaveBeenCalledTimes(2);

      for (const release of releases) {
        release();
      }
      await Promise.all([pendingA, pendingB]);
    });

    it("should warn when maxConcurrent is set with a non-concurrent strategy", () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: { strategy: "queue", maxConcurrent: 2 },
      });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("maxConcurrent has no effect when strategy is")
      );
    });

    it("should throw when maxConcurrent is less than 1", () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      expect(
        () =>
          new Chat({
            userName: "testbot",
            adapters: { slack: adapter },
            state,
            logger: mockLogger,
            concurrency: { strategy: "concurrent", maxConcurrent: 0 },
          })
      ).toThrow("maxConcurrent must be >= 1");
    });
  });

  describe("concurrency scope", () => {
    const scopedThreadId = "slack:C123:1234.5678";

    function createScopedAdapter(scope = "T1") {
      const adapter = createMockAdapter("slack");
      const getConcurrencyScope = vi.fn(() => scope);
      adapter.getConcurrencyScope = getConcurrencyScope;
      return { adapter, getConcurrencyScope };
    }

    function createWarnLogger() {
      const warn = vi.fn();
      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn,
        error: vi.fn(),
        child: () => logger,
      };
      return { logger, warn };
    }

    it("resolves the scope once per incoming message under queue strategy", async () => {
      const state = createMockState();
      const { adapter, getConcurrencyScope } = createScopedAdapter();
      const scopedChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });
      await scopedChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      let releaseFirst: () => void = () => {
        throw new Error("releaseFirst not assigned");
      };
      let notifyStarted: () => void = () => {
        throw new Error("notifyStarted not assigned");
      };
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      const received: string[] = [];
      scopedChat.onNewMention(async (_thread, message) => {
        received.push(message.text);
        if (received.length === 1) {
          notifyStarted();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      });

      const first = scopedChat.handleIncomingMessage(
        adapter,
        scopedThreadId,
        createTestMessage("msg-scope-1", "Hey @slack-bot first")
      );
      await started;
      await scopedChat.handleIncomingMessage(
        adapter,
        scopedThreadId,
        createTestMessage("msg-scope-2", "Hey @slack-bot second")
      );
      releaseFirst();
      await first;

      expect(received).toEqual([
        "Hey @slack-bot first",
        "Hey @slack-bot second",
      ]);
      expect(getConcurrencyScope).toHaveBeenCalledTimes(2);
      expect(state.acquireLock).toHaveBeenCalledWith(
        `concurrency:${JSON.stringify(["slack", "T1", scopedThreadId])}`,
        expect.any(Number)
      );
    });

    it("resolves the scope once when deduplication is disabled", async () => {
      const state = createMockState();
      const { adapter, getConcurrencyScope } = createScopedAdapter();
      const scopedChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
      });
      await scopedChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );
      const handler = vi.fn().mockResolvedValue(undefined);
      scopedChat.onNewMention(handler);

      await scopedChat.processMessage(
        adapter,
        scopedThreadId,
        createTestMessage("msg-scope-nodedupe", "Hey @slack-bot"),
        { deduplicate: false }
      );

      expect(handler).toHaveBeenCalledTimes(1);
      expect(getConcurrencyScope).toHaveBeenCalledTimes(1);
    });

    it("logs the real thread ID when turn cancellation polling fails", async () => {
      const state = createMockState();
      const { adapter } = createScopedAdapter();
      adapter.supportsTurnCancellation = true;
      const { logger, warn } = createWarnLogger();
      const scopedChat = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger,
      });
      await scopedChat.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );
      scopedChat.onNewMention(vi.fn().mockResolvedValue(undefined));
      const pollError = new Error("state unavailable");
      state.get.mockImplementation(async (key: string) => {
        if (key.startsWith("abort-turn:")) {
          throw pollError;
        }
        return null;
      });

      await scopedChat.handleIncomingMessage(
        adapter,
        scopedThreadId,
        createTestMessage("msg-scope-log", "Hey @slack-bot")
      );

      expect(state.get).toHaveBeenCalledWith(
        `abort-turn:concurrency:${JSON.stringify(["slack", "T1", scopedThreadId])}`
      );
      expect(warn).toHaveBeenCalledWith(
        "Could not poll turn cancellation state",
        { error: pollError, threadId: scopedThreadId }
      );
      expect(warn).toHaveBeenCalledWith(
        "Could not clear turn cancellation state",
        { error: pollError, threadId: scopedThreadId }
      );
    });

    it("throws INVALID_THREAD_ID from abortTurn for an empty adapter prefix", async () => {
      await expect(chat.abortTurn(":C123:1234.5678")).rejects.toMatchObject({
        code: "INVALID_THREAD_ID",
      });
    });

    it("throws ADAPTER_NOT_FOUND from abortTurn for an unknown adapter", async () => {
      await expect(
        chat.abortTurn("unknown:C123:1234.5678")
      ).rejects.toMatchObject({ code: "ADAPTER_NOT_FOUND" });
    });
  });

  describe("lockScope", () => {
    it("should use threadId as lock key with default (thread) scope", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const chat2 = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
      });

      await chat2.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      chat2.onNewMention(vi.fn().mockResolvedValue(undefined));

      const msg = createTestMessage("msg-ls-1", "Hey @slack-bot");
      await chat2.handleIncomingMessage(adapter, "slack:C123:1234.5678", msg);

      // Lock should have been acquired on the full threadId
      expect(state.acquireLock).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Number)
      );
    });

    it("should use channelId as lock key with channel scope on adapter", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("telegram");
      (adapter as { lockScope: string }).lockScope = "channel";

      const chat2 = new Chat({
        userName: "testbot",
        adapters: { telegram: adapter },
        state,
        logger: mockLogger,
      });

      await chat2.webhooks.telegram(
        new Request("http://test.com", { method: "POST" })
      );

      chat2.onNewMention(vi.fn().mockResolvedValue(undefined));

      const msg = createTestMessage("msg-ls-2", "Hey @telegram-bot");
      await chat2.handleIncomingMessage(adapter, "telegram:C123:topic456", msg);

      // channelIdFromThreadId returns first two parts: "telegram:C123"
      expect(state.acquireLock).toHaveBeenCalledWith(
        "telegram:C123",
        expect.any(Number)
      );
    });

    it("should use channelId as lock key with channel scope on config", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("slack");

      const chat2 = new Chat({
        userName: "testbot",
        adapters: { slack: adapter },
        state,
        logger: mockLogger,
        lockScope: "channel",
      });

      await chat2.webhooks.slack(
        new Request("http://test.com", { method: "POST" })
      );

      chat2.onNewMention(vi.fn().mockResolvedValue(undefined));

      const msg = createTestMessage("msg-ls-3", "Hey @slack-bot");
      await chat2.handleIncomingMessage(adapter, "slack:C123:1234.5678", msg);

      // channelIdFromThreadId returns "slack:C123"
      expect(state.acquireLock).toHaveBeenCalledWith(
        "slack:C123",
        expect.any(Number)
      );
    });

    it("should support async lockScope resolver function", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("telegram");

      const chat2 = new Chat({
        userName: "testbot",
        adapters: { telegram: adapter },
        state,
        logger: mockLogger,
        lockScope: async ({ isDM }) => {
          // Simulate async lookup (e.g., checking channel config in DB)
          return isDM ? "thread" : "channel";
        },
      });

      await chat2.webhooks.telegram(
        new Request("http://test.com", { method: "POST" })
      );

      chat2.onNewMention(vi.fn().mockResolvedValue(undefined));

      // Non-DM: should use channel scope
      const msg = createTestMessage("msg-ls-4", "Hey @telegram-bot");
      await chat2.handleIncomingMessage(adapter, "telegram:C123:topic456", msg);

      expect(state.acquireLock).toHaveBeenCalledWith(
        "telegram:C123",
        expect.any(Number)
      );
    });

    it("should queue on channel-scoped lock key", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("telegram");
      (adapter as { lockScope: string }).lockScope = "channel";

      const chat2 = new Chat({
        userName: "testbot",
        adapters: { telegram: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await chat2.webhooks.telegram(
        new Request("http://test.com", { method: "POST" })
      );

      chat2.onNewMention(vi.fn().mockResolvedValue(undefined));

      // Pre-hold the channel lock to force the second message to enqueue
      await state.acquireLock("telegram:C123", 30000);

      // Both messages from different topics should use the channel lock key
      const msg1 = createTestMessage("msg-ls-5", "Hey @telegram-bot first");
      await chat2.handleIncomingMessage(adapter, "telegram:C123:topic1", msg1);

      const msg2 = createTestMessage("msg-ls-6", "Hey @telegram-bot second");
      await chat2.handleIncomingMessage(adapter, "telegram:C123:topic2", msg2);

      // Both should have been enqueued on the channel key (not topic keys)
      const enqueueCalls = state.enqueue.mock.calls;
      expect(enqueueCalls.length).toBe(2);
      for (const call of enqueueCalls) {
        expect(call[0]).toBe("telegram:C123");
      }
    });

    it("should isolate queued messages across channel-scoped threads", async () => {
      const state = createMockState();
      const adapter = createMockAdapter("telegram");
      (adapter as { lockScope: string }).lockScope = "channel";

      const queueChat = new Chat({
        userName: "testbot",
        adapters: { telegram: adapter },
        state,
        logger: mockLogger,
        concurrency: "queue",
      });

      await queueChat.webhooks.telegram(
        new Request("http://test.com", { method: "POST" })
      );

      const first = "telegram:C123:topic1";
      const second = "telegram:C123:topic2";
      const activeConversations: Array<string | undefined> = [];
      const mentions = vi.fn().mockResolvedValue(undefined);
      const subscribed = vi.fn().mockImplementation(async (thread, message) => {
        activeConversations.push(activeConversation());
        await thread.setState({ request: message.text });
      });
      queueChat.onNewMention(mentions);
      queueChat.onSubscribedMessage(subscribed);
      await state.subscribe(second);
      await state.acquireLock("telegram:C123", 30000);

      await queueChat.handleIncomingMessage(
        adapter,
        first,
        createTestMessage("msg-isolation-1", "Hey @telegram-bot", {
          threadId: first,
        })
      );
      await queueChat.handleIncomingMessage(
        adapter,
        second,
        createTestMessage("msg-isolation-2", "private request", {
          threadId: second,
        })
      );

      await state.forceReleaseLock("telegram:C123");
      await queueChat.handleIncomingMessage(
        adapter,
        first,
        createTestMessage("msg-isolation-3", "Hey @telegram-bot", {
          threadId: first,
        })
      );

      expect(mentions).toHaveBeenCalledTimes(1);
      expect(subscribed).toHaveBeenCalledTimes(1);
      expect(subscribed.mock.calls[0][0].id).toBe(second);
      expect(subscribed.mock.calls[0][1].threadId).toBe(second);
      expect(activeConversations).toEqual([second]);
      expect(subscribed.mock.calls[0][2]).toEqual({
        skipped: [],
        totalSinceLastHandler: 1,
      });
      expect(state.cache.get(`thread-state:${second}`)).toEqual({
        request: "private request",
      });
      expect(state.cache.has(`thread-state:${first}`)).toBe(false);
      expect(mockLogger.info).toHaveBeenCalledWith(
        "message-dequeued",
        expect.objectContaining({
          threadId: second,
          messageId: "msg-isolation-2",
        })
      );
    });

    it("should isolate debounced messages across channel-scoped threads", async () => {
      vi.useFakeTimers();
      try {
        const state = createMockState();
        const adapter = createMockAdapter("telegram");
        (adapter as { lockScope: string }).lockScope = "channel";

        const debounceChat = new Chat({
          userName: "testbot",
          adapters: { telegram: adapter },
          state,
          logger: mockLogger,
          concurrency: { strategy: "debounce", debounceMs: 100 },
        });

        await debounceChat.webhooks.telegram(
          new Request("http://test.com", { method: "POST" })
        );

        const first = "telegram:C123:topic1";
        const second = "telegram:C123:topic2";
        const activeConversations: Array<string | undefined> = [];
        const mentions = vi.fn().mockResolvedValue(undefined);
        const subscribed = vi.fn().mockImplementation(async () => {
          activeConversations.push(activeConversation());
        });
        debounceChat.onNewMention(mentions);
        debounceChat.onSubscribedMessage(subscribed);
        await state.subscribe(second);

        const pending = debounceChat.handleIncomingMessage(
          adapter,
          first,
          createTestMessage("msg-debounce-isolation-1", "Hey @telegram-bot", {
            threadId: first,
          })
        );
        await debounceChat.handleIncomingMessage(
          adapter,
          second,
          createTestMessage("msg-debounce-isolation-2", "private request", {
            threadId: second,
          })
        );

        // Advance past the debounce window, plus the empty-queue check that
        // follows the dispatch
        await vi.advanceTimersByTimeAsync(250);
        await pending;

        expect(mentions).not.toHaveBeenCalled();
        expect(subscribed).toHaveBeenCalledTimes(1);
        expect(subscribed.mock.calls[0][0].id).toBe(second);
        expect(subscribed.mock.calls[0][1].threadId).toBe(second);
        expect(activeConversations).toEqual([second]);
        expect(subscribed.mock.calls[0][2]).toEqual({
          skipped: [],
          totalSinceLastHandler: 1,
        });
        expect(mockLogger.info).toHaveBeenCalledWith(
          "message-dequeued",
          expect.objectContaining({
            threadId: second,
            messageId: "msg-debounce-isolation-2",
          })
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("persistThreadHistory", () => {
    it.each([
      "persistThreadHistory",
      "persistMessageHistory",
    ] as const)("shares channel history across handles when %s is enabled", async (flag) => {
      const adapter = { ...createMockAdapter("whatsapp"), [flag]: true };
      const bot = new Chat({
        userName: "testbot",
        adapters: { whatsapp: adapter },
        state: createMockState(),
        logger: mockLogger,
      });
      await bot.initialize();
      const channel = bot.thread("whatsapp:phone:user1").channel;
      const direct = bot.channel(channel.id);
      await channel.post("one");
      await direct.post("two");

      for (const handle of [channel, direct]) {
        const texts: string[] = [];
        for await (const message of handle.messages) {
          texts.push(message.text);
        }
        expect(texts).toEqual(["two", "one"]);
      }
    });

    it("does not cache direct channel posts without an opt-in", async () => {
      const sent = await chat.channel("slack:C123").post("hello");
      expect(sent.text).toBe("hello");
      expect(mockState.appendToList).not.toHaveBeenCalled();
    });

    it("caches incoming messages when adapter sets persistThreadHistory", async () => {
      const adapter = createMockAdapter("whatsapp");
      (adapter as { persistThreadHistory: boolean }).persistThreadHistory =
        true;
      const state = createMockState();

      const persistChat = new Chat({
        userName: "testbot",
        adapters: { whatsapp: adapter },
        state,
        logger: mockLogger,
      });

      await persistChat.webhooks.whatsapp(
        new Request("http://test.com", { method: "POST" })
      );

      const message = createTestMessage("msg-1", "Hello from WhatsApp");
      await persistChat.handleIncomingMessage(
        adapter,
        "whatsapp:phone:user1",
        message
      );

      const stored = state.cache.get("msg-history:whatsapp:phone:user1");
      expect(stored).toBeDefined();
      expect(Array.isArray(stored)).toBe(true);
      expect((stored as Array<{ id: string }>)[0].id).toBe("msg-1");
    });

    it("stores formatted trees without positions, or as plain text when history.thread.storeFormatted is false", async () => {
      const storedFormatted = async (
        history?: ConstructorParameters<typeof Chat>[0]["history"]
      ) => {
        const adapter = createMockAdapter("whatsapp");
        (adapter as { persistThreadHistory: boolean }).persistThreadHistory =
          true;
        const state = createMockState();
        const persistChat = new Chat({
          userName: "testbot",
          adapters: { whatsapp: adapter },
          state,
          logger: mockLogger,
          history,
        });
        await persistChat.webhooks.whatsapp(
          new Request("http://test.com", { method: "POST" })
        );
        const message = createTestMessage("msg-1", "**bold** text");
        await persistChat.handleIncomingMessage(
          adapter,
          "whatsapp:phone:user1",
          message
        );
        const stored = state.cache.get("msg-history:whatsapp:phone:user1") as
          | { formatted: unknown }[]
          | undefined;
        return { live: message.formatted, stored: stored?.[0]?.formatted };
      };

      const byDefault = await storedFormatted();
      expect(JSON.stringify(byDefault.live)).toContain('"position"');
      expect(JSON.stringify(byDefault.stored)).not.toContain('"position"');
      expect(byDefault.stored).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "strong", children: [{ type: "text", value: "bold" }] },
              { type: "text", value: " text" },
            ],
          },
        ],
      });

      const textOnly = await storedFormatted({
        thread: { storeFormatted: false },
      });
      expect(textOnly.stored).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [{ type: "text", value: "**bold** text" }],
          },
        ],
      });
    });

    it("caches incoming messages when adapter sets the deprecated persistMessageHistory flag", async () => {
      const adapter = createMockAdapter("whatsapp");
      (adapter as { persistMessageHistory: boolean }).persistMessageHistory =
        true;
      const state = createMockState();

      const persistChat = new Chat({
        userName: "testbot",
        adapters: { whatsapp: adapter },
        state,
        logger: mockLogger,
      });

      await persistChat.webhooks.whatsapp(
        new Request("http://test.com", { method: "POST" })
      );

      const message = createTestMessage("msg-1", "Hello from WhatsApp");
      await persistChat.handleIncomingMessage(
        adapter,
        "whatsapp:phone:user1",
        message
      );

      const stored = state.cache.get("msg-history:whatsapp:phone:user1");
      expect(stored).toBeDefined();
      expect(Array.isArray(stored)).toBe(true);
      expect((stored as Array<{ id: string }>)[0].id).toBe("msg-1");
    });

    it("does not cache when adapter sets neither flag", async () => {
      const message = createTestMessage("msg-2", "Hello from Slack");
      await chat.handleIncomingMessage(
        mockAdapter,
        "slack:C123:1234.5678",
        message
      );

      const stored = (mockState as unknown as { cache: Map<string, unknown> })
        .cache;
      const historyKeys = [...stored.keys()].filter((k) =>
        k.startsWith("msg-history:")
      );
      expect(historyKeys).toHaveLength(0);
    });

    it("honors top-level config.messageHistory (deprecated alias) when threadHistory is not set", async () => {
      const adapter = createMockAdapter("whatsapp");
      (adapter as { persistThreadHistory: boolean }).persistThreadHistory =
        true;
      const state = createMockState();

      const persistChat = new Chat({
        userName: "testbot",
        adapters: { whatsapp: adapter },
        state,
        logger: mockLogger,
        messageHistory: { maxMessages: 5, ttlMs: 12_345 },
      });

      await persistChat.webhooks.whatsapp(
        new Request("http://test.com", { method: "POST" })
      );

      const message = createTestMessage("msg-1", "Hello");
      await persistChat.handleIncomingMessage(
        adapter,
        "whatsapp:phone:user1",
        message
      );

      expect(state.appendToList).toHaveBeenCalledWith(
        "msg-history:whatsapp:phone:user1",
        expect.objectContaining({ id: "msg-1" }),
        { maxLength: 5, ttlMs: 12_345 }
      );
    });

    it("threadHistory takes precedence when both threadHistory and messageHistory are set", async () => {
      const adapter = createMockAdapter("whatsapp");
      (adapter as { persistThreadHistory: boolean }).persistThreadHistory =
        true;
      const state = createMockState();

      const persistChat = new Chat({
        userName: "testbot",
        adapters: { whatsapp: adapter },
        state,
        logger: mockLogger,
        threadHistory: { maxMessages: 5, ttlMs: 1_000 },
        messageHistory: { maxMessages: 999, ttlMs: 999_999 },
      });

      await persistChat.webhooks.whatsapp(
        new Request("http://test.com", { method: "POST" })
      );

      const message = createTestMessage("msg-1", "Hello");
      await persistChat.handleIncomingMessage(
        adapter,
        "whatsapp:phone:user1",
        message
      );

      expect(state.appendToList).toHaveBeenCalledWith(
        "msg-history:whatsapp:phone:user1",
        expect.objectContaining({ id: "msg-1" }),
        { maxLength: 5, ttlMs: 1_000 }
      );
    });

    it("persists when both persistThreadHistory and persistMessageHistory are set on the adapter", async () => {
      const adapter = createMockAdapter("whatsapp");
      (adapter as { persistThreadHistory: boolean }).persistThreadHistory =
        true;
      (adapter as { persistMessageHistory: boolean }).persistMessageHistory =
        true;
      const state = createMockState();

      const persistChat = new Chat({
        userName: "testbot",
        adapters: { whatsapp: adapter },
        state,
        logger: mockLogger,
      });

      await persistChat.webhooks.whatsapp(
        new Request("http://test.com", { method: "POST" })
      );

      const message = createTestMessage("msg-1", "Hello");
      await persistChat.handleIncomingMessage(
        adapter,
        "whatsapp:phone:user1",
        message
      );

      const stored = state.cache.get("msg-history:whatsapp:phone:user1");
      expect(stored).toBeDefined();
      expect((stored as Array<{ id: string }>)[0].id).toBe("msg-1");
    });
  });
});

describe("Chat initialization retry (#922, #1241)", () => {
  function pendingInitialization() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  it("does not restart an initialized adapter when another adapter fails", async () => {
    const ready = createMockAdapter("ready");
    const failing = createMockAdapter("failing");
    const state = createMockState();
    const failed = new Error("Adapter unavailable");
    let active = 0;
    ready.initialize = vi.fn(async () => {
      active++;
    });
    ready.disconnect = vi.fn(async () => {
      active--;
    });
    failing.initialize = vi
      .fn()
      .mockRejectedValueOnce(failed)
      .mockResolvedValue(undefined);
    const chat = new Chat({
      userName: "testbot",
      adapters: { ready, failing },
      state,
      logger: mockLogger,
    });

    try {
      await expect(chat.initialize()).rejects.toBe(failed);
      const request = new Request("https://example.com");
      const [response] = await Promise.all([
        chat.webhooks.ready(request),
        chat.initialize(),
      ]);

      expect(response.status).toBe(200);
      expect(ready.handleWebhook).toHaveBeenCalledWith(request, undefined);
      expect(ready.initialize).toHaveBeenCalledOnce();
      expect(failing.initialize).toHaveBeenCalledTimes(2);
      expect(state.connect).toHaveBeenCalledOnce();
    } finally {
      await chat.shutdown();
    }
    expect(active).toBe(0);
    await chat.initialize();
    expect(ready.initialize).toHaveBeenCalledTimes(2);
    await chat.shutdown();
    expect(active).toBe(0);
  });

  it("does not overlap adapter initialization after a sibling fails", async () => {
    const slow = createMockAdapter("slow");
    const failing = createMockAdapter("failing");
    const state = createMockState();
    const failed = new Error("Adapter unavailable");
    const pending = pendingInitialization();
    slow.initialize = vi.fn(() => pending.promise);
    failing.initialize = vi
      .fn()
      .mockRejectedValueOnce(failed)
      .mockResolvedValue(undefined);
    const chat = new Chat({
      userName: "testbot",
      adapters: { slow, failing },
      state,
      logger: mockLogger,
    });

    const settled = vi.fn();
    const first = chat.initialize().then(settled, settled);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(slow.initialize).toHaveBeenCalledOnce();
    expect(failing.initialize).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();

    const joined = chat.webhooks.slow(new Request("https://example.com"));
    pending.resolve();
    await expect(joined).rejects.toBe(failed);
    await first;
    expect(settled).toHaveBeenCalledWith(failed);
    expect(slow.handleWebhook).not.toHaveBeenCalled();

    const response = await chat.webhooks.slow(
      new Request("https://example.com")
    );
    expect(response.status).toBe(200);
    expect(slow.handleWebhook).toHaveBeenCalledOnce();
    expect(slow.initialize).toHaveBeenCalledOnce();
    expect(failing.initialize).toHaveBeenCalledTimes(2);
    await chat.shutdown();
  });

  it("shares the retry with a caller triggered by adapter startup", async () => {
    const adapter = createMockAdapter();
    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: adapter },
      state: createMockState(),
      logger: mockLogger,
    });
    const failed = new Error("Adapter unavailable");
    let joined: Promise<void> | undefined;
    vi.mocked(adapter.initialize)
      .mockRejectedValueOnce(failed)
      .mockImplementationOnce(() => {
        joined = chat.initialize();
        return Promise.resolve();
      });

    await expect(chat.initialize()).rejects.toBe(failed);
    await chat.initialize();
    await expect(joined).resolves.toBeUndefined();
    expect(adapter.initialize).toHaveBeenCalledTimes(2);
    await chat.shutdown();
  });

  it("reports the first rejection in time, not registration order", async () => {
    const slow = createMockAdapter("slow");
    const fast = createMockAdapter("fast");
    const pending = pendingInitialization();
    const firstError = new Error("Fast failure");
    vi.mocked(slow.initialize).mockReturnValueOnce(pending.promise);
    vi.mocked(fast.initialize).mockRejectedValueOnce(firstError);
    const chat = new Chat({
      userName: "testbot",
      adapters: { slow, fast },
      state: createMockState(),
      logger: mockLogger,
    });

    const first = expect(chat.initialize()).rejects.toBe(firstError);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending.reject(new Error("Late failure"));
    await first;
    await chat.initialize();
    expect(slow.initialize).toHaveBeenCalledTimes(2);
    expect(fast.initialize).toHaveBeenCalledTimes(2);
    await chat.shutdown();
  });

  it("retries after connect throws synchronously", async () => {
    const state = createMockState();
    const failure = new Error("Connection failed");
    vi.mocked(state.connect).mockImplementationOnce(() => {
      throw failure;
    });
    const adapter = createMockAdapter();
    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: adapter },
      state,
      logger: mockLogger,
    });

    await expect(chat.initialize()).rejects.toBe(failure);
    expect(adapter.initialize).not.toHaveBeenCalled();
    await chat.initialize();
    expect(state.connect).toHaveBeenCalledTimes(2);
    expect(adapter.initialize).toHaveBeenCalledOnce();
    await chat.shutdown();
  });

  it.each([
    "connect",
    "initialize",
  ] as const)("ignores a late %s success after shutdown", async (step) => {
    const state = createMockState();
    const adapter = createMockAdapter();
    const pending = pendingInitialization();
    if (step === "connect") {
      vi.mocked(state.connect).mockReturnValueOnce(pending.promise);
    } else {
      vi.mocked(adapter.initialize).mockReturnValueOnce(pending.promise);
    }
    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: adapter },
      state,
      logger: mockLogger,
    });

    const first = chat.initialize();
    const waiting = chat.webhooks.slack(new Request("https://example.com/old"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await chat.shutdown();
    pending.resolve();
    await expect(waiting).rejects.toMatchObject({
      name: "ChatError",
      code: "CHAT_SHUTDOWN",
    });
    await first;
    expect(adapter.handleWebhook).not.toHaveBeenCalled();
    expect(adapter.initialize).toHaveBeenCalledTimes(
      step === "connect" ? 0 : 1
    );

    const fresh = new Request("https://example.com/new");
    const response = await chat.webhooks.slack(fresh);
    expect(response.status).toBe(200);
    expect(adapter.handleWebhook).toHaveBeenCalledExactlyOnceWith(
      fresh,
      undefined
    );
    expect(state.connect).toHaveBeenCalledTimes(2);
    expect(adapter.initialize).toHaveBeenCalledTimes(
      step === "connect" ? 1 : 2
    );
    await chat.shutdown();
  });

  it("recovers through a webhook after repeated state connection failures", async () => {
    const adapter = createMockAdapter("slack");
    const state = createMockState();
    const failed = new Error("State unavailable");
    state.connect = vi
      .fn()
      .mockRejectedValueOnce(failed)
      .mockRejectedValueOnce(failed)
      .mockResolvedValue(undefined);
    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: adapter },
      state,
      logger: mockLogger,
    });

    await expect(chat.initialize()).rejects.toBe(failed);
    await expect(
      chat.webhooks.slack(new Request("https://example.com"))
    ).rejects.toBe(failed);
    expect(adapter.initialize).not.toHaveBeenCalled();
    expect(adapter.handleWebhook).not.toHaveBeenCalled();

    const response = await chat.webhooks.slack(
      new Request("https://example.com")
    );
    expect(response.status).toBe(200);
    await chat.initialize();
    expect(state.connect).toHaveBeenCalledTimes(3);
    expect(adapter.initialize).toHaveBeenCalledOnce();
    expect(adapter.handleWebhook).toHaveBeenCalledOnce();
    await chat.shutdown();
  });

  it("keeps a newer attempt when a pre-shutdown state connection rejects", async () => {
    const state = createMockState();
    const previous = pendingInitialization();
    const current = pendingInitialization();
    vi.mocked(state.connect)
      .mockReturnValueOnce(previous.promise)
      .mockReturnValue(current.promise);
    const chat = new Chat({
      userName: "testbot",
      adapters: {},
      state,
      logger: mockLogger,
    });
    const failed = new Error("Old connection failed");
    const first = expect(chat.initialize()).rejects.toBe(failed);
    await chat.shutdown();
    const second = chat.initialize();
    previous.reject(failed);
    await first;
    const third = chat.initialize();
    expect(state.connect).toHaveBeenCalledTimes(2);
    current.resolve();
    await Promise.all([second, third]);
    await chat.shutdown();
  });

  it("retries initialization after a failed attempt once the state recovers", async () => {
    const mockAdapter = createMockAdapter("slack");
    const mockState = createMockState();
    const refused = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    mockState.connect = vi
      .fn()
      .mockRejectedValueOnce(refused)
      .mockResolvedValue(undefined);

    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: mockAdapter },
      state: mockState,
      logger: mockLogger,
    });

    await expect(chat.initialize()).rejects.toBe(refused);
    // The adapters were never reached by the failed attempt.
    expect(mockAdapter.initialize).not.toHaveBeenCalled();

    // Redis is back: the next call must try again instead of replaying the
    // rejected promise.
    await expect(chat.initialize()).resolves.toBeUndefined();
    expect(mockState.connect).toHaveBeenCalledTimes(2);
    expect(mockAdapter.initialize).toHaveBeenCalledTimes(1);

    // Once initialized, further calls are no-ops.
    await chat.initialize();
    expect(mockState.connect).toHaveBeenCalledTimes(2);
  });

  it("still shares one attempt between concurrent callers, including a failing one", async () => {
    const mockAdapter = createMockAdapter("slack");
    const mockState = createMockState();
    let rejectConnect: (error: Error) => void = () => {};
    mockState.connect = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectConnect = reject;
          })
      )
      .mockResolvedValue(undefined);

    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: mockAdapter },
      state: mockState,
      logger: mockLogger,
    });

    const first = chat.initialize();
    const second = chat.initialize();
    expect(mockState.connect).toHaveBeenCalledTimes(1);

    const refused = new Error("connect ECONNREFUSED");
    rejectConnect(refused);
    await expect(first).rejects.toBe(refused);
    await expect(second).rejects.toBe(refused);

    await expect(chat.initialize()).resolves.toBeUndefined();
    expect(mockState.connect).toHaveBeenCalledTimes(2);
  });
});
