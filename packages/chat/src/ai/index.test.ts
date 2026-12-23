import type { Tool } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "../chat";
import { runInConversation } from "../context";
import {
  createMockAdapter,
  createMockState,
  mockLogger,
} from "../mock-adapter";
import type { Adapter, StateAdapter } from "../types";
import {
  createChatTools,
  getUser,
  listChatTools,
  type ToolOverrides,
} from "./index";

const REQUIRES_CHAT_INSTANCE_REGEX = /requires a `chat` instance/;
const NO_LIST_THREADS_REGEX = /does not implement listThreads/;
const NO_FETCH_CHANNEL_MESSAGES_REGEX =
  /does not support fetching channel messages/;
const OUT_OF_SCOPE_REGEX = /tools are scoped to/;
const MISSING_SCOPE_REGEX = /Tool call blocked: no conversation scope/;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Minimal tool execution options stub used by every test below. Derived from
// `Tool["execute"]` so the same code typechecks against both ai v6 and v7
// (v7 made the `ToolExecutionOptions` generic parameter required).
type ToolExecOptions = Parameters<NonNullable<Tool["execute"]>>[1];
const TOOL_OPTIONS = {
  toolCallId: "t1",
  messages: [],
} as unknown as ToolExecOptions;

describe("createChatTools", () => {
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
    await chat.initialize();
  });

  it("returns the full toolset when no preset is supplied", () => {
    const tools = createChatTools({ chat });
    const names = [
      "fetchMessages",
      "fetchChannelMessages",
      "fetchThread",
      "listThreads",
      "getThreadParticipants",
      "isThreadSubscribed",
      "getChannelInfo",
      "getUser",
      "startTyping",
      "postMessage",
      "postChannelMessage",
      "sendDirectMessage",
      "editMessage",
      "deleteMessage",
      "addReaction",
      "removeReaction",
      "subscribeThread",
      "unsubscribeThread",
    ];
    expect(Object.keys(tools)).toEqual(names);
    expect(listChatTools().map((tool) => tool.name)).toEqual(names);
  });

  it("requires a chat instance", () => {
    expect(() =>
      createChatTools({
        chat: undefined as unknown as Chat<{ slack: Adapter }>,
        scope: false,
      })
    ).toThrow(REQUIRES_CHAT_INSTANCE_REGEX);
  });

  it("scopes tools to a single preset", () => {
    const tools = createChatTools({ chat, preset: "reader" });
    const names = Object.keys(tools).sort();
    expect(names).toEqual(
      [
        "fetchChannelMessages",
        "fetchMessages",
        "fetchThread",
        "getChannelInfo",
        "getThreadParticipants",
        "getUser",
        "isThreadSubscribed",
        "listThreads",
      ].sort()
    );
    // No write tools at all
    expect(names).not.toContain("postMessage");
    expect(names).not.toContain("deleteMessage");
  });

  it("composes multiple presets", () => {
    const tools = createChatTools({
      chat,
      preset: ["reader", "messenger"],
    });
    const names = Object.keys(tools).sort();
    expect(names).toContain("postMessage");
    expect(names).toContain("fetchMessages");
    expect(names).toContain("listThreads");
    expect(names).not.toContain("deleteMessage");
  });

  it("selects tools by name without changing approval or scope", async () => {
    const threadId = "slack:C123:1234.5678";
    const tools = createChatTools({
      chat,
      include: ["postMessage", "fetchMessages", "postMessage"],
      overrides: { postMessage: { description: "Reply here" } },
      scope: threadId,
      strictScope: true,
    });
    expect(Object.keys(tools)).toEqual(["fetchMessages", "postMessage"]);
    expect(tools.postMessage?.description).toBe("Reply here");
    expect(tools.postMessage?.needsApproval).toBe(true);
    await expect(
      tools.postMessage?.execute?.(
        { threadId: "slack:C123:999", message: "wrong thread" },
        TOOL_OPTIONS
      )
    ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
    await tools.postMessage?.execute?.(
      { threadId, message: "hello" },
      TOOL_OPTIONS
    );
    expect(mockAdapter.postMessage).toHaveBeenCalledExactlyOnceWith(
      threadId,
      "hello"
    );
  });

  it("never expands a preset with include and respects empty selections", () => {
    const tools = createChatTools({
      chat,
      preset: "reader",
      include: ["getUser", "deleteMessage"],
      overrides: { deleteMessage: { needsApproval: false } },
    });
    expect(Object.keys(tools)).toEqual(["getUser"]);
    expect(tools.getUser?.needsApproval).toBe(true);
    expect(createChatTools({ chat, include: [] })).toEqual({});
    expect(
      createChatTools({ chat, preset: "reader", include: ["postMessage"] })
    ).toEqual({});
  });

  it("excludes tools without requiring an include list", () => {
    const tools = createChatTools({
      chat,
      preset: "messenger",
      exclude: ["sendDirectMessage", "sendDirectMessage"],
    });
    expect(Object.keys(tools)).toEqual([
      "fetchMessages",
      "fetchThread",
      "getChannelInfo",
      "getUser",
      "startTyping",
      "postMessage",
      "postChannelMessage",
      "addReaction",
      "removeReaction",
    ]);
    expect(Object.keys(createChatTools({ chat, exclude: [] }))).toEqual(
      Object.keys(createChatTools({ chat }))
    );
  });

  it("applies exclusions before reading approval settings or overrides", () => {
    const tools = createChatTools({
      chat,
      include: ["fetchMessages", "postMessage"],
      exclude: ["postMessage"],
      requireApproval: {
        get postMessage(): boolean {
          throw new Error("Excluded tool was built");
        },
      },
      overrides: {
        get postMessage(): never {
          throw new Error("Excluded override was read");
        },
      },
    });
    expect(Object.keys(tools)).toEqual(["fetchMessages"]);
  });

  it("requires approval on every write tool and getUser by default", () => {
    const tools = createChatTools({ chat });
    // Every mutating tool must default to needsApproval: true so a misnamed
    // write tool (or one that silently drops `needsApproval`) is caught.
    expect(tools.postMessage?.needsApproval).toBe(true);
    expect(tools.postChannelMessage?.needsApproval).toBe(true);
    expect(tools.sendDirectMessage?.needsApproval).toBe(true);
    expect(tools.editMessage?.needsApproval).toBe(true);
    expect(tools.deleteMessage?.needsApproval).toBe(true);
    expect(tools.addReaction?.needsApproval).toBe(true);
    expect(tools.removeReaction?.needsApproval).toBe(true);
    expect(tools.subscribeThread?.needsApproval).toBe(true);
    expect(tools.unsubscribeThread?.needsApproval).toBe(true);
    expect(tools.getUser?.needsApproval).toBe(true);
    // Conversation-scoped read tools do not gate on approval.
    expect(tools.fetchMessages?.needsApproval).toBeUndefined();
    expect(tools.fetchChannelMessages?.needsApproval).toBeUndefined();
    expect(tools.fetchThread?.needsApproval).toBeUndefined();
    expect(tools.listThreads?.needsApproval).toBeUndefined();
    expect(tools.getThreadParticipants?.needsApproval).toBeUndefined();
    expect(tools.isThreadSubscribed?.needsApproval).toBeUndefined();
    expect(tools.getChannelInfo?.needsApproval).toBeUndefined();
    // Typing indicator is harmless and never gated
    expect(tools.startTyping?.needsApproval).toBeUndefined();
  });

  it("requires approval for standalone getUser by default", () => {
    expect(getUser(chat).needsApproval).toBe(true);
  });

  it("disables approval on every gated tool when requireApproval is false", () => {
    const tools = createChatTools({
      chat,
      requireApproval: false,
    });
    expect(tools.postMessage?.needsApproval).toBe(false);
    expect(tools.postChannelMessage?.needsApproval).toBe(false);
    expect(tools.sendDirectMessage?.needsApproval).toBe(false);
    expect(tools.editMessage?.needsApproval).toBe(false);
    expect(tools.deleteMessage?.needsApproval).toBe(false);
    expect(tools.addReaction?.needsApproval).toBe(false);
    expect(tools.removeReaction?.needsApproval).toBe(false);
    expect(tools.subscribeThread?.needsApproval).toBe(false);
    expect(tools.unsubscribeThread?.needsApproval).toBe(false);
    expect(tools.getUser?.needsApproval).toBe(false);
  });

  it("supports per-tool approval overrides", () => {
    const tools = createChatTools({
      chat,
      requireApproval: {
        postMessage: false,
        deleteMessage: true,
        getUser: false,
        subscribeThread: false,
      },
    });
    expect(tools.postMessage?.needsApproval).toBe(false);
    expect(tools.deleteMessage?.needsApproval).toBe(true);
    expect(tools.subscribeThread?.needsApproval).toBe(false);
    expect(tools.getUser?.needsApproval).toBe(false);
    // Unspecified write tools fall back to true
    expect(tools.editMessage?.needsApproval).toBe(true);
    expect(tools.unsubscribeThread?.needsApproval).toBe(true);
  });

  it("applies tool overrides without breaking execution", () => {
    const tools = createChatTools({
      chat,
      overrides: {
        postMessage: {
          description: "Reply in the active support thread",
          needsApproval: false,
        },
      },
    });
    expect(tools.postMessage?.description).toBe(
      "Reply in the active support thread"
    );
    expect(tools.postMessage?.needsApproval).toBe(false);
  });

  it("does not allow overrides to replace core tool fields", async () => {
    const execute = vi.fn().mockResolvedValue({ hijacked: true });
    const inputSchema = { sentinel: "input" };
    const outputSchema = { sentinel: "output" };
    const inputExamples = [
      { input: { threadId: "slack:C123:1234.5678", message: "hello" } },
    ];
    const metadata = { source: "chat-sdk" };
    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
      overrides: {
        postMessage: {
          args: { name: "custom" },
          description: "Reply in the active support thread",
          execute,
          id: "openai.custom",
          inputExamples,
          inputSchema,
          metadata,
          outputSchema,
          supportsDeferredResults: true,
          type: "provider",
        } as unknown as ToolOverrides,
      },
    });
    const postMessage = tools.postMessage as unknown as Record<string, unknown>;

    expect(tools.postMessage?.description).toBe(
      "Reply in the active support thread"
    );
    expect(tools.postMessage?.execute).not.toBe(execute);
    expect(postMessage.args).toBeUndefined();
    expect(postMessage.id).toBeUndefined();
    expect(postMessage.inputExamples).toEqual(inputExamples);
    expect(postMessage.inputSchema).not.toBe(inputSchema);
    expect(postMessage.metadata).toEqual(metadata);
    expect(postMessage.outputSchema).not.toBe(outputSchema);
    expect(postMessage.supportsDeferredResults).toBeUndefined();
    expect(postMessage.type).not.toBe("provider");

    const result = await tools.postMessage?.execute?.(
      { threadId: "slack:C123:1234.5678", message: "hello" },
      TOOL_OPTIONS
    );

    expect(execute).not.toHaveBeenCalled();
    expect(mockAdapter.postMessage).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      "hello"
    );
    expect(result).toMatchObject({ messageId: "msg-1" });
  });

  it("postMessage dispatches via the adapter's postMessage", async () => {
    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
    });
    const result = await tools.postMessage?.execute?.(
      { threadId: "slack:C123:1234.5678", message: "hello" },
      TOOL_OPTIONS
    );
    expect(mockAdapter.postMessage).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      "hello"
    );
    expect(result).toMatchObject({ messageId: "msg-1" });
  });

  it("postChannelMessage dispatches via the adapter's postChannelMessage", async () => {
    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
    });
    await tools.postChannelMessage?.execute?.(
      {
        channelId: "slack:C123",
        message: { markdown: "**hi**" },
      },
      TOOL_OPTIONS
    );
    expect(mockAdapter.postChannelMessage).toHaveBeenCalledWith("slack:C123", {
      markdown: "**hi**",
      aiGenerated: true,
    });
  });

  it("sendDirectMessage opens a DM and posts in it", async () => {
    const tools = createChatTools({
      chat,
      requireApproval: false,
    });
    await tools.sendDirectMessage?.execute?.(
      { userId: "U123456", message: "ping" },
      TOOL_OPTIONS
    );
    expect(mockAdapter.openDM).toHaveBeenCalledWith("U123456");
    expect(mockAdapter.postMessage).toHaveBeenCalled();
  });

  it("addReaction dispatches via the adapter's addReaction", async () => {
    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
    });
    await tools.addReaction?.execute?.(
      {
        threadId: "slack:C123:1234.5678",
        messageId: "msg-1",
        emoji: "thumbs_up",
      },
      TOOL_OPTIONS
    );
    expect(mockAdapter.addReaction).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      "msg-1",
      "thumbs_up"
    );
  });

  it("deleteMessage dispatches via the adapter's deleteMessage", async () => {
    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
    });
    const result = await tools.deleteMessage?.execute?.(
      { threadId: "slack:C123:1234.5678", messageId: "msg-1" },
      TOOL_OPTIONS
    );
    expect(mockAdapter.deleteMessage).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      "msg-1"
    );
    expect(result).toMatchObject({ deleted: true });
  });

  it("isThreadSubscribed reports changes without writing state", async () => {
    const threadId = "slack:C123:1234.5678";
    const tools = createChatTools({
      chat,
      preset: "moderator",
      scope: threadId,
      requireApproval: false,
    });
    const read = () =>
      tools.isThreadSubscribed?.execute?.({ threadId }, TOOL_OPTIONS);

    await expect(read()).resolves.toEqual({ threadId, subscribed: false });
    await tools.subscribeThread?.execute?.({ threadId }, TOOL_OPTIONS);
    expect(await mockState.isSubscribed(threadId)).toBe(true);
    await expect(read()).resolves.toEqual({ threadId, subscribed: true });
    await tools.unsubscribeThread?.execute?.({ threadId }, TOOL_OPTIONS);
    await expect(read()).resolves.toEqual({ threadId, subscribed: false });

    expect(mockState.subscribe).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(mockState.unsubscribe).toHaveBeenCalledExactlyOnceWith(threadId);
  });

  it("startTyping dispatches via the adapter's startTyping", async () => {
    const tools = createChatTools({ chat, scope: "slack:C123" });
    await tools.startTyping?.execute?.(
      { threadId: "slack:C123:1234.5678", status: "Searching..." },
      TOOL_OPTIONS
    );
    expect(mockAdapter.startTyping).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      "Searching..."
    );
  });

  it("fetchMessages projects a model-friendly shape", async () => {
    const stubMessage = {
      id: "m1",
      threadId: "slack:C123:1234.5678",
      text: "hello",
      author: {
        userId: "U1",
        userName: "alice",
        fullName: "Alice",
        isBot: false,
        isMe: false,
      },
      metadata: {
        dateSent: new Date("2026-01-01T00:00:00Z"),
        edited: false,
      },
      attachments: [],
    } as unknown as Awaited<
      ReturnType<typeof mockAdapter.fetchMessages>
    >["messages"][number];
    vi.mocked(mockAdapter.fetchMessages).mockResolvedValueOnce({
      messages: [stubMessage],
      nextCursor: undefined,
    });
    const tools = createChatTools({ chat, scope: "slack:C123" });
    const result = (await tools.fetchMessages?.execute?.(
      { threadId: "slack:C123:1234.5678", limit: 5, direction: "backward" },
      TOOL_OPTIONS
    )) as { messages: Array<{ id: string; text: string }> };
    expect(result.messages).toEqual([
      expect.objectContaining({ id: "m1", text: "hello" }),
    ]);
  });

  describe("read scope", () => {
    const CALLER_THREAD = "slack:C123:1234.5678";
    const OTHER_THREAD = "slack:C999:1111.2222";

    it("blocks reading a thread outside the scoped channel", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await expect(
        tools.fetchMessages?.execute?.(
          { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(mockAdapter.fetchMessages).not.toHaveBeenCalled();
    });

    it("checks scope before reading a thread subscription", async () => {
      const tools = createChatTools({
        chat,
        preset: "reader",
        scope: CALLER_THREAD,
      });
      const read = (threadId: string) =>
        tools.isThreadSubscribed?.execute?.({ threadId }, TOOL_OPTIONS);
      const sibling = "slack:C123:9999.0000";
      await mockState.subscribe(sibling);

      await expect(read(OTHER_THREAD)).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(mockState.isSubscribed).not.toHaveBeenCalled();
      await expect(read(sibling)).resolves.toEqual({
        threadId: sibling,
        subscribed: true,
      });
      expect(mockState.isSubscribed).toHaveBeenCalledExactlyOnceWith(sibling);
    });

    it("allows a sibling thread in the scoped channel by default", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await tools.fetchMessages?.execute?.(
        { threadId: "slack:C123:9999.0000", limit: 5, direction: "backward" },
        TOOL_OPTIONS
      );
      expect(mockAdapter.fetchMessages).toHaveBeenCalled();
    });

    it("blocks a sibling thread when scoped to a single thread with strictScope", async () => {
      const tools = createChatTools({
        chat,
        scope: CALLER_THREAD,
        strictScope: true,
      });
      await expect(
        tools.fetchMessages?.execute?.(
          { threadId: "slack:C123:9999.0000", limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(mockAdapter.fetchMessages).not.toHaveBeenCalled();
    });

    it("allows a sibling thread under strictScope when a channel is scoped", async () => {
      const tools = createChatTools({
        chat,
        scope: "slack:C123",
        strictScope: true,
      });
      await tools.fetchMessages?.execute?.(
        { threadId: "slack:C123:9999.0000", limit: 5, direction: "backward" },
        TOOL_OPTIONS
      );
      expect(mockAdapter.fetchMessages).toHaveBeenCalled();
    });

    it("allows channel-level reads when scoped to a thread", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await tools.fetchChannelMessages?.execute?.(
        { channelId: "slack:C123", limit: 5, direction: "backward" },
        TOOL_OPTIONS
      );
      expect(mockAdapter.fetchChannelMessages).toHaveBeenCalled();
    });

    it("allows sibling threads when scoped to the whole channel", async () => {
      const tools = createChatTools({ chat, scope: "slack:C123" });
      await tools.fetchMessages?.execute?.(
        { threadId: "slack:C123:9999.0000", limit: 5, direction: "backward" },
        TOOL_OPTIONS
      );
      expect(mockAdapter.fetchMessages).toHaveBeenCalled();
    });

    it("blocks channel-addressed reads outside the scoped channel", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await expect(
        tools.fetchChannelMessages?.execute?.(
          { channelId: "slack:C999", limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(mockAdapter.fetchChannelMessages).not.toHaveBeenCalled();
    });

    it("scopes every read tool", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await expect(
        tools.fetchThread?.execute?.({ threadId: OTHER_THREAD }, TOOL_OPTIONS)
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.listThreads?.execute?.(
          { channelId: "slack:C999", limit: 5 },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.getThreadParticipants?.execute?.(
          { threadId: OTHER_THREAD },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.getChannelInfo?.execute?.(
          { channelId: "slack:C999" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
    });

    it("accepts a Thread as the scope", async () => {
      const tools = createChatTools({
        chat,
        scope: chat.thread(CALLER_THREAD),
      });
      await expect(
        tools.fetchMessages?.execute?.(
          { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
    });

    it("blocks reads across adapters", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await expect(
        tools.fetchMessages?.execute?.(
          { threadId: "discord:C123:1.2", limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
    });

    it("inherits the conversation being handled when no scope is passed", async () => {
      const tools = createChatTools({ chat });
      await expect(
        runInConversation(CALLER_THREAD, () =>
          tools.fetchMessages?.execute?.(
            { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
            TOOL_OPTIONS
          )
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(mockAdapter.fetchMessages).not.toHaveBeenCalled();
    });

    it("still reads its own conversation when inheriting", async () => {
      const tools = createChatTools({ chat });
      await runInConversation(CALLER_THREAD, () =>
        tools.fetchMessages?.execute?.(
          { threadId: CALLER_THREAD, limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      );
      expect(mockAdapter.fetchMessages).toHaveBeenCalled();
    });

    it("lets an explicit scope override the handled conversation", async () => {
      const tools = createChatTools({ chat, scope: OTHER_THREAD });
      await runInConversation(CALLER_THREAD, () =>
        tools.fetchMessages?.execute?.(
          { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      );
      expect(mockAdapter.fetchMessages).toHaveBeenCalled();
    });

    it("keeps each concurrent conversation's scope separate", async () => {
      const tools = createChatTools({ chat });
      const read = (from: string, target: string) =>
        runInConversation(from, async () => {
          await sleep(0);
          try {
            await tools.fetchMessages?.execute?.(
              { threadId: target, limit: 5, direction: "backward" },
              TOOL_OPTIONS
            );
            return "allowed";
          } catch {
            return "blocked";
          }
        });

      const results = await Promise.all([
        read(CALLER_THREAD, CALLER_THREAD),
        read(OTHER_THREAD, CALLER_THREAD),
        read(CALLER_THREAD, OTHER_THREAD),
        read(OTHER_THREAD, OTHER_THREAD),
      ]);

      expect(results).toEqual(["allowed", "blocked", "blocked", "allowed"]);
    });

    it("scopes reads during action dispatch", async () => {
      let outcome = "not-run";
      chat.onAction("do-thing", async () => {
        const tools = createChatTools({ chat });
        try {
          await tools.fetchMessages?.execute?.(
            { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
            TOOL_OPTIONS
          );
          outcome = "allowed";
        } catch (error) {
          outcome = (error as Error).message;
        }
      });

      await chat.processAction(
        {
          actionId: "do-thing",
          adapter: mockAdapter,
          messageId: "m1",
          threadId: CALLER_THREAD,
          user: {
            userId: "U1",
            userName: "alice",
            fullName: "Alice",
            isBot: false,
            isMe: false,
          },
          value: undefined,
        } as unknown as Parameters<typeof chat.processAction>[0],
        undefined
      );

      expect(outcome).toMatch(OUT_OF_SCOPE_REGEX);
    });

    it("scopes reads during slash command dispatch", async () => {
      let outcome = "not-run";
      chat.onSlashCommand("/go", async () => {
        const tools = createChatTools({ chat });
        try {
          await tools.fetchMessages?.execute?.(
            { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
            TOOL_OPTIONS
          );
          outcome = "allowed";
        } catch (error) {
          outcome = (error as Error).message;
        }
      });

      await chat.processSlashCommand(
        {
          adapter: mockAdapter,
          channelId: "slack:C123",
          command: "/go",
          text: "",
          user: {
            userId: "U1",
            userName: "alice",
            fullName: "Alice",
            isBot: false,
            isMe: false,
          },
        } as unknown as Parameters<typeof chat.processSlashCommand>[0],
        undefined
      );

      expect(outcome).toMatch(OUT_OF_SCOPE_REGEX);
    });

    it("rejects calls in a handler with no conversation when scope is omitted", async () => {
      const tools = createChatTools({ chat });
      await expect(
        runInConversation(undefined, () =>
          tools.fetchMessages?.execute?.(
            { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
            TOOL_OPTIONS
          )
        )
      ).rejects.toThrow(MISSING_SCOPE_REGEX);
      expect(mockAdapter.fetchMessages).not.toHaveBeenCalled();
    });

    it("runs calls outside a handler workspace-wide and warns once", async () => {
      const warn = vi.spyOn(mockLogger, "warn");
      const tools = createChatTools({ chat });
      for (const _ of [1, 2]) {
        await tools.fetchMessages?.execute?.(
          { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
          TOOL_OPTIONS
        );
      }
      expect(mockAdapter.fetchMessages).toHaveBeenCalledTimes(2);
      expect(
        warn.mock.calls.filter(([msg]) =>
          String(msg).startsWith("Agent tool ran unscoped")
        )
      ).toHaveLength(1);
      warn.mockRestore();
    });

    it("rejects calls in an action with no thread when scope is omitted", async () => {
      let outcome = "not-run";
      chat.onAction("home-button", async () => {
        const tools = createChatTools({ chat });
        try {
          await tools.fetchMessages?.execute?.(
            { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
            TOOL_OPTIONS
          );
          outcome = "allowed";
        } catch (error) {
          outcome = (error as Error).message;
        }
      });

      await chat.processAction(
        {
          actionId: "home-button",
          adapter: mockAdapter,
          messageId: "",
          threadId: "",
          user: {
            userId: "U1",
            userName: "alice",
            fullName: "Alice",
            isBot: false,
            isMe: false,
          },
          value: undefined,
        } as unknown as Parameters<typeof chat.processAction>[0],
        undefined
      );

      expect(outcome).toMatch(MISSING_SCOPE_REGEX);
      expect(mockAdapter.fetchMessages).not.toHaveBeenCalled();
    });

    it("rejects calls in a modal submit with no stored context when scope is omitted", async () => {
      let outcome = "not-run";
      chat.onModalSubmit("orphan", async () => {
        const tools = createChatTools({ chat });
        try {
          await tools.fetchMessages?.execute?.(
            { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
            TOOL_OPTIONS
          );
          outcome = "allowed";
        } catch (error) {
          outcome = (error as Error).message;
        }
      });

      await chat.processModalSubmit(
        {
          callbackId: "orphan",
          viewId: "V1",
          values: {},
          adapter: mockAdapter,
          raw: {},
          user: {
            userId: "U1",
            userName: "alice",
            fullName: "Alice",
            isBot: false,
            isMe: false,
          },
        },
        "missing-context"
      );

      expect(outcome).toMatch(MISSING_SCOPE_REGEX);
      expect(mockAdapter.fetchMessages).not.toHaveBeenCalled();
    });

    it("rejects calls in an options-load handler when scope is omitted", async () => {
      let outcome = "not-run";
      chat.onOptionsLoad(async () => {
        const tools = createChatTools({ chat });
        try {
          await tools.fetchMessages?.execute?.(
            { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
            TOOL_OPTIONS
          );
          outcome = "allowed";
        } catch (error) {
          outcome = (error as Error).message;
        }
        return [];
      });

      await chat.processOptionsLoad({
        actionId: "pick",
        adapter: mockAdapter,
        query: "",
        raw: {},
        user: {
          userId: "U1",
          userName: "alice",
          fullName: "Alice",
          isBot: false,
          isMe: false,
        },
      });

      expect(outcome).toMatch(MISSING_SCOPE_REGEX);
      expect(mockAdapter.fetchMessages).not.toHaveBeenCalled();
    });

    it("scopes to the conversation, not the channel, across adapters", async () => {
      // Discord collapses a thread id to `discord:guild:channel`, so sibling
      // threads share a channel that the coarse gate alone would allow.
      const discord = createMockAdapter("discord");
      (
        discord.channelIdFromThreadId as ReturnType<typeof vi.fn>
      ).mockImplementation((id: string) => id.split(":").slice(0, 3).join(":"));
      const discordChat = new Chat({
        userName: "testbot",
        adapters: { discord },
        state: createMockState(),
        logger: mockLogger,
      });
      await discordChat.initialize();

      const tools = createChatTools({
        chat: discordChat,
        scope: "discord:g:c:t1",
        strictScope: true,
      });
      // Sibling thread under the same parent channel is blocked.
      await expect(
        tools.fetchMessages?.execute?.(
          { threadId: "discord:g:c:t2", limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      // The parent channel is rejected too: on a per-thread-ACL platform it is
      // the widest read available, so allowing it would defeat the point.
      await expect(
        tools.fetchChannelMessages?.execute?.(
          { channelId: "discord:g:c", limit: 5, direction: "backward" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(discord.fetchChannelMessages).not.toHaveBeenCalled();
    });

    it("keeps DM-only adapter conversations out of each other's scope", async () => {
      const twilio = createMockAdapter("twilio");
      (
        twilio.channelIdFromThreadId as ReturnType<typeof vi.fn>
      ).mockImplementation((id: string) => id);
      const twilioChat = new Chat({
        userName: "testbot",
        adapters: { twilio },
        state: createMockState(),
        logger: mockLogger,
      });
      await twilioChat.initialize();

      const tools = createChatTools({
        chat: twilioChat,
        scope: "twilio:bot:user1",
      });
      await expect(
        tools.fetchMessages?.execute?.(
          {
            threadId: "twilio:bot:user2",
            limit: 5,
            direction: "backward",
          },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(twilio.fetchMessages).not.toHaveBeenCalled();
    });

    it("allows a channel-level read under strictScope when a channel is scoped", async () => {
      const tools = createChatTools({
        chat,
        scope: "slack:C123",
        strictScope: true,
      });
      await tools.fetchChannelMessages?.execute?.(
        { channelId: "slack:C123", limit: 5, direction: "backward" },
        TOOL_OPTIONS
      );
      expect(mockAdapter.fetchChannelMessages).toHaveBeenCalled();
    });

    it("scopes reads during member-joined dispatch", async () => {
      let outcome = "not-run";
      chat.onMemberJoinedChannel(async () => {
        const tools = createChatTools({ chat });
        try {
          await tools.fetchMessages?.execute?.(
            { threadId: OTHER_THREAD, limit: 5, direction: "backward" },
            TOOL_OPTIONS
          );
          outcome = "allowed";
        } catch (error) {
          outcome = (error as Error).message;
        }
      });

      chat.processMemberJoinedChannel(
        {
          adapter: mockAdapter,
          channelId: "slack:C123",
          userId: "U1",
        },
        undefined
      );
      await sleep(0);

      expect(outcome).toMatch(OUT_OF_SCOPE_REGEX);
    });
  });

  describe("write scope", () => {
    const CALLER_THREAD = "slack:C123:1234.5678";
    const OTHER_THREAD = "slack:C999:1111.2222";

    it("blocks posting to a thread outside the scoped channel", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await expect(
        tools.postMessage?.execute?.(
          { threadId: OTHER_THREAD, message: "hi" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(mockAdapter.postMessage).not.toHaveBeenCalled();
    });

    it("allows posting inside the scoped conversation", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await tools.postMessage?.execute?.(
        { threadId: CALLER_THREAD, message: "hi" },
        TOOL_OPTIONS
      );
      expect(mockAdapter.postMessage).toHaveBeenCalled();
    });

    it("scopes every thread- or channel-targeting write tool", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await expect(
        tools.postChannelMessage?.execute?.(
          { channelId: "slack:C999", message: "hi" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.editMessage?.execute?.(
          { threadId: OTHER_THREAD, messageId: "m1", message: "hi" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.deleteMessage?.execute?.(
          { threadId: OTHER_THREAD, messageId: "m1" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.addReaction?.execute?.(
          { threadId: OTHER_THREAD, messageId: "m1", emoji: "thumbs_up" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.removeReaction?.execute?.(
          { threadId: OTHER_THREAD, messageId: "m1", emoji: "thumbs_up" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.subscribeThread?.execute?.(
          { threadId: OTHER_THREAD },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.unsubscribeThread?.execute?.(
          { threadId: OTHER_THREAD },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      await expect(
        tools.startTyping?.execute?.(
          { threadId: OTHER_THREAD, status: "Injected status" },
          TOOL_OPTIONS
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(mockAdapter.postMessage).not.toHaveBeenCalled();
      expect(mockAdapter.editMessage).not.toHaveBeenCalled();
      expect(mockAdapter.deleteMessage).not.toHaveBeenCalled();
      expect(mockAdapter.addReaction).not.toHaveBeenCalled();
      expect(mockAdapter.removeReaction).not.toHaveBeenCalled();
      expect(mockAdapter.startTyping).not.toHaveBeenCalled();
    });

    it("inherits the handled conversation for writes when no scope is passed", async () => {
      const tools = createChatTools({ chat });
      await expect(
        runInConversation(CALLER_THREAD, () =>
          tools.postMessage?.execute?.(
            { threadId: OTHER_THREAD, message: "hi" },
            TOOL_OPTIONS
          )
        )
      ).rejects.toThrow(OUT_OF_SCOPE_REGEX);
      expect(mockAdapter.postMessage).not.toHaveBeenCalled();
    });

    // sendDirectMessage targets a user id, not a thread or channel, so the
    // conversation scope guard has nothing to check it against. Approval is
    // its only gate.
    it("does not scope sendDirectMessage", async () => {
      const tools = createChatTools({ chat, scope: CALLER_THREAD });
      await tools.sendDirectMessage?.execute?.(
        { userId: "U42", message: "hi" },
        TOOL_OPTIONS
      );
      expect(mockAdapter.openDM).toHaveBeenCalledWith("U42");
      expect(mockAdapter.postMessage).toHaveBeenCalled();
    });
  });

  it("getChannelInfo returns flattened metadata", async () => {
    const tools = createChatTools({ chat, scope: "slack:C123" });
    const result = await tools.getChannelInfo?.execute?.(
      { channelId: "slack:C123" },
      TOOL_OPTIONS
    );
    expect(result).toMatchObject({
      id: "slack:C123",
      name: "#slack:C123",
      isDM: false,
    });
  });

  it("editMessage dispatches via the adapter's editMessage", async () => {
    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
    });
    const result = await tools.editMessage?.execute?.(
      {
        threadId: "slack:C123:1234.5678",
        messageId: "msg-1",
        message: { markdown: "**updated**" },
      },
      TOOL_OPTIONS
    );
    expect(mockAdapter.editMessage).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      "msg-1",
      { markdown: "**updated**", aiGenerated: true }
    );
    expect(result).toMatchObject({ messageId: "msg-1" });
  });

  it("postMessage forwards a `raw` PostableInput marked as AI-generated", async () => {
    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
    });
    await tools.postMessage?.execute?.(
      {
        threadId: "slack:C123:1234.5678",
        message: { raw: "<blocks>...</blocks>" },
      },
      TOOL_OPTIONS
    );
    expect(mockAdapter.postMessage).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      { raw: "<blocks>...</blocks>", aiGenerated: true }
    );
  });

  it("removeReaction dispatches via the adapter's removeReaction", async () => {
    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
    });
    const result = await tools.removeReaction?.execute?.(
      {
        threadId: "slack:C123:1234.5678",
        messageId: "msg-1",
        emoji: "thumbs_up",
      },
      TOOL_OPTIONS
    );
    expect(mockAdapter.removeReaction).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      "msg-1",
      "thumbs_up"
    );
    expect(result).toMatchObject({ removed: true, emoji: "thumbs_up" });
  });

  it("unsubscribeThread clears the subscription", async () => {
    await mockState.subscribe("slack:C123:1234.5678");
    expect(await mockState.isSubscribed("slack:C123:1234.5678")).toBe(true);

    const tools = createChatTools({
      chat,
      scope: "slack:C123",
      requireApproval: false,
    });
    const result = await tools.unsubscribeThread?.execute?.(
      { threadId: "slack:C123:1234.5678" },
      TOOL_OPTIONS
    );
    expect(await mockState.isSubscribed("slack:C123:1234.5678")).toBe(false);
    expect(result).toMatchObject({ subscribed: false });
  });

  it("fetchChannelMessages dispatches via the adapter and projects messages", async () => {
    const stubMessage = {
      id: "m1",
      threadId: "slack:C123:1234.5678",
      text: "channel hello",
      author: {
        userId: "U1",
        userName: "alice",
        fullName: "Alice",
        isBot: false,
        isMe: false,
      },
      metadata: {
        dateSent: new Date("2026-02-01T00:00:00Z"),
        edited: false,
      },
      attachments: [],
    } as unknown as Awaited<
      ReturnType<NonNullable<Adapter["fetchChannelMessages"]>>
    >["messages"][number];
    vi.mocked(
      mockAdapter.fetchChannelMessages as NonNullable<
        Adapter["fetchChannelMessages"]
      >
    ).mockResolvedValueOnce({
      messages: [stubMessage],
      nextCursor: "next",
    });

    const tools = createChatTools({ chat, scope: "slack:C123" });
    const result = (await tools.fetchChannelMessages?.execute?.(
      { channelId: "slack:C123", limit: 5, direction: "backward" },
      TOOL_OPTIONS
    )) as {
      messages: Array<{ id: string; text: string }>;
      nextCursor: string | undefined;
    };
    expect(mockAdapter.fetchChannelMessages).toHaveBeenCalledWith(
      "slack:C123",
      {
        limit: 5,
        cursor: undefined,
        direction: "backward",
      }
    );
    expect(result.messages).toEqual([
      expect.objectContaining({ id: "m1", text: "channel hello" }),
    ]);
    expect(result.nextCursor).toBe("next");
  });

  it("fetchChannelMessages throws when the adapter does not support it", async () => {
    (mockAdapter as { fetchChannelMessages?: unknown }).fetchChannelMessages =
      undefined;

    const tools = createChatTools({ chat, scope: "slack:C123" });
    await expect(
      tools.fetchChannelMessages?.execute?.(
        { channelId: "slack:C123", limit: 5, direction: "backward" },
        TOOL_OPTIONS
      )
    ).rejects.toThrow(NO_FETCH_CHANNEL_MESSAGES_REGEX);
    expect(mockAdapter.fetchMessages).not.toHaveBeenCalled();
  });

  it("fetchThread returns a flattened ThreadInfo", async () => {
    vi.mocked(mockAdapter.fetchThread).mockResolvedValueOnce({
      id: "slack:C123:1234.5678",
      channelId: "C123",
      channelName: "#general",
      channelVisibility: "workspace",
      isDM: false,
      metadata: {},
    });
    const tools = createChatTools({ chat, scope: "slack:C123" });
    const result = await tools.fetchThread?.execute?.(
      { threadId: "slack:C123:1234.5678" },
      TOOL_OPTIONS
    );
    expect(result).toMatchObject({
      id: "slack:C123:1234.5678",
      channelId: "C123",
      channelName: "#general",
      channelVisibility: "workspace",
      isDM: false,
    });
  });

  it("listThreads projects ThreadSummary entries", async () => {
    const rootMessage = {
      id: "m1",
      threadId: "slack:C123:1234.5678",
      text: "root",
      author: {
        userId: "U1",
        userName: "alice",
        fullName: "Alice",
        isBot: false,
        isMe: false,
      },
      metadata: {
        dateSent: new Date("2026-03-01T00:00:00Z"),
        edited: false,
      },
      attachments: [],
    } as unknown as Awaited<
      ReturnType<NonNullable<Adapter["listThreads"]>>
    >["threads"][number]["rootMessage"];
    vi.mocked(
      mockAdapter.listThreads as NonNullable<Adapter["listThreads"]>
    ).mockResolvedValueOnce({
      threads: [
        {
          id: "slack:C123:1234.5678",
          replyCount: 4,
          lastReplyAt: new Date("2026-03-02T00:00:00Z"),
          rootMessage,
        },
      ],
      nextCursor: undefined,
    });

    const tools = createChatTools({ chat, scope: "slack:C123" });
    const result = (await tools.listThreads?.execute?.(
      { channelId: "slack:C123", limit: 10 },
      TOOL_OPTIONS
    )) as {
      threads: Array<{
        id: string;
        replyCount?: number;
        rootMessage: { id: string; text: string };
      }>;
    };
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]).toMatchObject({
      id: "slack:C123:1234.5678",
      replyCount: 4,
      rootMessage: expect.objectContaining({ id: "m1", text: "root" }),
    });
  });

  it("listThreads throws when the adapter does not support it", async () => {
    (mockAdapter as { listThreads?: unknown }).listThreads = undefined;
    const tools = createChatTools({ chat, scope: "slack:C123" });
    await expect(
      tools.listThreads?.execute?.(
        { channelId: "slack:C123", limit: 10 },
        TOOL_OPTIONS
      )
    ).rejects.toThrow(NO_LIST_THREADS_REGEX);
  });

  it("getThreadParticipants delegates to thread.getParticipants and projects authors", async () => {
    // `chat.thread(...)` is the public entry point used by the tool; we stub
    // it here so we don't depend on the broader thread machinery (cursor
    // pagination, _currentMessage handling, etc.) for this projection test.
    const participantsStub = [
      {
        userId: "UALICE1",
        userName: "alice",
        fullName: "Alice",
        isBot: false,
        isMe: false,
      },
      {
        userId: "UBOB1",
        userName: "bob",
        fullName: "Bob",
        isBot: false,
        isMe: false,
      },
    ];
    vi.spyOn(chat, "thread").mockReturnValueOnce({
      getParticipants: vi.fn().mockResolvedValue(participantsStub),
    } as unknown as ReturnType<typeof chat.thread>);

    const tools = createChatTools({ chat, scope: "slack:C123" });
    const result = (await tools.getThreadParticipants?.execute?.(
      { threadId: "slack:C123:1234.5678" },
      TOOL_OPTIONS
    )) as {
      participants: Array<{ userId: string; userName: string; isBot: boolean }>;
    };
    expect(result.participants).toEqual([
      {
        userId: "UALICE1",
        userName: "alice",
        fullName: "Alice",
        isBot: false,
      },
      { userId: "UBOB1", userName: "bob", fullName: "Bob", isBot: false },
    ]);
  });

  it("getUser projects UserInfo when the adapter resolves a user", async () => {
    (mockAdapter as { getUser?: unknown }).getUser = vi.fn().mockResolvedValue({
      userId: "U123456",
      userName: "alice",
      fullName: "Alice Doe",
      email: "alice@example.com",
      isBot: false,
      avatarUrl: "https://example.com/a.png",
    });
    const tools = createChatTools({ chat });
    const result = await tools.getUser?.execute?.(
      { userId: "U123456" },
      TOOL_OPTIONS
    );
    expect(result).toMatchObject({
      userId: "U123456",
      userName: "alice",
      fullName: "Alice Doe",
      email: "alice@example.com",
      isBot: false,
      avatarUrl: "https://example.com/a.png",
    });
  });

  it("getUser returns null when the adapter does not know the user", async () => {
    (mockAdapter as { getUser?: unknown }).getUser = vi
      .fn()
      .mockResolvedValue(null);
    const tools = createChatTools({ chat });
    const result = await tools.getUser?.execute?.(
      { userId: "UMISSING" },
      TOOL_OPTIONS
    );
    expect(result).toBeNull();
  });
});
