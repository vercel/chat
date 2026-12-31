import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeCallbackValue } from "./callback-url";
import { Actions, Button, Card, Text } from "./cards";
import { ChannelImpl, deriveChannelId } from "./channel";
import { jsx, jsxs } from "./jsx-runtime";
import type { Message } from "./message";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
} from "./mock-adapter";
import { StreamingPlan } from "./streaming-plan";
import { ThreadImpl } from "./thread";
import type { ThreadHistoryCache } from "./thread-history";
import type {
  Adapter,
  ScheduledMessage,
  StreamChunk,
  ThreadSummary,
} from "./types";
import { NotImplementedError } from "./types";

describe("ChannelImpl", () => {
  describe("basic properties", () => {
    it("should have correct id and adapter", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      expect(channel.id).toBe("slack:C123");
      expect(channel.adapter).toBe(mockAdapter);
      expect(channel.isDM).toBe(false);
      expect(channel.name).toBeNull();
    });

    it("should set isDM when configured", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const channel = new ChannelImpl({
        id: "slack:D123",
        adapter: mockAdapter,
        stateAdapter: mockState,
        isDM: true,
      });

      expect(channel.isDM).toBe(true);
    });
  });

  describe("state management", () => {
    let channel: ChannelImpl<{ topic?: string; count?: number }>;
    let mockState: ReturnType<typeof createMockState>;

    beforeEach(() => {
      const mockAdapter = createMockAdapter();
      mockState = createMockState();

      channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });
    });

    it("should return null when no state has been set", async () => {
      const state = await channel.state;
      expect(state).toBeNull();
    });

    it("should set and retrieve state", async () => {
      await channel.setState({ topic: "general" });
      const state = await channel.state;
      expect(state).toEqual({ topic: "general" });
    });

    it("should merge state by default", async () => {
      await channel.setState({ topic: "general" });
      await channel.setState({ count: 5 });
      const state = await channel.state;
      expect(state).toEqual({ topic: "general", count: 5 });
    });

    it("should replace state when option is set", async () => {
      await channel.setState({ topic: "general", count: 5 });
      await channel.setState({ count: 10 }, { replace: true });
      const state = await channel.state;
      expect(state).toEqual({ count: 10 });
    });

    it("should use channel-state: key prefix", async () => {
      await channel.setState({ topic: "general" });
      expect(mockState.set).toHaveBeenCalledWith(
        "channel-state:slack:C123",
        { topic: "general" },
        expect.any(Number)
      );
    });
  });

  describe("messages iterator (newest first)", () => {
    let channel: ChannelImpl;
    let mockAdapter: Adapter;
    let mockState: ReturnType<typeof createMockState>;

    beforeEach(() => {
      mockAdapter = createMockAdapter();
      mockState = createMockState();

      channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });
    });

    it("should use fetchChannelMessages when available", async () => {
      const messages = [
        createTestMessage("msg-1", "Oldest"),
        createTestMessage("msg-2", "Middle"),
        createTestMessage("msg-3", "Newest"),
      ];

      (
        mockAdapter.fetchChannelMessages as ReturnType<typeof vi.fn>
      ).mockResolvedValue({
        messages,
        nextCursor: undefined,
      });

      const collected: Message[] = [];
      for await (const msg of channel.messages) {
        collected.push(msg);
      }

      // Should be reversed (newest first)
      expect(collected).toHaveLength(3);
      expect(collected[0].text).toBe("Newest");
      expect(collected[1].text).toBe("Middle");
      expect(collected[2].text).toBe("Oldest");

      expect(mockAdapter.fetchChannelMessages).toHaveBeenCalledWith(
        "slack:C123",
        expect.objectContaining({ direction: "backward" })
      );
    });

    it("should fall back to fetchMessages when fetchChannelMessages is not available", async () => {
      mockAdapter.fetchChannelMessages = undefined;

      const messages = [
        createTestMessage("msg-1", "First"),
        createTestMessage("msg-2", "Second"),
      ];

      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages,
          nextCursor: undefined,
        }
      );

      const collected: Message[] = [];
      for await (const msg of channel.messages) {
        collected.push(msg);
      }

      expect(collected).toHaveLength(2);
      expect(collected[0].text).toBe("Second");
      expect(collected[1].text).toBe("First");

      expect(mockAdapter.fetchMessages).toHaveBeenCalledWith(
        "slack:C123",
        expect.objectContaining({ direction: "backward" })
      );
    });

    it("should auto-paginate through multiple pages", async () => {
      let callCount = 0;
      (
        mockAdapter.fetchChannelMessages as ReturnType<typeof vi.fn>
      ).mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          return {
            messages: [
              createTestMessage("msg-3", "Page 1 Newest"),
              createTestMessage("msg-4", "Page 1 Older"),
            ],
            nextCursor: "cursor-1",
          };
        }
        return {
          messages: [
            createTestMessage("msg-1", "Page 2 Newest"),
            createTestMessage("msg-2", "Page 2 Older"),
          ],
          nextCursor: undefined,
        };
      });

      const collected: Message[] = [];
      for await (const msg of channel.messages) {
        collected.push(msg);
      }

      expect(collected).toHaveLength(4);
      // Each page is reversed internally
      expect(collected[0].text).toBe("Page 1 Older");
      expect(collected[1].text).toBe("Page 1 Newest");
      expect(collected[2].text).toBe("Page 2 Older");
      expect(collected[3].text).toBe("Page 2 Newest");
      expect(mockAdapter.fetchChannelMessages).toHaveBeenCalledTimes(2);
    });

    it("should allow breaking out early", async () => {
      (
        mockAdapter.fetchChannelMessages as ReturnType<typeof vi.fn>
      ).mockResolvedValue({
        messages: [
          createTestMessage("msg-1", "First"),
          createTestMessage("msg-2", "Second"),
          createTestMessage("msg-3", "Third"),
        ],
        nextCursor: "more",
      });

      const collected: Message[] = [];
      for await (const msg of channel.messages) {
        collected.push(msg);
        if (collected.length >= 2) {
          break;
        }
      }

      expect(collected).toHaveLength(2);
      expect(mockAdapter.fetchChannelMessages).toHaveBeenCalledTimes(1);
    });

    it("should handle empty channel", async () => {
      (
        mockAdapter.fetchChannelMessages as ReturnType<typeof vi.fn>
      ).mockResolvedValue({
        messages: [],
        nextCursor: undefined,
      });

      const collected: Message[] = [];
      for await (const msg of channel.messages) {
        collected.push(msg);
      }

      expect(collected).toHaveLength(0);
    });
  });

  describe("threads iterator", () => {
    let channel: ChannelImpl;
    let mockAdapter: Adapter;
    let mockState: ReturnType<typeof createMockState>;

    beforeEach(() => {
      mockAdapter = createMockAdapter();
      mockState = createMockState();

      channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });
    });

    it("should iterate threads from adapter.listThreads", async () => {
      const threadSummaries = [
        {
          id: "slack:C123:1234.5678",
          rootMessage: createTestMessage("msg-1", "Thread 1"),
          replyCount: 5,
        },
        {
          id: "slack:C123:2345.6789",
          rootMessage: createTestMessage("msg-2", "Thread 2"),
          replyCount: 3,
        },
      ];

      (mockAdapter.listThreads as ReturnType<typeof vi.fn>).mockResolvedValue({
        threads: threadSummaries,
        nextCursor: undefined,
      });

      const collected: ThreadSummary[] = [];
      for await (const t of channel.threads()) {
        collected.push(t);
      }

      expect(collected).toHaveLength(2);
      expect(collected[0].id).toBe("slack:C123:1234.5678");
      expect(collected[0].replyCount).toBe(5);
      expect(collected[1].id).toBe("slack:C123:2345.6789");
    });

    it("should return empty iterable when adapter has no listThreads", async () => {
      mockAdapter.listThreads = undefined;

      const collected: ThreadSummary[] = [];
      for await (const t of channel.threads()) {
        collected.push(t);
      }

      expect(collected).toHaveLength(0);
    });

    it("continues past history pages with no thread parents", async () => {
      mockAdapter.listThreads = vi
        .fn<NonNullable<Adapter["listThreads"]>>()
        .mockResolvedValueOnce({ threads: [], nextCursor: "c2" })
        .mockResolvedValueOnce({
          threads: [{ id: "t1", rootMessage: createTestMessage("1", "older") }],
          nextCursor: "c3",
        })
        .mockResolvedValueOnce({ threads: [], nextCursor: "c3" })
        .mockRejectedValue(new Error("Requested a repeated cursor"));

      const ids: string[] = [];
      for await (const thread of channel.threads()) {
        ids.push(thread.id);
      }
      expect(ids).toEqual(["t1"]);
      expect(mockAdapter.listThreads).toHaveBeenCalledTimes(3);
    });

    it("stops after yielding threads from a page with a repeated cursor", async () => {
      const rootMessage = createTestMessage("1", "first");
      mockAdapter.listThreads = vi
        .fn<NonNullable<Adapter["listThreads"]>>()
        .mockResolvedValueOnce({
          threads: [{ id: "t1", rootMessage }],
          nextCursor: "c2",
        })
        .mockResolvedValueOnce({
          threads: [{ id: "t2", rootMessage: createTestMessage("2", "last") }],
          nextCursor: "c2",
        })
        .mockRejectedValue(new Error("Requested a repeated cursor"));

      const ids: string[] = [];
      for await (const thread of channel.threads()) {
        ids.push(thread.id);
      }
      expect(ids).toEqual(["t1", "t2"]);
      expect(mockAdapter.listThreads).toHaveBeenNthCalledWith(2, channel.id, {
        cursor: "c2",
      });
    });

    it("should auto-paginate threads", async () => {
      let callCount = 0;
      (mockAdapter.listThreads as ReturnType<typeof vi.fn>).mockImplementation(
        async () => {
          callCount++;
          if (callCount === 1) {
            return {
              threads: [
                {
                  id: "slack:C123:1111",
                  rootMessage: createTestMessage("msg-1", "T1"),
                  replyCount: 2,
                },
              ],
              nextCursor: "cursor-1",
            };
          }
          return {
            threads: [
              {
                id: "slack:C123:2222",
                rootMessage: createTestMessage("msg-2", "T2"),
                replyCount: 1,
              },
            ],
            nextCursor: undefined,
          };
        }
      );

      const collected: ThreadSummary[] = [];
      for await (const t of channel.threads()) {
        collected.push(t);
      }

      expect(collected).toHaveLength(2);
      expect(mockAdapter.listThreads).toHaveBeenCalledTimes(2);
    });
  });

  describe("fetchMetadata", () => {
    it("should fetch channel info and set name", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      expect(channel.name).toBeNull();

      const info = await channel.fetchMetadata();

      expect(info.id).toBe("slack:C123");
      expect(info.name).toBe("#slack:C123");
      expect(channel.name).toBe("#slack:C123");
    });

    it("should return basic info when adapter has no fetchChannelInfo", async () => {
      const mockAdapter = createMockAdapter();
      mockAdapter.fetchChannelInfo = undefined;
      const mockState = createMockState();

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      const info = await channel.fetchMetadata();

      expect(info.id).toBe("slack:C123");
      expect(info.isDM).toBe(false);
      expect(info.metadata).toEqual({});
    });
  });

  describe("post", () => {
    it("should use postChannelMessage when available", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      const result = await channel.post("Hello channel!");

      expect(mockAdapter.postChannelMessage).toHaveBeenCalledWith(
        "slack:C123",
        "Hello channel!"
      );
      expect(result.text).toBe("Hello channel!");
    });

    it("should fall back to postMessage when postChannelMessage is not available", async () => {
      const mockAdapter = createMockAdapter();
      mockAdapter.postChannelMessage = undefined;
      const mockState = createMockState();

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      await channel.post("Hello!");

      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123",
        "Hello!"
      );
    });

    it("should handle streaming by accumulating text", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      async function* textStream() {
        yield "Hello";
        yield " ";
        yield "World";
      }

      const result = await channel.post(textStream());

      expect(mockAdapter.postChannelMessage).toHaveBeenCalledWith(
        "slack:C123",
        { markdown: "Hello World" }
      );
      expect(result.text).toBe("Hello World");
    });

    describe("StreamingPlan", () => {
      const createStream = () => {
        const state = { completed: false };
        async function* stream(): AsyncIterable<string | StreamChunk> {
          yield "Hello";
          yield { type: "markdown_text", text: " World" };
          yield {
            type: "task_update",
            id: "task-1",
            title: "Working",
            status: "complete",
          };
          state.completed = true;
        }
        return { state, stream: stream() };
      };

      it("should consume the stream and post once with the plan's flags", async () => {
        const mockAdapter = createMockAdapter();
        const channel = new ChannelImpl({
          id: "slack:C123",
          adapter: mockAdapter,
          stateAdapter: createMockState(),
        });
        const { state, stream } = createStream();
        const plan = new StreamingPlan(stream, {
          aiGenerated: true,
          feedbackButtons: true,
        });

        const result = await channel.post(plan);

        expect(state.completed).toBe(true);
        expect(
          vi.mocked(mockAdapter.postChannelMessage)?.mock.calls
        ).toStrictEqual([
          [
            "slack:C123",
            {
              markdown: "Hello World",
              aiGenerated: true,
              feedbackButtons: true,
            },
          ],
        ]);
        expect(mockAdapter.postMessage).not.toHaveBeenCalled();
        expect(mockAdapter.editMessage).not.toHaveBeenCalled();
        expect(result).toBe(plan);
      });

      it("should omit the flags when the plan does not request them", async () => {
        const mockAdapter = createMockAdapter();
        const channel = new ChannelImpl({
          id: "slack:C123",
          adapter: mockAdapter,
          stateAdapter: createMockState(),
        });
        const { state, stream } = createStream();

        await channel.post(new StreamingPlan(stream, { groupTasks: "plan" }));

        expect(state.completed).toBe(true);
        expect(
          vi.mocked(mockAdapter.postChannelMessage)?.mock.calls
        ).toStrictEqual([["slack:C123", { markdown: "Hello World" }]]);
      });

      it("should fall back to postMessage and skip postObject", async () => {
        const mockAdapter = createMockAdapter();
        mockAdapter.postChannelMessage = undefined;
        const postObject = vi
          .fn()
          .mockResolvedValue({ id: "obj-1", threadId: "slack:C123", raw: {} });
        mockAdapter.postObject = postObject;
        const channel = new ChannelImpl({
          id: "slack:C123",
          adapter: mockAdapter,
          stateAdapter: createMockState(),
        });
        const { state, stream } = createStream();

        await channel.post(
          new StreamingPlan(stream, { feedbackButtons: true })
        );

        expect(state.completed).toBe(true);
        expect(postObject).not.toHaveBeenCalled();
        expect(vi.mocked(mockAdapter.postMessage).mock.calls).toStrictEqual([
          ["slack:C123", { markdown: "Hello World", feedbackButtons: true }],
        ]);
      });

      it("should append the posted message to thread history", async () => {
        const mockAdapter = createMockAdapter();
        const append = vi.fn().mockResolvedValue(undefined);
        const channel = new ChannelImpl({
          id: "slack:C123",
          adapter: mockAdapter,
          stateAdapter: createMockState(),
          threadHistory: { append } as unknown as ThreadHistoryCache,
        });
        const { stream } = createStream();

        await channel.post(new StreamingPlan(stream, { aiGenerated: true }));

        expect(append).toHaveBeenCalledTimes(1);
        const [historyId, message] = append.mock.calls[0];
        expect(historyId).toBe("slack:C123");
        expect(message.text).toBe("Hello World");
      });
    });
  });

  describe("post with different message formats", () => {
    let channel: ChannelImpl;
    let mockAdapter: Adapter;
    let mockState: ReturnType<typeof createMockState>;

    beforeEach(() => {
      mockAdapter = createMockAdapter();
      mockState = createMockState();

      channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });
    });

    it("should handle raw message format", async () => {
      const result = await channel.post({ raw: "raw text message" });

      expect(mockAdapter.postChannelMessage).toHaveBeenCalledWith(
        "slack:C123",
        { raw: "raw text message" }
      );
      expect(result.text).toBe("raw text message");
    });

    it("should handle markdown message format", async () => {
      const result = await channel.post({ markdown: "**bold** text" });

      expect(result.text).toBe("bold text");
      expect(result.toMarkdown()).toBe("**bold** text\n");
    });

    it("should handle AST message format", async () => {
      const {
        root: rootFn,
        paragraph: paragraphFn,
        text: textFn,
      } = await import("./markdown");
      const ast = rootFn([paragraphFn([textFn("from ast")])]);
      const result = await channel.post({ ast });

      expect(result.text).toBe("from ast");
    });

    it("should handle raw message with attachments", async () => {
      const result = await channel.post({
        raw: "text with attachment",
        attachments: [{ type: "image", url: "https://example.com/img.png" }],
      });

      expect(result.attachments).toHaveLength(1);
      expect(result.attachments[0].type).toBe("image");
    });
  });

  describe("serialization", () => {
    it("should serialize to JSON", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
        isDM: false,
      });

      const json = channel.toJSON();
      expect(json).toEqual({
        _type: "chat:Channel",
        id: "slack:C123",
        adapterName: "slack",
        channelVisibility: "unknown",
        isDM: false,
      });
    });

    it("should deserialize from JSON", () => {
      const json = {
        _type: "chat:Channel" as const,
        id: "slack:C123",
        adapterName: "slack",
        isDM: false,
      };

      const mockAdapter = createMockAdapter();
      const channel = ChannelImpl.fromJSON(json, mockAdapter);

      expect(channel.id).toBe("slack:C123");
      expect(channel.isDM).toBe(false);
      expect(channel.adapter).toBe(mockAdapter);
    });
  });
});

describe("deriveChannelId", () => {
  it("should use adapter.channelIdFromThreadId when available", () => {
    const mockAdapter = createMockAdapter();

    const channelId = deriveChannelId(mockAdapter, "slack:C123:1234.5678");
    expect(channelId).toBe("slack:C123");
    expect(mockAdapter.channelIdFromThreadId).toHaveBeenCalledWith(
      "slack:C123:1234.5678"
    );
  });

  it("should work with different adapters", () => {
    const mockAdapter = createMockAdapter("gchat");

    const channelId = deriveChannelId(
      mockAdapter,
      "gchat:spaces/ABC123:dGhyZWFk"
    );
    expect(channelId).toBe("gchat:spaces/ABC123");
    expect(mockAdapter.channelIdFromThreadId).toHaveBeenCalledWith(
      "gchat:spaces/ABC123:dGhyZWFk"
    );
  });
});

describe("thread.channel", () => {
  it("should return a Channel for the thread's parent channel", () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const thread = new ThreadImpl({
      id: "slack:C123:1234.5678",
      adapter: mockAdapter,
      channelId: "C123",
      stateAdapter: mockState,
    });

    const channel = thread.channel;
    expect(channel.id).toBe("slack:C123");
    expect(channel.adapter).toBe(mockAdapter);
  });

  it("should cache the channel instance", () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const thread = new ThreadImpl({
      id: "slack:C123:1234.5678",
      adapter: mockAdapter,
      channelId: "C123",
      stateAdapter: mockState,
    });

    const channel1 = thread.channel;
    const channel2 = thread.channel;
    expect(channel1).toBe(channel2);
  });

  it("should inherit isDM from thread", () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const thread = new ThreadImpl({
      id: "slack:D123:1234.5678",
      adapter: mockAdapter,
      channelId: "D123",
      stateAdapter: mockState,
      isDM: true,
    });

    expect(thread.channel.isDM).toBe(true);
  });

  it("should inherit channelVisibility from thread", () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const thread = new ThreadImpl({
      id: "slack:C123:1234.5678",
      adapter: mockAdapter,
      channelId: "C123",
      stateAdapter: mockState,
      channelVisibility: "external",
    });

    expect(thread.channel.channelVisibility).toBe("external");
  });

  it("should default channelVisibility to unknown", () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const thread = new ThreadImpl({
      id: "slack:C123:1234.5678",
      adapter: mockAdapter,
      channelId: "C123",
      stateAdapter: mockState,
    });

    expect(thread.channel.channelVisibility).toBe("unknown");
  });

  it("should support private channel visibility", () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const thread = new ThreadImpl({
      id: "slack:G123:1234.5678",
      adapter: mockAdapter,
      channelId: "G123",
      stateAdapter: mockState,
      channelVisibility: "private",
    });

    expect(thread.channel.channelVisibility).toBe("private");
  });
});

describe("ChannelImpl.postEphemeral", () => {
  let channel: ChannelImpl;
  let mockAdapter: Adapter;
  let mockState: ReturnType<typeof createMockState>;

  beforeEach(() => {
    mockAdapter = createMockAdapter();
    mockState = createMockState();

    channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });
  });

  it("should use adapter postEphemeral when available", async () => {
    const mockPostEphemeral = vi.fn().mockResolvedValue({
      id: "eph-1",
      threadId: "slack:C123",
      usedFallback: false,
      raw: {},
    });
    mockAdapter.postEphemeral = mockPostEphemeral;

    const result = await channel.postEphemeral("U456", "Secret!", {
      fallbackToDM: true,
    });

    expect(mockPostEphemeral).toHaveBeenCalledWith(
      "slack:C123",
      "U456",
      "Secret!",
      { fallbackToDM: true }
    );
    expect(result).toEqual({
      id: "eph-1",
      threadId: "slack:C123",
      usedFallback: false,
      raw: {},
    });
  });

  it("should extract userId from Author object", async () => {
    const mockPostEphemeral = vi.fn().mockResolvedValue({
      id: "eph-1",
      threadId: "slack:C123",
      usedFallback: false,
      raw: {},
    });
    mockAdapter.postEphemeral = mockPostEphemeral;

    const author = {
      userId: "U789",
      userName: "testuser",
      fullName: "Test User",
      isBot: false as const,
      isMe: false as const,
    };

    await channel.postEphemeral(author, "Hello!", { fallbackToDM: false });

    expect(mockPostEphemeral).toHaveBeenCalledWith(
      "slack:C123",
      "U789",
      "Hello!",
      { fallbackToDM: false }
    );
  });

  it("should return null when adapter has no postEphemeral and fallbackToDM is false", async () => {
    mockAdapter.postEphemeral = undefined;

    const result = await channel.postEphemeral("U456", "Secret!", {
      fallbackToDM: false,
    });

    expect(result).toBeNull();
  });

  it("should fallback to DM when adapter has no postEphemeral and fallbackToDM is true", async () => {
    mockAdapter.postEphemeral = undefined;

    const result = await channel.postEphemeral("U456", "Secret!", {
      fallbackToDM: true,
    });

    expect(mockAdapter.openDM).toHaveBeenCalledWith("U456");
    expect(mockAdapter.postMessage).toHaveBeenCalledWith(
      "slack:DU456:",
      "Secret!"
    );
    expect(result).toEqual({
      id: "msg-1",
      threadId: "slack:DU456:",
      usedFallback: true,
      raw: {},
    });
  });

  it("should return null when no postEphemeral, no openDM, and fallbackToDM is true", async () => {
    mockAdapter.postEphemeral = undefined;
    mockAdapter.openDM = undefined;

    const result = await channel.postEphemeral("U456", "Secret!", {
      fallbackToDM: true,
    });

    expect(result).toBeNull();
  });
});

describe("ChannelImpl.startTyping", () => {
  it("should call adapter.startTyping with channel id", async () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    await channel.startTyping();

    expect(mockAdapter.startTyping).toHaveBeenCalledWith(
      "slack:C123",
      undefined
    );
  });

  it("should pass status string to adapter.startTyping", async () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    await channel.startTyping("thinking...");

    expect(mockAdapter.startTyping).toHaveBeenCalledWith(
      "slack:C123",
      "thinking..."
    );
  });
});

describe("ChannelImpl.mentionUser", () => {
  it("should return formatted mention string", () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    expect(channel.mentionUser("U456")).toBe("<@U456>");
  });

  it("should handle different user ID formats", () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    expect(channel.mentionUser("UABC123DEF")).toBe("<@UABC123DEF>");
    expect(channel.mentionUser("bot-user")).toBe("<@bot-user>");
  });
});

describe("ChannelImpl.post error cases", () => {
  it("should handle postChannelMessage returning a threadId override", async () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();
    (
      mockAdapter.postChannelMessage as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "msg-2",
      threadId: "slack:C123:new-thread",
      raw: {},
    });

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    const result = await channel.post("Hello!");
    const edited = await result.edit("Updated!");

    expect(result.threadId).toBe("slack:C123:new-thread");
    expect(edited.threadId).toBe("slack:C123:new-thread");
  });

  it("should return a SentMessage with edit/delete capabilities", async () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    const result = await channel.post("Hello!");

    expect(typeof result.edit).toBe("function");
    expect(typeof result.delete).toBe("function");
    expect(typeof result.addReaction).toBe("function");
    expect(typeof result.removeReaction).toBe("function");
  });

  it("should allow editing a sent message", async () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    const result = await channel.post("Hello!");
    await result.edit("Updated!");

    expect(mockAdapter.editMessage).toHaveBeenCalledWith(
      "slack:C123",
      "msg-1",
      "Updated!"
    );
  });

  it("should allow deleting a sent message", async () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    const result = await channel.post("Hello!");
    await result.delete();

    expect(mockAdapter.deleteMessage).toHaveBeenCalledWith(
      "slack:C123",
      "msg-1"
    );
  });

  it("should allow adding a reaction to a sent message", async () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    const result = await channel.post("Hello!");
    await result.addReaction("thumbsup");

    expect(mockAdapter.addReaction).toHaveBeenCalledWith(
      "slack:C123",
      "msg-1",
      "thumbsup"
    );
  });

  it("should allow removing a reaction from a sent message", async () => {
    const mockAdapter = createMockAdapter();
    const mockState = createMockState();

    const channel = new ChannelImpl({
      id: "slack:C123",
      adapter: mockAdapter,
      stateAdapter: mockState,
    });

    const result = await channel.post("Hello!");
    await result.removeReaction("thumbsup");

    expect(mockAdapter.removeReaction).toHaveBeenCalledWith(
      "slack:C123",
      "msg-1",
      "thumbsup"
    );
  });
});

describe("thread.messages (newest first)", () => {
  let thread: ThreadImpl;
  let mockAdapter: Adapter;
  let mockState: ReturnType<typeof createMockState>;

  beforeEach(() => {
    mockAdapter = createMockAdapter();
    mockState = createMockState();

    thread = new ThreadImpl({
      id: "slack:C123:1234.5678",
      adapter: mockAdapter,
      channelId: "C123",
      stateAdapter: mockState,
    });
  });

  it("should iterate messages newest first", async () => {
    const messages = [
      createTestMessage("msg-1", "Oldest"),
      createTestMessage("msg-2", "Middle"),
      createTestMessage("msg-3", "Newest"),
    ];

    (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages,
      nextCursor: undefined,
    });

    const collected: Message[] = [];
    for await (const msg of thread.messages) {
      collected.push(msg);
    }

    expect(collected).toHaveLength(3);
    expect(collected[0].text).toBe("Newest");
    expect(collected[1].text).toBe("Middle");
    expect(collected[2].text).toBe("Oldest");
  });

  it("should use backward direction", async () => {
    (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages: [],
      nextCursor: undefined,
    });

    for await (const _msg of thread.messages) {
      // No messages
    }

    expect(mockAdapter.fetchMessages).toHaveBeenCalledWith(
      "slack:C123:1234.5678",
      expect.objectContaining({ direction: "backward" })
    );
  });

  it("should handle pagination", async () => {
    let callCount = 0;
    (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockImplementation(
      async () => {
        callCount++;
        if (callCount === 1) {
          return {
            messages: [
              createTestMessage("msg-2", "Page 1 Old"),
              createTestMessage("msg-3", "Page 1 New"),
            ],
            nextCursor: "cursor-1",
          };
        }
        return {
          messages: [createTestMessage("msg-1", "Page 2 Old")],
          nextCursor: undefined,
        };
      }
    );

    const collected: Message[] = [];
    for await (const msg of thread.messages) {
      collected.push(msg);
    }

    expect(collected).toHaveLength(3);
    // Page 1 reversed
    expect(collected[0].text).toBe("Page 1 New");
    expect(collected[1].text).toBe("Page 1 Old");
    // Page 2 reversed
    expect(collected[2].text).toBe("Page 2 Old");
  });

  it("should allow getting N most recent messages with break", async () => {
    const messages = [
      createTestMessage("msg-1", "Old"),
      createTestMessage("msg-2", "Middle"),
      createTestMessage("msg-3", "Recent"),
      createTestMessage("msg-4", "Very Recent"),
      createTestMessage("msg-5", "Newest"),
    ];

    (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      messages,
      nextCursor: "more",
    });

    // Get the 3 most recent messages
    const recent: Message[] = [];
    for await (const msg of thread.messages) {
      recent.push(msg);
      if (recent.length >= 3) {
        break;
      }
    }

    expect(recent).toHaveLength(3);
    expect(recent[0].text).toBe("Newest");
    expect(recent[1].text).toBe("Very Recent");
    expect(recent[2].text).toBe("Recent");
  });

  describe("schedule()", () => {
    const futureDate = new Date("2030-01-01T00:00:00Z");

    function mockScheduleResult(
      overrides?: Partial<ScheduledMessage>
    ): ScheduledMessage {
      return {
        scheduledMessageId: "Q123",
        channelId: "C123",
        postAt: futureDate,
        raw: { ok: true },
        cancel: vi.fn().mockResolvedValue(undefined),
        ...overrides,
      };
    }

    it("should throw NotImplementedError when adapter has no scheduleMessage", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      await expect(
        channel.schedule("Hello", { postAt: futureDate })
      ).rejects.toThrow(NotImplementedError);
    });

    it("should include 'scheduling' as the feature in NotImplementedError", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      try {
        await channel.schedule("Hello", { postAt: futureDate });
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NotImplementedError);
        expect((err as NotImplementedError).feature).toBe("scheduling");
      }
    });

    it("should delegate to adapter.scheduleMessage with channel id", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      await channel.schedule("Hello", { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        "slack:C123",
        "Hello",
        { postAt: futureDate }
      );
    });

    it("should return the ScheduledMessage from adapter", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      const expected = mockScheduleResult();
      mockAdapter.scheduleMessage = vi.fn().mockResolvedValue(expected);

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      const result = await channel.schedule("Hello", { postAt: futureDate });
      expect(result).toBe(expected);
    });

    it("should resolve a JSX Card and its children before scheduling", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      const jsxCard = jsxs(Card, {
        title: "Scheduled Card",
        children: [jsx(Text, { children: "Channel reminder" })],
      });
      await channel.schedule(jsxCard, { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        "slack:C123",
        {
          type: "card",
          title: "Scheduled Card",
          children: [{ type: "text", content: "Channel reminder" }],
        },
        { postAt: futureDate }
      );
    });

    it("should propagate errors from adapter.scheduleMessage", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockRejectedValue(new Error("API failure"));

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      await expect(
        channel.schedule("Hello", { postAt: futureDate })
      ).rejects.toThrow("API failure");
    });

    it("should not call postMessage or postChannelMessage when scheduling", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });

      await channel.schedule("Hello", { postAt: futureDate });

      expect(mockAdapter.postMessage).not.toHaveBeenCalled();
      expect(mockAdapter.postChannelMessage).not.toHaveBeenCalled();
    });
  });

  describe("callbackUrl processing", () => {
    let channel: ChannelImpl;
    let mockAdapter: Adapter;
    let mockState: ReturnType<typeof createMockState>;

    beforeEach(() => {
      mockAdapter = createMockAdapter();
      mockState = createMockState();

      channel = new ChannelImpl({
        id: "slack:C123",
        adapter: mockAdapter,
        stateAdapter: mockState,
      });
    });

    it("should encode callbackUrl tokens when posting a card", async () => {
      const card = Card({
        title: "Test",
        children: [
          Actions([
            Button({
              id: "approve",
              label: "Approve",
              callbackUrl: "https://example.com/hook",
            }),
          ]),
        ],
      });

      await channel.post(card);

      const postedCard = (
        mockAdapter.postChannelMessage as ReturnType<typeof vi.fn>
      ).mock.calls[0][1];
      const actions = postedCard.children.find(
        (c: { type: string }) => c.type === "actions"
      );
      const button = actions.children[0];

      const decoded = decodeCallbackValue(button.value);
      expect(decoded.callbackToken).toBeDefined();
      expect(button.callbackUrl).toBeUndefined();

      const stored = await mockState.get<{
        scope: { id: string; type: string };
        url: string;
      }>(`chat:callback:${decoded.callbackToken}`);
      expect(stored?.url).toBe("https://example.com/hook");
      expect(stored?.scope).toEqual({
        id: "slack:C123",
        type: "channel",
      });
    });

    it("should encode callbackUrl when posting via postEphemeral", async () => {
      const mockPostEphemeral = vi.fn().mockResolvedValue({
        id: "e1",
        threadId: "slack:C123",
        usedFallback: false,
        raw: {},
      });
      mockAdapter.postEphemeral = mockPostEphemeral;

      await channel.postEphemeral(
        "U1",
        Card({
          children: [
            Actions([
              Button({
                id: "ack",
                label: "Ack",
                callbackUrl: "https://example.com/eph",
              }),
            ]),
          ],
        }),
        { fallbackToDM: false }
      );

      const sentCard = mockPostEphemeral.mock.calls[0][2];
      const button = sentCard.children[0].children[0];
      const { callbackToken } = decodeCallbackValue(button.value);
      expect(callbackToken).toBeDefined();
      const stored = await mockState.get<{ url: string }>(
        `chat:callback:${callbackToken}`
      );
      expect(stored?.url).toBe("https://example.com/eph");
    });

    it("should bind fallback DM callbacks to the DM channel", async () => {
      mockAdapter.postEphemeral = undefined;

      await channel.postEphemeral(
        "U1",
        Card({
          children: [
            Actions([
              Button({
                id: "ack",
                label: "Ack",
                callbackUrl: "https://example.com/dm",
              }),
            ]),
          ],
        }),
        { fallbackToDM: true }
      );

      const sentCard = (mockAdapter.postMessage as ReturnType<typeof vi.fn>)
        .mock.calls[0][1];
      const button = sentCard.children[0].children[0];
      const { callbackToken } = decodeCallbackValue(button.value);
      const stored = await mockState.get<{
        scope: { id: string; type: string };
      }>(`chat:callback:${callbackToken}`);
      expect(stored?.scope).toEqual({
        id: "slack:DU1",
        type: "channel",
      });
    });

    it("should encode callbackUrl when scheduling", async () => {
      const futureDate = new Date("2030-01-01T00:00:00Z");
      mockAdapter.scheduleMessage = vi.fn().mockResolvedValue({
        scheduledMessageId: "Q1",
        channelId: "C123",
        postAt: futureDate,
        raw: {},
        cancel: vi.fn(),
      });

      await channel.schedule(
        Card({
          children: [
            Actions([
              Button({
                id: "later",
                label: "Later",
                callbackUrl: "https://example.com/sch",
              }),
            ]),
          ],
        }),
        { postAt: futureDate }
      );

      const sentCard = (mockAdapter.scheduleMessage as ReturnType<typeof vi.fn>)
        .mock.calls[0][1];
      const button = sentCard.children[0].children[0];
      const { callbackToken } = decodeCallbackValue(button.value);
      expect(callbackToken).toBeDefined();
      const stored = await mockState.get<{ url: string }>(
        `chat:callback:${callbackToken}`
      );
      expect(stored?.url).toBe("https://example.com/sch");
    });

    it("should encode callbackUrl when editing a sent card", async () => {
      const sent = await channel.post("Hello");
      await sent.edit(
        Card({
          children: [
            Actions([
              Button({
                id: "redo",
                label: "Redo",
                callbackUrl: "https://example.com/edit",
              }),
            ]),
          ],
        })
      );

      const editedCard = (mockAdapter.editMessage as ReturnType<typeof vi.fn>)
        .mock.calls[0][2];
      const button = editedCard.children[0].children[0];
      const { callbackToken } = decodeCallbackValue(button.value);
      expect(callbackToken).toBeDefined();
      const stored = await mockState.get<{ url: string }>(
        `chat:callback:${callbackToken}`
      );
      expect(stored?.url).toBe("https://example.com/edit");
    });

    it("should pass plain string posts through unchanged", async () => {
      await channel.post("Just text");

      expect(mockAdapter.postChannelMessage).toHaveBeenCalledWith(
        "slack:C123",
        "Just text"
      );
      const setCalls = (mockState.set as ReturnType<typeof vi.fn>).mock.calls;
      expect(
        setCalls.some(
          ([key]) => typeof key === "string" && key.startsWith("chat:callback:")
        )
      ).toBe(false);
    });

    it("should leave cards without callback buttons untouched", async () => {
      await channel.post(
        Card({
          children: [
            Actions([Button({ id: "ok", label: "OK", value: "keep" })]),
          ],
        })
      );

      const postedCard = (
        mockAdapter.postChannelMessage as ReturnType<typeof vi.fn>
      ).mock.calls[0][1];
      expect(postedCard.children[0].children[0].value).toBe("keep");
      const setCalls = (mockState.set as ReturnType<typeof vi.fn>).mock.calls;
      expect(
        setCalls.some(
          ([key]) => typeof key === "string" && key.startsWith("chat:callback:")
        )
      ).toBe(false);
    });
  });
});
