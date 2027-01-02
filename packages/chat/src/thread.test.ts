import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeCallbackValue } from "./callback-url";
import { Actions, Button, Card, Text } from "./cards";
import {
  isPostableObject,
  POSTABLE_OBJECT,
  type PostableObject,
} from "./index";
import { jsx, jsxs } from "./jsx-runtime";
import { parseMarkdown } from "./markdown";
import type { Message } from "./message";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
  mockLogger,
} from "./mock-adapter";
import { Plan, type PlanContent } from "./plan";
import { StreamingPlan } from "./streaming-plan";
import { ThreadImpl } from "./thread";
import { ThreadHistoryCache } from "./thread-history";
import type { Adapter, ScheduledMessage, StreamChunk } from "./types";
import { NotImplementedError } from "./types";

describe("ThreadImpl", () => {
  describe("Per-thread state", () => {
    let thread: ThreadImpl<{ aiMode?: boolean; counter?: number }>;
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

    it("should return null when no state has been set", async () => {
      const state = await thread.state;
      expect(state).toBeNull();
    });

    it("should return stored state", async () => {
      // Pre-populate state in cache
      mockState.cache.set("thread-state:slack:C123:1234.5678", {
        aiMode: true,
      });

      const state = await thread.state;
      expect(state).toEqual({ aiMode: true });
    });

    it("should set state and retrieve it", async () => {
      await thread.setState({ aiMode: true });

      const state = await thread.state;
      expect(state).toEqual({ aiMode: true });
    });

    it("should merge state by default", async () => {
      // Set initial state
      await thread.setState({ aiMode: true });

      // Set additional state - should merge
      await thread.setState({ counter: 5 });

      const state = await thread.state;
      expect(state).toEqual({ aiMode: true, counter: 5 });
    });

    it("should overwrite existing keys when merging", async () => {
      await thread.setState({ aiMode: true, counter: 1 });
      await thread.setState({ counter: 10 });

      const state = await thread.state;
      expect(state).toEqual({ aiMode: true, counter: 10 });
    });

    it("should replace entire state when replace option is true", async () => {
      await thread.setState({ aiMode: true, counter: 5 });
      await thread.setState({ counter: 10 }, { replace: true });

      const state = await thread.state;
      expect(state).toEqual({ counter: 10 });
      expect((state as { aiMode?: boolean }).aiMode).toBeUndefined();
    });

    it("should use correct key prefix for state storage", async () => {
      await thread.setState({ aiMode: true });

      expect(mockState.set).toHaveBeenCalledWith(
        "thread-state:slack:C123:1234.5678",
        { aiMode: true },
        expect.any(Number) // TTL
      );
    });

    it("should call get with correct key", async () => {
      await thread.state;

      expect(mockState.get).toHaveBeenCalledWith(
        "thread-state:slack:C123:1234.5678"
      );
    });
  });

  it.each([
    "thread",
    "channel",
    "existing message",
  ] as const)("preserves the send time across edits (%s)", async (source) => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.editMessage).mockImplementation(async (threadId, id) => {
      vi.advanceTimersByTime(1000);
      return { id, threadId, raw: {} };
    });
    const thread = new ThreadImpl({
      id: "slack:C123:1234.5678",
      adapter,
      channelId: "slack:C123",
      stateAdapter: createMockState(),
    });
    const start = Date.UTC(2026, 0, 1);
    vi.useFakeTimers({ now: start });
    try {
      const sent =
        source === "existing message"
          ? thread.createSentMessageFromMessage(
              createTestMessage("msg-1", "one")
            )
          : await (source === "channel" ? thread.channel : thread).post("one");
      const dateSent = new Date(sent.metadata.dateSent);
      const firstEdit = new Date(start + 1000);
      const lastEdit = new Date(start + 2000);
      const edited = await sent.edit("two");
      const final = await edited.edit("three");

      expect(sent.metadata).toEqual({ dateSent, edited: false });
      expect(edited.metadata).toEqual({
        dateSent,
        edited: true,
        editedAt: firstEdit,
      });
      expect(final.metadata).toEqual({
        dateSent,
        edited: true,
        editedAt: lastEdit,
      });
      expect(final.toJSON().metadata).toEqual({
        dateSent: dateSent.toISOString(),
        edited: true,
        editedAt: lastEdit.toISOString(),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  describe("post with different message formats", () => {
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

    it("posts a custom object marked with the public symbol and binds the result", async () => {
      const poll = {
        $$typeof: POSTABLE_OBJECT,
        kind: "poll",
        getFallbackText: () => "Ship today?",
        getPostData: () => ({ question: "Ship today?" }),
        isSupported: () => false,
        onPosted: vi.fn(),
      } satisfies PostableObject;
      expect(
        isPostableObject({ ...poll, $$typeof: Symbol("chat.postable") })
      ).toBe(false);
      expect(await thread.post(poll)).toBe(poll);
      expect(mockAdapter.postMessage).toHaveBeenCalledExactlyOnceWith(
        thread.id,
        "Ship today?"
      );
      expect(poll.onPosted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          adapter: mockAdapter,
          threadId: thread.id,
          messageId: "msg-1",
        })
      );
    });

    it("should post a string message", async () => {
      const result = await thread.post("Hello world");

      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "Hello world"
      );
      expect(result.text).toBe("Hello world");
      expect(result.id).toBe("msg-1");
    });

    it("should return the files the adapter stored, from posts and edits", async () => {
      const files = (name: string) => [
        { type: "file" as const, name, fetchData: async () => Buffer.from("") },
      ];
      const stored = { id: "m", raw: {}, threadId: thread.id };
      vi.mocked(mockAdapter.postMessage).mockResolvedValueOnce({
        ...stored,
        attachments: files("posted.pdf"),
      });
      vi.mocked(mockAdapter.editMessage)
        .mockResolvedValueOnce({ ...stored, attachments: files("edited.pdf") })
        .mockResolvedValueOnce(stored);

      const sent = await thread.post("one");
      const edited = await sent.edit("two");
      const plain = await edited.edit("three");

      expect(
        [sent, edited, plain].map(({ attachments }) =>
          attachments.map(({ name }) => name)
        )
      ).toEqual([["posted.pdf"], ["edited.pdf"], []]);
    });

    it("should return stored files from streams and replies", async () => {
      const stored = (name: string) => ({
        id: "m",
        raw: {},
        threadId: thread.id,
        attachments: [{ type: "file" as const, name }],
      });
      const stream = async function* () {
        yield "text";
      };
      vi.mocked(mockAdapter.postMessage).mockResolvedValue(
        stored("placeholder")
      );
      vi.mocked(mockAdapter.editMessage).mockResolvedValue(stored("edited"));
      const fallback = await thread.post(stream());
      mockAdapter.stream = vi.fn().mockResolvedValue(stored("streamed"));
      const native = await thread.post(stream());
      mockAdapter.reply = vi.fn().mockResolvedValue(stored("replied"));
      const reply = await thread.reply("m", "text");

      expect(
        [fallback, native, reply].map(({ attachments }) => attachments[0]?.name)
      ).toEqual(["edited", "streamed", "replied"]);
    });

    it("should post a raw message", async () => {
      const result = await thread.post({ raw: "raw text" });

      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        { raw: "raw text" }
      );
      expect(result.text).toBe("raw text");
    });

    it("should post a markdown message", async () => {
      const result = await thread.post({ markdown: "**bold** text" });

      expect(result.text).toBe("bold text");
      expect(result.toMarkdown()).toBe("**bold** text\n");
      const edited = await result.edit({
        markdown: "[two](https://example.org)",
      });
      expect(edited.toMarkdown()).toBe("[two](https://example.org)\n");
    });

    it("should set correct author on sent message", async () => {
      const result = await thread.post("Hello");

      expect(result.author.isBot).toBe(true);
      expect(result.author.isMe).toBe(true);
      expect(result.author.userId).toBe("self");
      expect(result.author.userName).toBe("slack-bot");
    });

    it("should use threadId override from postMessage response", async () => {
      (mockAdapter.postMessage as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: "msg-2",
        threadId: "slack:C123:new-thread-id",
        raw: {},
      });

      const result = await thread.post("Hello");

      expect(result.threadId).toBe("slack:C123:new-thread-id");
    });
  });

  describe("Streaming", () => {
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

    // Helper to create an async iterable from an array of chunks
    async function* createTextStream(
      chunks: string[],
      delayMs = 0
    ): AsyncIterable<string> {
      for (const chunk of chunks) {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        yield chunk;
      }
    }

    it.each([
      "native",
      "fallback",
    ])("caches the complete reply when cancellation arrives during final %s delivery", async (mode) => {
      const controller = new AbortController();
      const history = new ThreadHistoryCache(mockState);
      const target = new ThreadImpl({
        id: thread.id,
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        threadHistory: history,
        signal: controller.signal,
      });
      if (mode === "native") {
        mockAdapter.stream = async (threadId, stream) => {
          let text = "";
          for await (const chunk of stream) {
            text += chunk;
          }
          controller.abort();
          return mockAdapter.postMessage(threadId, { markdown: text });
        };
      } else {
        mockAdapter.stream = undefined;
        vi.mocked(mockAdapter.editMessage).mockImplementation(
          async (threadId, id) => {
            controller.abort();
            return { id, threadId, raw: {} };
          }
        );
      }

      await target.post(createTextStream(["Hello", " world"]));
      expect(controller.signal.aborted).toBe(true);
      const delivery =
        mode === "native" ? mockAdapter.postMessage : mockAdapter.editMessage;
      expect(vi.mocked(delivery).mock.calls.at(-1)?.at(-1)).toEqual({
        markdown: "Hello world",
      });
      const cached = await history.getMessages(thread.id);
      expect(cached.map((message) => message.text)).toEqual(["Hello world"]);
    });

    it("should use adapter native streaming when available", async () => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello World",
      });
      mockAdapter.stream = mockStream;

      const textStream = createTextStream(["Hello", " ", "World"]);
      await thread.post(textStream);

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object), // The async iterable
        expect.any(Object) // Stream options
      );
      // Should NOT call postMessage for fallback
      expect(mockAdapter.postMessage).not.toHaveBeenCalled();
    });

    it("should fall back when adapter.stream returns null", async () => {
      mockAdapter.stream = vi.fn().mockResolvedValue(null);

      const textStream = createTextStream(["Hello", " ", "World"]);
      await thread.post(textStream);

      expect(mockAdapter.stream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.objectContaining({ updateIntervalMs: 500 })
      );
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "..."
      );
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "Hello World" }
      );
    });

    it("should fall back to post+edit when adapter has no native streaming", async () => {
      // Ensure no stream method
      mockAdapter.stream = undefined;

      const textStream = createTextStream(["Hello", " ", "World"]);
      await thread.post(textStream);

      // Should post initial placeholder
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "..."
      );
      // Should edit with final content wrapped as markdown
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "Hello World" }
      );
    });

    it("should accumulate text chunks during streaming", async () => {
      mockAdapter.stream = undefined;

      const textStream = createTextStream([
        "This ",
        "is ",
        "a ",
        "test ",
        "message.",
      ]);
      const result = await thread.post(textStream);

      // Final edit should have all accumulated text wrapped as markdown
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "This is a test message." }
      );
      expect(result.text).toBe("This is a test message.");
    });

    it("keeps the placeholder until the first chunk, throttles edits, and closes incomplete markdown", async () => {
      mockAdapter.stream = undefined;
      vi.useFakeTimers();
      try {
        // The first 500 ms tick precedes any text. The next one falls
        // between the two chunks, before the closing marker arrives.
        const stream = createTextStream(["Hello **wor", "ld** done"], 700);
        const pending = thread.post(stream);
        await vi.advanceTimersByTimeAsync(999);
        expect(mockAdapter.postMessage).toHaveBeenCalledExactlyOnceWith(
          thread.id,
          "..."
        );
        expect(mockAdapter.editMessage).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(mockAdapter.editMessage).toHaveBeenCalledExactlyOnceWith(
          thread.id,
          "msg-1",
          { markdown: "Hello **wor**" }
        );

        await vi.advanceTimersByTimeAsync(400);
        const result = await pending;
        expect(mockAdapter.editMessage).toHaveBeenCalledTimes(2);
        expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
          thread.id,
          "msg-1",
          { markdown: "Hello **world** done" }
        );
        expect(result.text).toBe("Hello world done");
      } finally {
        vi.useRealTimers();
      }
    });

    it("should return SentMessage with edit and delete capabilities", async () => {
      mockAdapter.stream = undefined;

      const textStream = createTextStream(["Hello"]);
      const result = await thread.post(textStream);

      expect(result.id).toBe("msg-1");
      expect(typeof result.edit).toBe("function");
      expect(typeof result.delete).toBe("function");
      expect(typeof result.addReaction).toBe("function");
      expect(typeof result.removeReaction).toBe("function");
    });

    it("should handle empty stream", async () => {
      mockAdapter.stream = undefined;

      const textStream = createTextStream([]);
      await thread.post(textStream);

      // Should post initial placeholder
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "..."
      );
      // Should not edit with empty content
      expect(mockAdapter.editMessage).not.toHaveBeenCalled();
    });

    it("should support disabling the placeholder for fallback streaming", async () => {
      mockAdapter.stream = undefined;

      const threadNoPlaceholder = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        fallbackStreamingPlaceholderText: null,
      });

      const textStream = createTextStream(["H", "i"]);
      await threadNoPlaceholder.post(textStream);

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

    it.each([
      { name: "empty", chunks: [] },
      { name: "whitespace-only", chunks: ["  ", "\n", "  \n"] },
    ])("posts one non-empty fallback for a $name stream with no placeholder", async ({
      chunks,
    }) => {
      mockAdapter.stream = undefined;
      const threadNoPlaceholder = new ThreadImpl({
        id: thread.id,
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        fallbackStreamingPlaceholderText: null,
      });

      await threadNoPlaceholder.post(createTextStream(chunks));

      expect(mockAdapter.postMessage).toHaveBeenCalledExactlyOnceWith(
        thread.id,
        { markdown: " " }
      );
      expect(mockAdapter.editMessage).not.toHaveBeenCalled();
    });

    it("waits for the separator before posting a buffered table with no placeholder", async () => {
      mockAdapter.stream = undefined;
      const threadNoPlaceholder = new ThreadImpl({
        id: thread.id,
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        fallbackStreamingPlaceholderText: null,
      });
      const header = "| A | B |\n|---|---|\n";
      const row = "| 1 | 2 |\n";
      await threadNoPlaceholder.post(
        createTextStream(["| A | B |\n", "|---|---|\n", row])
      );

      expect(mockAdapter.postMessage).toHaveBeenCalledExactlyOnceWith(
        thread.id,
        { markdown: header }
      );
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        thread.id,
        "msg-1",
        { markdown: header + row }
      );
    });

    it("should preserve newlines in streamed text (native path)", async () => {
      let capturedChunks: string[] = [];
      const mockStream = vi
        .fn()
        .mockImplementation(
          async (_threadId: string, textStream: AsyncIterable<string>) => {
            capturedChunks = [];
            for await (const chunk of textStream) {
              capturedChunks.push(chunk);
            }
            return {
              id: "msg-stream",
              threadId: "t1",
              raw: {},
            };
          }
        );
      mockAdapter.stream = mockStream;

      // Simulate an LLM streaming two paragraphs with a single newline between them
      const textStream = createTextStream([
        "hello",
        ".",
        "\n",
        "how",
        " are",
        " you?",
      ]);
      const result = await thread.post(textStream);

      // The accumulated text should preserve the newline
      expect(result.text).toBe("hello.\nhow are you?");
      // All chunks should have been passed through to the adapter
      expect(capturedChunks).toEqual([
        "hello",
        ".",
        "\n",
        "how",
        " are",
        " you?",
      ]);
    });

    it("should preserve double newlines (paragraph breaks) in streamed text", async () => {
      let capturedChunks: string[] = [];
      const mockStream = vi
        .fn()
        .mockImplementation(
          async (_threadId: string, textStream: AsyncIterable<string>) => {
            capturedChunks = [];
            for await (const chunk of textStream) {
              capturedChunks.push(chunk);
            }
            return {
              id: "msg-stream",
              threadId: "t1",
              raw: {},
            };
          }
        );
      mockAdapter.stream = mockStream;

      // Simulate an LLM streaming two paragraphs with double newline
      const textStream = createTextStream(["hello.", "\n\n", "how are you?"]);
      const result = await thread.post(textStream);

      // Plain text extraction preserves paragraph boundaries from parsed markdown.
      expect(result.text).toBe("hello.\n\nhow are you?");
      expect(capturedChunks).toEqual(["hello.", "\n\n", "how are you?"]);
    });

    it("should concatenate multi-step text without separator (demonstrates bug)", async () => {
      let capturedChunks: string[] = [];
      const mockStream = vi
        .fn()
        .mockImplementation(
          async (_threadId: string, textStream: AsyncIterable<string>) => {
            capturedChunks = [];
            for await (const chunk of textStream) {
              capturedChunks.push(chunk);
            }
            return {
              id: "msg-stream",
              threadId: "t1",
              raw: {},
            };
          }
        );
      mockAdapter.stream = mockStream;

      // Simulate a multi-step AI agent where step 1 produces "hello."
      // and step 2 produces "how are you?" with NO separator between steps.
      // This is what happens with AI SDK's textStream across tool-call steps.
      const textStream = createTextStream([
        "hello",
        ".",
        "how",
        " are",
        " you?",
      ]);
      const result = await thread.post(textStream);

      // BUG: text from separate steps is concatenated without any whitespace
      expect(result.text).toBe("hello.how are you?");
    });

    it("should preserve newlines in fallback streaming path", async () => {
      mockAdapter.stream = undefined;

      const textStream = createTextStream(["hello.", "\n", "how are you?"]);
      const result = await thread.post(textStream);

      // Final edit should have all accumulated text with newline preserved, wrapped as markdown
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "hello.\nhow are you?" }
      );
      expect(result.text).toBe("hello.\nhow are you?");
    });

    it.each([
      {
        expectedTeamId: "T123",
        label: "team_id",
        raw: { team_id: "T123", type: "app_mention" },
      },
      {
        expectedTeamId: "T234",
        label: "team string",
        raw: { team: "T234", type: "message" },
      },
      {
        expectedTeamId: "T345",
        label: "team.id",
        raw: { team: { id: "T345" }, type: "block_actions" },
      },
      {
        expectedTeamId: "T456",
        label: "user.team_id fallback",
        raw: {
          type: "block_actions",
          user: { team_id: "T456" },
        },
      },
    ])("should pass stream options from Slack current message context via $label", async ({
      raw,
      expectedTeamId,
    }) => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello",
      });
      mockAdapter.stream = mockStream;

      const threadWithContext = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        currentMessage: createTestMessage("original-msg", "test", {
          raw,
          author: {
            userId: "U456",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
        }),
      });

      const textStream = createTextStream(["Hello"]);
      await threadWithContext.post(textStream);

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.objectContaining({
          recipientUserId: "U456",
          recipientTeamId: expectedTeamId,
        })
      );
    });

    it("should forward structured stream chunks to adapter.stream from an action-created thread", async () => {
      const collected: Array<string | StreamChunk> = [];
      const mockStream = vi.fn(
        async (
          _threadId: string,
          textStream: AsyncIterable<string | StreamChunk>
        ) => {
          for await (const chunk of textStream) {
            collected.push(chunk);
          }
          return { id: "msg-stream", threadId: "t1", raw: "Hello" };
        }
      );
      mockAdapter.stream = mockStream;

      const threadWithActionContext = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        currentMessage: createTestMessage("action-msg", "", {
          raw: {
            team: { domain: "workspace", id: "T123" },
            type: "block_actions",
          },
          author: {
            userId: "U456",
            userName: "user",
            fullName: "Test User",
            isBot: false,
            isMe: false,
          },
        }),
      });

      const taskChunk: StreamChunk = {
        id: "task-1",
        status: "pending",
        title: "Thinking",
        type: "task_update",
      };
      async function* structuredStream(): AsyncIterable<string | StreamChunk> {
        yield "Picking option...";
        yield taskChunk;
      }

      await threadWithActionContext.post(
        structuredStream() as unknown as AsyncIterable<string>
      );

      expect(mockStream).toHaveBeenCalledTimes(1);
      expect(collected).toContain("Picking option...");
      expect(collected).toContainEqual(taskChunk);
    });

    it("should pass StreamingPlan PostableObject options to adapter.stream", async () => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello",
      });
      mockAdapter.stream = mockStream;

      const textStream = createTextStream(["Hello"]);
      const streamMsg = new StreamingPlan(textStream, {
        groupTasks: "plan",
        endWith: [{ type: "actions" }],
        sessionStatus: "suspended",
        updateIntervalMs: 1000,
      });
      await thread.post(streamMsg);

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.objectContaining({
          taskDisplayMode: "plan",
          stopBlocks: [{ type: "actions" }],
          sessionStatus: "suspended",
          updateIntervalMs: 1000,
        })
      );
    });

    it("should pass StreamingPlan with only groupTasks", async () => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello",
      });
      mockAdapter.stream = mockStream;

      const textStream = createTextStream(["Hello"]);
      await thread.post(
        new StreamingPlan(textStream, { groupTasks: "timeline" })
      );

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.objectContaining({
          taskDisplayMode: "timeline",
        })
      );
      const options = mockStream.mock.calls[0][2];
      expect(options.stopBlocks).toBeUndefined();
    });

    it("should pass StreamingPlan with only endWith", async () => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello",
      });
      mockAdapter.stream = mockStream;

      const textStream = createTextStream(["Hello"]);
      await thread.post(
        new StreamingPlan(textStream, { endWith: [{ type: "actions" }] })
      );

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.objectContaining({
          stopBlocks: [{ type: "actions" }],
        })
      );
      const options = mockStream.mock.calls[0][2];
      expect(options.taskDisplayMode).toBeUndefined();
    });

    it("should pass StreamingPlan with only updateIntervalMs", async () => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello",
      });
      mockAdapter.stream = mockStream;

      const textStream = createTextStream(["Hello"]);
      await thread.post(
        new StreamingPlan(textStream, { updateIntervalMs: 2000 })
      );

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.objectContaining({
          updateIntervalMs: 2000,
        })
      );
      const options = mockStream.mock.calls[0][2];
      expect(options.taskDisplayMode).toBeUndefined();
      expect(options.stopBlocks).toBeUndefined();
    });

    it("should route StreamingPlan through fallback when adapter has no native streaming", async () => {
      mockAdapter.stream = undefined;

      const textStream = createTextStream(["Hello", " ", "World"]);
      await thread.post(
        new StreamingPlan(textStream, {
          groupTasks: "plan",
          endWith: [{ type: "actions" }],
          updateIntervalMs: 2000,
        })
      );

      // Should post initial placeholder and edit with final content
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "..."
      );
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "Hello World" }
      );
    });

    it("should pass aiGenerated from StreamingPlan to adapter.stream", async () => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello",
      });
      mockAdapter.stream = mockStream;

      const textStream = createTextStream(["Hello"]);
      await thread.post(new StreamingPlan(textStream, { aiGenerated: true }));

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.objectContaining({ aiGenerated: true })
      );
    });

    it("should label fallback edits and markdown posts when StreamingPlan has aiGenerated", async () => {
      vi.useFakeTimers();
      try {
        mockAdapter.stream = undefined;

        let releaseSecondChunk: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          releaseSecondChunk = resolve;
        });
        async function* gatedStream(): AsyncIterable<string> {
          yield "Hello";
          await gate;
          yield " World";
        }

        const postPromise = thread.post(
          new StreamingPlan(gatedStream(), {
            aiGenerated: true,
            updateIntervalMs: 100,
          })
        );

        // Let the throttled edit fire with the first chunk
        await vi.advanceTimersByTimeAsync(150);
        releaseSecondChunk();
        await vi.advanceTimersByTimeAsync(500);
        await postPromise;

        const postCalls = (mockAdapter.postMessage as ReturnType<typeof vi.fn>)
          .mock.calls;
        expect(postCalls[0]).toEqual(["slack:C123:1234.5678", "..."]);
        for (const [, postable] of postCalls) {
          if (typeof postable === "object" && "markdown" in postable) {
            expect(postable).toHaveProperty("aiGenerated", true);
          }
        }

        const editCalls = (mockAdapter.editMessage as ReturnType<typeof vi.fn>)
          .mock.calls;
        expect(editCalls.length).toBeGreaterThanOrEqual(2);
        expect(editCalls[0][2]).toEqual({
          markdown: "Hello",
          aiGenerated: true,
        });
        for (const [, , postable] of editCalls) {
          expect(postable).toHaveProperty("aiGenerated", true);
        }
        expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
          "slack:C123:1234.5678",
          "msg-1",
          { markdown: "Hello World", aiGenerated: true }
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("should label the first fallback post when placeholder is disabled and StreamingPlan has aiGenerated", async () => {
      mockAdapter.stream = undefined;

      const threadNoPlaceholder = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        fallbackStreamingPlaceholderText: null,
      });

      await threadNoPlaceholder.post(
        new StreamingPlan(createTextStream(["Hi"]), { aiGenerated: true })
      );

      expect(mockAdapter.postMessage).toHaveBeenNthCalledWith(
        1,
        "slack:C123:1234.5678",
        { markdown: "Hi", aiGenerated: true }
      );
      for (const [, , postable] of (
        mockAdapter.editMessage as ReturnType<typeof vi.fn>
      ).mock.calls) {
        expect(postable).toHaveProperty("aiGenerated", true);
      }
    });

    it("should not add aiGenerated to fallback postables when the flag is not set", async () => {
      mockAdapter.stream = undefined;

      const threadNoPlaceholder = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        fallbackStreamingPlaceholderText: null,
      });

      await threadNoPlaceholder.post(
        new StreamingPlan(createTextStream(["Hi"]), { groupTasks: "plan" })
      );
      await thread.post(
        new StreamingPlan(createTextStream(["Hello", " World"]), {
          groupTasks: "plan",
        })
      );

      expect(mockAdapter.postMessage).toHaveBeenNthCalledWith(
        1,
        "slack:C123:1234.5678",
        { markdown: "Hi" }
      );
      const postCalls = (mockAdapter.postMessage as ReturnType<typeof vi.fn>)
        .mock.calls;
      for (const [, postable] of postCalls) {
        if (typeof postable === "object") {
          expect(postable).not.toHaveProperty("aiGenerated");
          expect(postable).not.toHaveProperty("feedbackButtons");
        }
      }
      const editCalls = (mockAdapter.editMessage as ReturnType<typeof vi.fn>)
        .mock.calls;
      expect(editCalls.length).toBeGreaterThan(0);
      for (const [, , postable] of editCalls) {
        expect(postable).not.toHaveProperty("aiGenerated");
        expect(postable).not.toHaveProperty("feedbackButtons");
      }
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "Hello World" }
      );
    });

    it("should pass feedbackButtons from StreamingPlan to adapter.stream", async () => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello",
      });
      mockAdapter.stream = mockStream;

      await thread.post(
        new StreamingPlan(createTextStream(["Hello"]), {
          feedbackButtons: true,
        })
      );

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.objectContaining({ feedbackButtons: true })
      );
    });

    describe("feedbackButtons in fallback streaming", () => {
      const THREAD_ID = "slack:C123:1234.5678";
      const postedMessages = () =>
        vi.mocked(mockAdapter.postMessage).mock.calls.map((call) => call[1]);
      const editedMessages = () =>
        vi.mocked(mockAdapter.editMessage).mock.calls.map((call) => call[2]);
      const createThreadWithoutPlaceholder = () =>
        new ThreadImpl({
          id: THREAD_ID,
          adapter: mockAdapter,
          channelId: "C123",
          stateAdapter: mockState,
          fallbackStreamingPlaceholderText: null,
        });
      const createGate = () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { gate, release: () => release() };
      };

      beforeEach(() => {
        mockAdapter.stream = undefined;
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("should keep feedbackButtons off intermediate edits and add it to the final edit", async () => {
        vi.useFakeTimers();
        const { gate, release } = createGate();
        async function* gatedStream(): AsyncIterable<string> {
          yield "Hello";
          await gate;
          yield " World";
        }

        const postPromise = thread.post(
          new StreamingPlan(gatedStream(), {
            aiGenerated: true,
            feedbackButtons: true,
            updateIntervalMs: 100,
          })
        );

        await vi.advanceTimersByTimeAsync(150);
        expect(editedMessages()).toStrictEqual([
          { markdown: "Hello", aiGenerated: true },
        ]);

        release();
        await vi.advanceTimersByTimeAsync(500);
        await postPromise;

        expect(postedMessages()).toStrictEqual(["..."]);
        expect(vi.mocked(mockAdapter.editMessage).mock.calls).toStrictEqual([
          [THREAD_ID, "msg-1", { markdown: "Hello", aiGenerated: true }],
          [
            THREAD_ID,
            "msg-1",
            {
              markdown: "Hello World",
              aiGenerated: true,
              feedbackButtons: true,
            },
          ],
        ]);
      });

      it("should force a final edit with feedbackButtons when the content is unchanged since the last edit", async () => {
        vi.useFakeTimers();
        const { gate, release } = createGate();
        async function* gatedStream(): AsyncIterable<string> {
          yield "Hello";
          await gate;
        }

        const postPromise = thread.post(
          new StreamingPlan(gatedStream(), {
            feedbackButtons: true,
            updateIntervalMs: 100,
          })
        );

        await vi.advanceTimersByTimeAsync(150);
        expect(editedMessages()).toStrictEqual([{ markdown: "Hello" }]);

        release();
        await vi.advanceTimersByTimeAsync(500);
        await postPromise;

        expect(postedMessages()).toStrictEqual(["..."]);
        expect(editedMessages()).toStrictEqual([
          { markdown: "Hello" },
          { markdown: "Hello", feedbackButtons: true },
        ]);
      });

      it("should resolve the post when the feedbackButtons-only final edit is rejected", async () => {
        vi.useFakeTimers();
        const { gate, release } = createGate();
        async function* gatedStream(): AsyncIterable<string> {
          yield "Hello";
          await gate;
        }
        vi.mocked(mockAdapter.editMessage).mockImplementation(
          async (threadId, messageId, message) => {
            if ((message as { feedbackButtons?: boolean }).feedbackButtons) {
              throw new Error("edit rejected");
            }
            return { id: messageId, threadId, raw: {} };
          }
        );

        const postPromise = thread.post(
          new StreamingPlan(gatedStream(), {
            feedbackButtons: true,
            updateIntervalMs: 100,
          })
        );

        await vi.advanceTimersByTimeAsync(150);
        release();
        await vi.advanceTimersByTimeAsync(500);
        await expect(postPromise).resolves.toBeInstanceOf(StreamingPlan);

        expect(editedMessages()).toStrictEqual([
          { markdown: "Hello" },
          { markdown: "Hello", feedbackButtons: true },
        ]);
      });

      it("should reject the post when the final edit that delivers new content is rejected", async () => {
        vi.useFakeTimers();
        const { gate, release } = createGate();
        async function* gatedStream(): AsyncIterable<string> {
          yield "Hello";
          await gate;
          yield " world";
        }
        vi.mocked(mockAdapter.editMessage).mockImplementation(
          async (threadId, messageId, message) => {
            if ((message as { feedbackButtons?: boolean }).feedbackButtons) {
              throw new Error("edit rejected");
            }
            return { id: messageId, threadId, raw: {} };
          }
        );

        const postPromise = thread.post(
          new StreamingPlan(gatedStream(), {
            feedbackButtons: true,
            updateIntervalMs: 100,
          })
        );
        const settled = expect(postPromise).rejects.toThrow("edit rejected");

        await vi.advanceTimersByTimeAsync(150);
        release();
        await vi.advanceTimersByTimeAsync(500);
        await settled;

        expect(editedMessages()).toStrictEqual([
          { markdown: "Hello" },
          { markdown: "Hello world", feedbackButtons: true },
        ]);
      });

      it("should not add a final edit for unchanged content when feedbackButtons is not set", async () => {
        vi.useFakeTimers();
        const { gate, release } = createGate();
        async function* gatedStream(): AsyncIterable<string> {
          yield "Hello";
          await gate;
        }

        const postPromise = thread.post(
          new StreamingPlan(gatedStream(), {
            aiGenerated: true,
            updateIntervalMs: 100,
          })
        );

        await vi.advanceTimersByTimeAsync(150);
        release();
        await vi.advanceTimersByTimeAsync(500);
        await postPromise;

        expect(postedMessages()).toStrictEqual(["..."]);
        expect(editedMessages()).toStrictEqual([
          { markdown: "Hello", aiGenerated: true },
        ]);
      });

      it("should post the first chunk without feedbackButtons and add it with a final edit when the placeholder is disabled", async () => {
        await createThreadWithoutPlaceholder().post(
          new StreamingPlan(createTextStream(["Hi"]), {
            aiGenerated: true,
            feedbackButtons: true,
          })
        );

        expect(vi.mocked(mockAdapter.postMessage).mock.calls).toStrictEqual([
          [THREAD_ID, { markdown: "Hi", aiGenerated: true }],
        ]);
        expect(vi.mocked(mockAdapter.editMessage).mock.calls).toStrictEqual([
          [
            THREAD_ID,
            "msg-1",
            { markdown: "Hi", aiGenerated: true, feedbackButtons: true },
          ],
        ]);
      });

      it("should not add a final edit when the placeholder is disabled and feedbackButtons is not set", async () => {
        await createThreadWithoutPlaceholder().post(
          new StreamingPlan(createTextStream(["Hi"]), { aiGenerated: true })
        );

        expect(postedMessages()).toStrictEqual([
          { markdown: "Hi", aiGenerated: true },
        ]);
        expect(editedMessages()).toStrictEqual([]);
      });

      it("should post once with feedbackButtons when content is only posted after the stream ends", async () => {
        await createThreadWithoutPlaceholder().post(
          // A lone table header row is held back until the stream ends
          new StreamingPlan(createTextStream(["| A | B |\n"]), {
            aiGenerated: true,
            feedbackButtons: true,
          })
        );

        expect(postedMessages()).toStrictEqual([
          {
            markdown: "| A | B |\n",
            aiGenerated: true,
            feedbackButtons: true,
          },
        ]);
        expect(editedMessages()).toStrictEqual([]);
      });

      it("should post once with feedbackButtons when the stream has no content and the placeholder is disabled", async () => {
        await createThreadWithoutPlaceholder().post(
          new StreamingPlan(createTextStream([]), { feedbackButtons: true })
        );

        expect(postedMessages()).toStrictEqual([
          { markdown: " ", feedbackButtons: true },
        ]);
        expect(editedMessages()).toStrictEqual([]);
      });

      it("should not write feedbackButtons when the stream throws after the first post", async () => {
        async function* failingStream(): AsyncIterable<string> {
          yield "Hi";
          throw new Error("stream failed");
        }

        await expect(
          createThreadWithoutPlaceholder().post(
            new StreamingPlan(failingStream(), {
              aiGenerated: true,
              feedbackButtons: true,
            })
          )
        ).rejects.toThrow("stream failed");

        expect(postedMessages()).toStrictEqual([
          { markdown: "Hi", aiGenerated: true },
        ]);
        expect(editedMessages()).toStrictEqual([]);
      });

      it("should not write feedbackButtons when the stream throws after an intermediate edit", async () => {
        vi.useFakeTimers();
        const { gate, release } = createGate();
        async function* failingStream(): AsyncIterable<string> {
          yield "Hello";
          await gate;
          throw new Error("stream failed");
        }

        const rejection = expect(
          thread.post(
            new StreamingPlan(failingStream(), {
              feedbackButtons: true,
              updateIntervalMs: 100,
            })
          )
        ).rejects.toThrow("stream failed");

        await vi.advanceTimersByTimeAsync(150);
        release();
        await vi.advanceTimersByTimeAsync(500);
        await rejection;

        expect(postedMessages()).toStrictEqual(["..."]);
        expect(editedMessages()).toStrictEqual([{ markdown: "Hello" }]);
      });
    });

    it("should still work without options (backward compat)", async () => {
      const mockStream = vi.fn().mockResolvedValue({
        id: "msg-stream",
        threadId: "t1",
        raw: "Hello",
      });
      mockAdapter.stream = mockStream;

      const textStream = createTextStream(["Hello"]);
      await thread.post(textStream);

      expect(mockStream).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.any(Object),
        expect.any(Object)
      );
      const options = mockStream.mock.calls[0][2];
      expect(options.taskDisplayMode).toBeUndefined();
      expect(options.stopBlocks).toBeUndefined();
    });
  });

  describe("fallback streaming error logging", () => {
    it("should log when an intermediate edit fails", async () => {
      const adapter = createMockAdapter();
      const editError = new Error("422 Validation Failed");
      vi.mocked(adapter.editMessage).mockRejectedValueOnce(editError);

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
        streamingUpdateIntervalMs: 10,
        logger: mockLogger,
      });

      async function* slowStream(): AsyncIterable<string> {
        yield "Hel";
        await new Promise((r) => setTimeout(r, 50));
        yield "lo";
      }

      await thread.post(slowStream());

      expect(mockLogger.warn).toHaveBeenCalledWith(
        "fallbackStream edit failed",
        editError
      );
    });
  });

  describe("source stream cleanup", () => {
    let closed: boolean;

    async function* endless(): AsyncIterable<string> {
      try {
        while (true) {
          yield "word ";
        }
      } finally {
        closed = true;
      }
    }

    function createThread(adapter: Adapter, signal?: AbortSignal): ThreadImpl {
      return new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
        fallbackStreamingPlaceholderText: null,
        signal,
      });
    }

    beforeEach(() => {
      closed = false;
    });

    it("closes the source when the adapter stream throws mid loop", async () => {
      const adapter = createMockAdapter();
      adapter.stream = async (_threadId, textStream) => {
        for await (const _ of textStream) {
          throw new Error("too long");
        }
        return null;
      };

      await expect(createThread(adapter).post(endless())).rejects.toThrow(
        "too long"
      );
      expect(closed).toBe(true);
    });

    it("closes the source when the adapter stream breaks early", async () => {
      const adapter = createMockAdapter();
      adapter.stream = async (_threadId, textStream) => {
        let count = 0;
        for await (const _ of textStream) {
          count++;
          if (count === 2) {
            break;
          }
        }
        return { id: "msg-stream", threadId: "t1", raw: null };
      };

      const sent = await createThread(adapter).post(endless());

      expect(closed).toBe(true);
      expect(sent.text).toBe("word word");
    });

    it("closes the source when the fallback post fails", async () => {
      const adapter = createMockAdapter();
      adapter.stream = undefined;
      vi.mocked(adapter.postMessage).mockRejectedValueOnce(
        new Error("post failed")
      );

      await expect(createThread(adapter).post(endless())).rejects.toThrow(
        "post failed"
      );
      expect(closed).toBe(true);
    });

    it("caches completed fallback streams but not interrupted ones", async () => {
      const controller = new AbortController();
      const adapter = createMockAdapter();
      adapter.stream = undefined;
      const state = createMockState();
      const history = new ThreadHistoryCache(state);
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: state,
        threadHistory: history,
        fallbackStreamingPlaceholderText: null,
        signal: controller.signal,
      });
      async function* reply(stop: boolean) {
        yield "first";
        if (stop) {
          controller.abort();
        }
        yield " second";
      }
      expect((await thread.post(reply(false))).text).toBe("first second");
      expect((await thread.post(reply(true))).text).toBe("first");
      const cached = await history.getMessages(thread.id);
      expect(cached.map((message) => message.text)).toEqual(["first second"]);
    });

    it("closes the source when the thread is aborted", async () => {
      const controller = new AbortController();
      const adapter = createMockAdapter();
      adapter.stream = async (_threadId, textStream) => {
        for await (const _ of textStream) {
          controller.abort();
        }
        return { id: "msg-stream", threadId: "t1", raw: null };
      };

      await createThread(adapter, controller.signal).post(endless());

      expect(closed).toBe(true);
    });

    function pending(): ReadableStream<string> {
      return new ReadableStream({
        cancel() {
          closed = true;
        },
      });
    }

    it("closes an unread source when the adapter stream throws first", async () => {
      const adapter = createMockAdapter();
      adapter.stream = async () => {
        throw new Error("aborted");
      };

      await expect(createThread(adapter).post(pending())).rejects.toThrow(
        "aborted"
      );
      await vi.waitFor(() => expect(closed).toBe(true));
    });

    it("closes an unread source when the placeholder post fails", async () => {
      const adapter = createMockAdapter();
      adapter.stream = undefined;
      vi.mocked(adapter.postMessage).mockRejectedValueOnce(
        new Error("post failed")
      );
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
      });

      await expect(thread.post(pending())).rejects.toThrow("post failed");
      await vi.waitFor(() => expect(closed).toBe(true));
    });

    it("closes an unread source when the thread is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();
      const adapter = createMockAdapter();
      adapter.stream = undefined;

      await createThread(adapter, controller.signal).post(pending());

      await vi.waitFor(() => expect(closed).toBe(true));
    });

    it("closes a source the adapter never reads", async () => {
      const adapter = createMockAdapter();
      adapter.stream = async () => ({
        id: "msg-stream",
        threadId: "t1",
        raw: null,
      });

      await createThread(adapter).post(pending());

      await vi.waitFor(() => expect(closed).toBe(true));
    });

    it("stops early on a source iterator without return", async () => {
      const source: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false, value: "word " }),
        }),
      };
      const adapter = createMockAdapter();
      adapter.stream = async (_threadId, textStream) => {
        for await (const _ of textStream) {
          break;
        }
        return { id: "msg-stream", threadId: "t1", raw: null };
      };

      const sent = await createThread(adapter).post(source);

      expect(sent.text).toBe("word");
    });
  });

  describe("streaming with StreamChunk objects", () => {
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

    it("should pass StreamChunk objects through to adapter.stream", async () => {
      let capturedChunks: (string | StreamChunk)[] = [];
      const mockStream = vi
        .fn()
        .mockImplementation(
          async (
            _threadId: string,
            stream: AsyncIterable<string | StreamChunk>
          ) => {
            capturedChunks = [];
            for await (const chunk of stream) {
              capturedChunks.push(chunk);
            }
            return { id: "msg-stream", threadId: "t1", raw: {} };
          }
        );
      mockAdapter.stream = mockStream;

      async function* mixedStream() {
        yield "Hello ";
        yield {
          type: "task_update" as const,
          id: "tool-1",
          title: "Running bash",
          details: "Installing dependencies",
          status: "in_progress",
        };
        yield "world";
        yield {
          type: "task_update" as const,
          id: "tool-1",
          title: "Running bash",
          details: "Installed dependencies",
          status: "complete",
          output: "Done",
        };
      }

      const result = await thread.post(mixedStream() as AsyncIterable<string>);

      // Should have been called with the mixed stream
      expect(mockStream).toHaveBeenCalled();

      // All chunks (strings and objects) should pass through
      expect(capturedChunks).toHaveLength(4);
      expect(capturedChunks[0]).toBe("Hello ");
      expect(capturedChunks[1]).toEqual(
        expect.objectContaining({
          type: "task_update",
          details: "Installing dependencies",
          status: "in_progress",
        })
      );
      expect(capturedChunks[2]).toBe("world");
      expect(capturedChunks[3]).toEqual(
        expect.objectContaining({
          type: "task_update",
          details: "Installed dependencies",
          output: "Done",
          status: "complete",
        })
      );

      // Accumulated text should only include strings, not task_update chunks
      expect(result.text).toBe("Hello world");
    });

    it("should accumulate text from markdown_text StreamChunks", async () => {
      let capturedChunks: (string | StreamChunk)[] = [];
      const mockStream = vi
        .fn()
        .mockImplementation(
          async (
            _threadId: string,
            stream: AsyncIterable<string | StreamChunk>
          ) => {
            capturedChunks = [];
            for await (const chunk of stream) {
              capturedChunks.push(chunk);
            }
            return { id: "msg-stream", threadId: "t1", raw: {} };
          }
        );
      mockAdapter.stream = mockStream;

      async function* mdChunkStream() {
        yield { type: "markdown_text" as const, text: "Hello " };
        yield { type: "plan_update" as const, title: "Analyzing code" };
        yield { type: "markdown_text" as const, text: "World" };
      }

      const result = await thread.post(
        mdChunkStream() as AsyncIterable<string>
      );

      // markdown_text chunks contribute to accumulated text; plan_update does not
      expect(result.text).toBe("Hello World");
    });

    it("should extract only text for fallback streaming when chunks are present", async () => {
      // No native stream — falls back to post+edit
      mockAdapter.stream = undefined;

      async function* mixedStream() {
        yield "Hello";
        yield {
          type: "task_update" as const,
          id: "tool-1",
          title: "Running bash",
          details: "Installing dependencies",
          status: "in_progress",
        };
        yield " World";
      }

      await thread.post(mixedStream() as AsyncIterable<string>);

      // Should post placeholder then edit with text-only content
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "..."
      );
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "Hello World" }
      );
    });

    it("keeps reasoning chunks out of the message text", async () => {
      async function* reasoningStream() {
        yield { type: "reasoning" as const, text: "Let me think. " };
        yield "Hello";
        yield { type: "reasoning" as const, text: "Almost there." };
        yield " World";
      }

      const collectStream = (seen: (string | StreamChunk)[]) =>
        vi.fn(
          async (
            _threadId: string,
            stream: AsyncIterable<string | StreamChunk>
          ) => {
            for await (const chunk of stream) {
              seen.push(chunk);
            }
            return { id: "msg-stream", threadId: "t1", raw: {} };
          }
        );

      // Native streaming without the opt-in: the adapter never sees reasoning.
      const withoutOptIn: (string | StreamChunk)[] = [];
      mockAdapter.stream = collectStream(withoutOptIn);
      const filtered = await thread.post(
        reasoningStream() as AsyncIterable<string>
      );
      expect(withoutOptIn).toEqual(["Hello", " World"]);
      expect(filtered.text).toBe("Hello World");

      // With the opt-in the adapter receives every chunk in order, and the
      // text still excludes reasoning.
      const withOptIn: (string | StreamChunk)[] = [];
      mockAdapter.stream = collectStream(withOptIn);
      (
        mockAdapter as { supportsReasoningChunks?: boolean }
      ).supportsReasoningChunks = true;
      const streamed = await thread.post(
        reasoningStream() as AsyncIterable<string>
      );
      expect(withOptIn).toEqual([
        { type: "reasoning", text: "Let me think. " },
        "Hello",
        { type: "reasoning", text: "Almost there." },
        " World",
      ]);
      expect(streamed.text).toBe("Hello World");

      // Fallback post+edit: reasoning never reaches the posted message.
      mockAdapter.stream = undefined;
      await thread.post(reasoningStream() as AsyncIterable<string>);
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "Hello World" }
      );
    });
  });

  describe("allMessages iterator", () => {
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

    it("should iterate through all messages in chronological order", async () => {
      const messages = [
        createTestMessage("msg-1", "First message"),
        createTestMessage("msg-2", "Second message"),
        createTestMessage("msg-3", "Third message"),
      ];

      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages,
          nextCursor: undefined,
        }
      );

      const collected: Message[] = [];
      for await (const msg of thread.allMessages) {
        collected.push(msg);
      }

      expect(collected).toHaveLength(3);
      expect(collected[0].text).toBe("First message");
      expect(collected[1].text).toBe("Second message");
      expect(collected[2].text).toBe("Third message");
    });

    it("should use forward direction for pagination", async () => {
      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages: [],
          nextCursor: undefined,
        }
      );

      // Consume the iterator
      for await (const _msg of thread.allMessages) {
        // No messages
      }

      expect(mockAdapter.fetchMessages).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.objectContaining({
          direction: "forward",
          limit: 100,
        })
      );
    });

    it("should handle pagination across multiple pages", async () => {
      const page1 = [
        createTestMessage("msg-1", "Page 1 - Message 1"),
        createTestMessage("msg-2", "Page 1 - Message 2"),
      ];
      const page2 = [
        createTestMessage("msg-3", "Page 2 - Message 1"),
        createTestMessage("msg-4", "Page 2 - Message 2"),
      ];
      const page3 = [createTestMessage("msg-5", "Page 3 - Message 1")];

      let callCount = 0;
      (
        mockAdapter.fetchMessages as ReturnType<typeof vi.fn>
      ).mockImplementation(async (_threadId, options) => {
        callCount++;
        if (callCount === 1) {
          expect(options?.cursor).toBeUndefined();
          return { messages: page1, nextCursor: "cursor-1" };
        }
        if (callCount === 2) {
          expect(options?.cursor).toBe("cursor-1");
          return { messages: page2, nextCursor: "cursor-2" };
        }
        expect(options?.cursor).toBe("cursor-2");
        return { messages: page3, nextCursor: undefined };
      });

      const collected: Message[] = [];
      for await (const msg of thread.allMessages) {
        collected.push(msg);
      }

      expect(collected).toHaveLength(5);
      expect(collected.map((m) => m.text)).toEqual([
        "Page 1 - Message 1",
        "Page 1 - Message 2",
        "Page 2 - Message 1",
        "Page 2 - Message 2",
        "Page 3 - Message 1",
      ]);
      expect(mockAdapter.fetchMessages).toHaveBeenCalledTimes(3);
    });

    it("should handle empty thread", async () => {
      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages: [],
          nextCursor: undefined,
        }
      );

      const collected: Message[] = [];
      for await (const msg of thread.allMessages) {
        collected.push(msg);
      }

      expect(collected).toHaveLength(0);
      expect(mockAdapter.fetchMessages).toHaveBeenCalledTimes(1);
    });

    it("should stop when nextCursor is undefined", async () => {
      const messages = [createTestMessage("msg-1", "Single message")];

      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages,
          nextCursor: undefined,
        }
      );

      const collected: Message[] = [];
      for await (const msg of thread.allMessages) {
        collected.push(msg);
      }

      expect(collected).toHaveLength(1);
      expect(mockAdapter.fetchMessages).toHaveBeenCalledTimes(1);
    });

    it("should stop when empty page is returned with cursor", async () => {
      // Edge case: adapter returns a cursor but no messages (shouldn't happen, but be defensive)
      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages: [],
          nextCursor: "some-cursor", // Cursor present but no messages
        }
      );

      const collected: Message[] = [];
      for await (const msg of thread.allMessages) {
        collected.push(msg);
      }

      expect(collected).toHaveLength(0);
      expect(mockAdapter.fetchMessages).toHaveBeenCalledTimes(1);
    });

    it("should allow breaking out of iteration early", async () => {
      const page1 = [
        createTestMessage("msg-1", "Message 1"),
        createTestMessage("msg-2", "Message 2"),
      ];

      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages: page1,
          nextCursor: "more-available",
        }
      );

      const collected: Message[] = [];
      for await (const msg of thread.allMessages) {
        collected.push(msg);
        if (msg.id === "msg-1") {
          break; // Break after first message
        }
      }

      expect(collected).toHaveLength(1);
      expect(collected[0].id).toBe("msg-1");
      // Should only fetch once since we broke early within first page
      expect(mockAdapter.fetchMessages).toHaveBeenCalledTimes(1);
    });

    it("should be reusable (can iterate multiple times)", async () => {
      const messages = [createTestMessage("msg-1", "Test message")];

      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages,
          nextCursor: undefined,
        }
      );

      // First iteration
      const first: Message[] = [];
      for await (const msg of thread.allMessages) {
        first.push(msg);
      }

      // Second iteration
      const second: Message[] = [];
      for await (const msg of thread.allMessages) {
        second.push(msg);
      }

      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      expect(mockAdapter.fetchMessages).toHaveBeenCalledTimes(2);
    });
  });

  describe("refresh", () => {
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

    it("should update recentMessages from API", async () => {
      const messages = [
        createTestMessage("msg-1", "Recent 1"),
        createTestMessage("msg-2", "Recent 2"),
      ];

      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages,
          nextCursor: undefined,
        }
      );

      expect(thread.recentMessages).toHaveLength(0);

      await thread.refresh();

      expect(thread.recentMessages).toHaveLength(2);
      expect(thread.recentMessages[0].text).toBe("Recent 1");
      expect(thread.recentMessages[1].text).toBe("Recent 2");
    });

    it("should fetch with limit of 50", async () => {
      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages: [],
          nextCursor: undefined,
        }
      );

      await thread.refresh();

      expect(mockAdapter.fetchMessages).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        { limit: 50 }
      );
    });

    it("should use default (backward) direction", async () => {
      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages: [],
          nextCursor: undefined,
        }
      );

      await thread.refresh();

      // refresh() doesn't specify direction, so adapter uses its default (backward)
      expect(mockAdapter.fetchMessages).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        { limit: 50 }
      );
    });
  });

  describe("fetchMessages direction behavior", () => {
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

    it("should pass direction option to adapter", async () => {
      (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          messages: [],
          nextCursor: undefined,
        }
      );

      // Test that allMessages passes forward direction
      for await (const _msg of thread.allMessages) {
        // No messages
      }

      const call = (mockAdapter.fetchMessages as ReturnType<typeof vi.fn>).mock
        .calls[0];
      expect(call[1]).toEqual(
        expect.objectContaining({
          direction: "forward",
        })
      );
    });
  });

  describe("concurrent iteration safety", () => {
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

    it("should handle concurrent iterations independently", async () => {
      let callCount = 0;
      (
        mockAdapter.fetchMessages as ReturnType<typeof vi.fn>
      ).mockImplementation(async () => {
        callCount++;
        // Return different data for each call to prove independence
        return {
          messages: [
            createTestMessage(`msg-${callCount}`, `Call ${callCount}`),
          ],
          nextCursor: undefined,
        };
      });

      // Start two concurrent iterations
      const results = await Promise.all([
        (async () => {
          const msgs: Message[] = [];
          for await (const msg of thread.allMessages) {
            msgs.push(msg);
          }
          return msgs;
        })(),
        (async () => {
          const msgs: Message[] = [];
          for await (const msg of thread.allMessages) {
            msgs.push(msg);
          }
          return msgs;
        })(),
      ]);

      // Each iteration should have its own messages
      expect(results[0]).toHaveLength(1);
      expect(results[1]).toHaveLength(1);
      // They should have fetched independently
      expect(mockAdapter.fetchMessages).toHaveBeenCalledTimes(2);
    });

    it("should not share cursor state between iterations", async () => {
      const cursors: (string | undefined)[] = [];
      (
        mockAdapter.fetchMessages as ReturnType<typeof vi.fn>
      ).mockImplementation(async (_threadId, options) => {
        cursors.push(options?.cursor);
        return {
          messages: [createTestMessage("msg-1", "Test")],
          nextCursor: undefined,
        };
      });

      // Two sequential iterations
      for await (const _msg of thread.allMessages) {
        // Consume
      }
      for await (const _msg of thread.allMessages) {
        // Consume
      }

      // Both iterations should start with undefined cursor
      expect(cursors).toEqual([undefined, undefined]);
    });
  });

  describe("postEphemeral", () => {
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

    it("should use adapter postEphemeral when available", async () => {
      const mockPostEphemeral = vi.fn().mockResolvedValue({
        id: "ephemeral-1",
        threadId: "slack:C123:1234.5678",
        usedFallback: false,
        raw: {},
      });
      mockAdapter.postEphemeral = mockPostEphemeral;

      const result = await thread.postEphemeral("U456", "Secret message", {
        fallbackToDM: true,
      });

      expect(mockPostEphemeral).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "U456",
        "Secret message",
        { fallbackToDM: true }
      );
      expect(result).toEqual({
        id: "ephemeral-1",
        threadId: "slack:C123:1234.5678",
        usedFallback: false,
        raw: {},
      });
    });

    it("should extract userId from Author object", async () => {
      const mockPostEphemeral = vi.fn().mockResolvedValue({
        id: "ephemeral-1",
        threadId: "slack:C123:1234.5678",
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

      await thread.postEphemeral(author, "Secret message", {
        fallbackToDM: true,
      });

      expect(mockPostEphemeral).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "U789",
        "Secret message",
        { fallbackToDM: true }
      );
    });

    it("should fallback to DM when adapter has no postEphemeral and fallbackToDM is true", async () => {
      // Ensure no postEphemeral method
      mockAdapter.postEphemeral = undefined;

      const result = await thread.postEphemeral("U456", "Secret message", {
        fallbackToDM: true,
      });

      // Should open DM
      expect(mockAdapter.openDM).toHaveBeenCalledWith("U456");
      // Should post message to DM thread
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:DU456:",
        "Secret message"
      );
      // Should return with usedFallback: true
      expect(result).toEqual({
        id: "msg-1",
        threadId: "slack:DU456:",
        usedFallback: true,
        raw: {},
      });
    });

    it("should return null when adapter has no postEphemeral and fallbackToDM is false", async () => {
      // Ensure no postEphemeral method
      mockAdapter.postEphemeral = undefined;

      const result = await thread.postEphemeral("U456", "Secret message", {
        fallbackToDM: false,
      });

      // Should not open DM or post message
      expect(mockAdapter.openDM).not.toHaveBeenCalled();
      expect(mockAdapter.postMessage).not.toHaveBeenCalled();
      // Should return null
      expect(result).toBeNull();
    });

    it("should return null when adapter has no postEphemeral or openDM", async () => {
      // Remove both methods
      mockAdapter.postEphemeral = undefined;
      mockAdapter.openDM = undefined;

      const result = await thread.postEphemeral("U456", "Secret message", {
        fallbackToDM: true,
      });

      // Should return null since no fallback is possible
      expect(result).toBeNull();
    });

    // Note: Streaming is prevented at the type level - postEphemeral accepts
    // AdapterPostableMessage | CardJSXElement which excludes AsyncIterable<string>
  });

  describe("post with Plan", () => {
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

    it("should post fallback text when adapter does not support plans", async () => {
      const plan = new Plan({ initialMessage: "Starting..." });
      await thread.post(plan);

      // Should have posted fallback text via postMessage
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        expect.stringContaining("Starting...")
      );

      expect(plan.title).toBe("Starting...");
      expect(plan.tasks).toHaveLength(1);
      expect(plan.tasks[0].status).toBe("in_progress");
      expect(plan.id).toBe("msg-1");
    });

    it("should update via editMessage in fallback mode", async () => {
      const plan = new Plan({ initialMessage: "Starting..." });
      await thread.post(plan);

      const task = await plan.addTask({ title: "Task 1" });
      expect(task).not.toBeNull();
      expect(task?.title).toBe("Task 1");

      // Should edit the message with updated fallback text
      expect(mockAdapter.editMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        expect.stringContaining("Task 1")
      );
    });

    it("should complete plan via editMessage in fallback mode", async () => {
      const plan = new Plan({ initialMessage: "Starting..." });
      await thread.post(plan);

      await plan.addTask({ title: "Step 1" });
      await plan.complete({ completeMessage: "All done!" });

      expect(plan.title).toBe("All done!");
      for (const task of plan.tasks) {
        expect(task.status).toBe("complete");
      }

      // Last editMessage call should contain completed status icons
      const lastCall = (
        mockAdapter.editMessage as ReturnType<typeof vi.fn>
      ).mock.calls.at(-1);
      expect(lastCall?.[2]).toContain("✅");
    });

    it("should call adapter postObject when supported", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Working..." });
      await thread.post(plan);

      expect(mockPostObject).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "plan",
        expect.objectContaining({
          title: "Working...",
          tasks: expect.arrayContaining([
            expect.objectContaining({
              title: "Working...",
              status: "in_progress",
            }),
          ]),
        })
      );
      expect(plan.id).toBe("plan-msg-1");
    });

    it("should add tasks and call editObject", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Starting" });
      await thread.post(plan);
      const task = await plan.addTask({
        title: "Fetch data",
        children: ["Call API", "Parse response"],
      });

      expect(task).not.toBeNull();
      expect(task?.title).toBe("Fetch data");
      expect(task?.status).toBe("in_progress");
      expect(mockEditObject).toHaveBeenCalled();

      // Plan title should be updated to current task
      expect(plan.title).toBe("Fetch data");
      expect(plan.tasks).toHaveLength(2);
    });

    it("should update current task with output", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Working" });
      await thread.post(plan);
      await plan.addTask({ title: "Step 1" });
      const updated = await plan.updateTask("Got result: 42");

      expect(updated).not.toBeNull();
      expect(mockEditObject).toHaveBeenCalled();
    });

    it("should update a specific task by ID", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);
      const initialTask = plan.currentTask;
      const task1 = await plan.addTask({ title: "Step 1" });
      expect(plan.tasks.find((t) => t.id === initialTask?.id)?.status).toBe(
        "complete"
      );
      const task2 = await plan.addTask({ title: "Step 2" });
      expect(plan.tasks.find((t) => t.id === task1?.id)?.status).toBe(
        "complete"
      );

      const updated = await plan.updateTask({
        id: task1?.id,
        output: "Step 1 result",
        status: "complete",
      });

      expect(updated).not.toBeNull();
      expect(updated?.id).toBe(task1?.id);
      expect(updated?.status).toBe("complete");

      const step2 = plan.tasks.find((t) => t.id === task2?.id);
      expect(step2?.status).toBe("in_progress");
    });

    it("should not auto-complete in_progress tasks when autoCompletePrevious is false", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Step 1" });
      await thread.post(plan);

      const step1 = plan.currentTask;
      const step2 = await plan.addTask({
        title: "Step 2",
        autoCompletePrevious: false,
      });
      const step3 = await plan.addTask({
        title: "Step 3",
        autoCompletePrevious: false,
      });

      expect(plan.tasks.find((t) => t.id === step1?.id)?.status).toBe(
        "in_progress"
      );
      expect(plan.tasks.find((t) => t.id === step2?.id)?.status).toBe(
        "in_progress"
      );
      expect(plan.tasks.find((t) => t.id === step3?.id)?.status).toBe(
        "in_progress"
      );
    });

    it("should auto-complete all in_progress tasks when switching back to default addTask", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Step 1" });
      await thread.post(plan);

      const step1 = plan.currentTask;
      const step2 = await plan.addTask({
        title: "Step 2",
        autoCompletePrevious: false,
      });
      const step3 = await plan.addTask({
        title: "Step 3",
        autoCompletePrevious: false,
      });

      const sequentialTask = await plan.addTask({ title: "Sequential step" });

      expect(plan.tasks.find((t) => t.id === step1?.id)?.status).toBe(
        "complete"
      );
      expect(plan.tasks.find((t) => t.id === step2?.id)?.status).toBe(
        "complete"
      );
      expect(plan.tasks.find((t) => t.id === step3?.id)?.status).toBe(
        "complete"
      );
      expect(sequentialTask?.status).toBe("in_progress");
      expect(plan.currentTask?.id).toBe(sequentialTask?.id);
      expect(plan.tasks).toHaveLength(4);
    });

    it("should target the most recent in_progress task when updating without id", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);

      const fetchTask = await plan.addTask({ title: "Fetch data" });
      const transformTask = await plan.addTask({
        title: "Transform",
        autoCompletePrevious: false,
      });

      expect(plan.currentTask?.id).toBe(transformTask?.id);
      expect(plan.tasks.find((t) => t.id === fetchTask?.id)?.status).toBe(
        "in_progress"
      );

      const updated = await plan.updateTask("parallel output");
      expect(updated?.id).toBe(transformTask?.id);

      const fetchUpdated = await plan.updateTask({
        id: fetchTask?.id,
        output: "fetch output",
      });
      expect(fetchUpdated?.id).toBe(fetchTask?.id);
      expect(plan.tasks.find((t) => t.id === transformTask?.id)?.status).toBe(
        "in_progress"
      );
    });

    it("should return null when updating by non-existent ID", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);
      await plan.addTask({ title: "Step 1" });

      const updated = await plan.updateTask({
        id: "non-existent-id",
        output: "nope",
      });

      expect(updated).toBeNull();
    });

    it("should still update last in_progress task when no ID provided", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);
      await plan.addTask({ title: "Step 1" });
      await plan.addTask({ title: "Step 2" });

      const updated = await plan.updateTask("Some output");

      expect(updated).not.toBeNull();
      expect(updated?.title).toBe("Step 2");
    });

    it("should complete plan and mark tasks done", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Starting" });
      await thread.post(plan);
      await plan.addTask({ title: "Task 1" });
      await plan.complete({ completeMessage: "All done!" });

      expect(plan.title).toBe("All done!");
      // All tasks should be completed
      for (const task of plan.tasks) {
        expect(task.status).toBe("complete");
      }
    });

    it("should reset plan and start fresh", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "First run" });
      await thread.post(plan);
      await plan.addTask({ title: "Task A" });
      await plan.addTask({ title: "Task B" });

      expect(plan.tasks).toHaveLength(3);

      const newTask = await plan.reset({ initialMessage: "Second run" });
      expect(newTask).not.toBeNull();
      expect(plan.title).toBe("Second run");
      expect(plan.tasks).toHaveLength(1);
      expect(plan.tasks[0].status).toBe("in_progress");
    });

    it("should return currentTask correctly", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);

      // Initially, current task is the first one
      let current = plan.currentTask;
      expect(current?.title).toBe("Start");
      expect(current?.status).toBe("in_progress");

      // After adding a new task, current should be the new one
      await plan.addTask({ title: "Step 2" });
      current = plan.currentTask;
      expect(current?.title).toBe("Step 2");
      expect(current?.status).toBe("in_progress");

      // After completion, currentTask returns the last task
      await plan.complete({ completeMessage: "Done" });
      current = plan.currentTask;
      expect(current?.title).toBe("Step 2");
      expect(current?.status).toBe("complete");
    });

    it("should handle various PlanContent formats in initialMessage", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      // String
      let plan = new Plan({ initialMessage: "Simple string" });
      await thread.post(plan);
      expect(plan.title).toBe("Simple string");

      // Array of strings
      plan = new Plan({ initialMessage: ["Line 1", "Line 2"] });
      await thread.post(plan);
      expect(plan.title).toBe("Line 1 Line 2");

      // Empty string defaults to "Plan"
      plan = new Plan({ initialMessage: "" });
      await thread.post(plan);
      expect(plan.title).toBe("Plan");
    });

    it("should ensure sequential edits via queue", async () => {
      const editOrder: number[] = [];
      let editCount = 0;

      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockImplementation(async () => {
        const myOrder = ++editCount;
        // Simulate varying async delays
        await new Promise((r) => setTimeout(r, Math.random() * 10));
        editOrder.push(myOrder);
      });
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);

      // Fire off multiple updates concurrently
      await Promise.all([
        plan.addTask({ title: "Task 1" }),
        plan.updateTask("Output 1"),
        plan.addTask({ title: "Task 2" }),
      ]);

      // Despite random delays, edits should complete in order
      expect(editOrder).toEqual([1, 2, 3]);
    });

    it("should return null when calling addTask before post", async () => {
      const plan = new Plan({ initialMessage: "Not posted yet" });
      const task = await plan.addTask({ title: "Task 1" });
      expect(task).toBeNull();
    });

    it("should return null when calling updateTask before post", async () => {
      const plan = new Plan({ initialMessage: "Not posted yet" });
      const updated = await plan.updateTask("some output");
      expect(updated).toBeNull();
    });

    it("should return null when calling complete before post", async () => {
      const plan = new Plan({ initialMessage: "Not posted yet" });
      await plan.complete({ completeMessage: "Done" });
      expect(plan.tasks[0].status).toBe("in_progress");
    });

    it("should propagate editObject errors from addTask", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi
        .fn()
        .mockRejectedValue(new Error("rate limited"));
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);

      await expect(plan.addTask({ title: "Task 1" })).rejects.toThrow(
        "rate limited"
      );
      expect(plan.tasks).toHaveLength(2);
    });

    it("should continue accepting edits after a failed edit", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi
        .fn()
        .mockRejectedValueOnce(new Error("rate limited"))
        .mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);

      await expect(plan.addTask({ title: "Task 1" })).rejects.toThrow();
      await plan.addTask({ title: "Task 2" });
      expect(plan.tasks).toHaveLength(3);
      expect(mockEditObject).toHaveBeenCalledTimes(2);
    });

    it("should set error status via updateTask", async () => {
      const mockPostObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = mockPostObject;
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);
      await plan.addTask({ title: "Risky step" });
      await plan.updateTask({ status: "error", output: "Something failed" });

      const current = plan.currentTask;
      expect(current?.status).toBe("error");
    });

    it("should change only the status when updateTask has no output", async () => {
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);
      const fetchTask = await plan.addTask({ title: "Fetch data" });
      const transformTask = await plan.addTask({
        title: "Transform",
        autoCompletePrevious: false,
      });
      await plan.updateTask({ id: fetchTask?.id, output: "Got 42 rows" });
      await plan.updateTask("Transformed 10 rows");

      const byId = await plan.updateTask({
        id: fetchTask?.id,
        status: "complete",
      });
      const current = await plan.updateTask({ status: "error" });

      expect(byId).toEqual({
        id: fetchTask?.id,
        title: "Fetch data",
        status: "complete",
      });
      expect(current).toEqual({
        id: transformTask?.id,
        title: "Transform",
        status: "error",
      });
      expect(mockEditObject.mock.lastCall?.[3].tasks.slice(1)).toEqual([
        {
          id: fetchTask?.id,
          title: "Fetch data",
          status: "complete",
          output: "Got 42 rows",
        },
        {
          id: transformTask?.id,
          title: "Transform",
          status: "error",
          output: "Transformed 10 rows",
        },
      ]);
    });

    it("should keep the output when updateTask has only an id", async () => {
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);
      await plan.updateTask("Got 42 rows");
      const updated = await plan.updateTask({ id: plan.currentTask?.id });

      expect(updated?.status).toBe("in_progress");
      expect(mockEditObject.mock.lastCall?.[3].tasks[0].output).toBe(
        "Got 42 rows"
      );
    });

    it.each<[string, PlanContent]>([
      ["string", "Got 42 rows"],
      ["string array", ["Got 42 rows", "Skipped 1"]],
      ["markdown", { markdown: "Got **42** rows" }],
      ["AST", { ast: parseMarkdown("Got **42** rows") }],
    ])("should store %s content passed to updateTask as output", async (_, content) => {
      const mockEditObject = vi.fn().mockResolvedValue(undefined);
      mockAdapter.postObject = vi.fn().mockResolvedValue({
        id: "plan-msg-1",
        threadId: "slack:C123:1234.5678",
      });
      mockAdapter.editObject = mockEditObject;

      const plan = new Plan({ initialMessage: "Start" });
      await thread.post(plan);
      await plan.updateTask(content);

      expect(mockEditObject.mock.lastCall?.[3].tasks[0]).toMatchObject({
        status: "in_progress",
        output: content,
      });
    });
  });

  describe("subscribe and unsubscribe", () => {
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

    it("should subscribe via state adapter", async () => {
      await thread.subscribe();

      expect(mockState.subscribe).toHaveBeenCalledWith("slack:C123:1234.5678");
    });

    it("should call adapter.onThreadSubscribe when available", async () => {
      const mockOnSubscribe = vi.fn().mockResolvedValue(undefined);
      mockAdapter.onThreadSubscribe = mockOnSubscribe;

      await thread.subscribe();

      expect(mockOnSubscribe).toHaveBeenCalledWith("slack:C123:1234.5678");
    });

    it("should not error when adapter has no onThreadSubscribe", async () => {
      mockAdapter.onThreadSubscribe = undefined;

      await expect(thread.subscribe()).resolves.toBeUndefined();
      expect(mockState.subscribe).toHaveBeenCalledWith("slack:C123:1234.5678");
    });

    it("should unsubscribe via state adapter", async () => {
      await thread.subscribe();
      await thread.unsubscribe();

      expect(mockState.unsubscribe).toHaveBeenCalledWith(
        "slack:C123:1234.5678"
      );
    });
  });

  describe("isSubscribed", () => {
    let thread: ThreadImpl;
    let mockAdapter: Adapter;
    let mockState: ReturnType<typeof createMockState>;

    beforeEach(() => {
      mockAdapter = createMockAdapter();
      mockState = createMockState();
    });

    it("should return false when not subscribed", async () => {
      thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      const result = await thread.isSubscribed();
      expect(result).toBe(false);
    });

    it("should return true after subscribing", async () => {
      thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      await thread.subscribe();
      const result = await thread.isSubscribed();
      expect(result).toBe(true);
    });

    it("should return false after unsubscribing", async () => {
      thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      await thread.subscribe();
      await thread.unsubscribe();
      const result = await thread.isSubscribed();
      expect(result).toBe(false);
    });

    it("should short-circuit and return true when isSubscribedContext is set", async () => {
      thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        isSubscribedContext: true,
      });

      const result = await thread.isSubscribed();
      expect(result).toBe(true);
      // Should NOT have called the state adapter
      expect(mockState.isSubscribed).not.toHaveBeenCalled();
    });
  });

  describe("recentMessages getter/setter", () => {
    it("should start with empty array by default", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      expect(thread.recentMessages).toEqual([]);
    });

    it("should initialize with initialMessage when provided", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      const msg = createTestMessage("msg-1", "Initial");

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        initialMessage: msg,
      });

      expect(thread.recentMessages).toHaveLength(1);
      expect(thread.recentMessages[0].text).toBe("Initial");
    });

    it("should allow setting recentMessages", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      const messages = [
        createTestMessage("msg-1", "First"),
        createTestMessage("msg-2", "Second"),
      ];

      thread.recentMessages = messages;

      expect(thread.recentMessages).toHaveLength(2);
      expect(thread.recentMessages[0].text).toBe("First");
      expect(thread.recentMessages[1].text).toBe("Second");
    });

    it("should allow replacing recentMessages", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      const msg = createTestMessage("msg-1", "Initial");

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        initialMessage: msg,
      });

      const newMessages = [createTestMessage("msg-2", "Replaced")];
      thread.recentMessages = newMessages;

      expect(thread.recentMessages).toHaveLength(1);
      expect(thread.recentMessages[0].text).toBe("Replaced");
    });
  });

  describe("startTyping", () => {
    it("should call adapter.startTyping with thread id", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      await thread.startTyping();

      expect(mockAdapter.startTyping).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        undefined
      );
    });

    it("should pass status to adapter.startTyping", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      await thread.startTyping("thinking...");

      expect(mockAdapter.startTyping).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "thinking..."
      );
    });

    it("passes the initiating user and clears processing after posting", async () => {
      const adapter = createMockAdapter();
      adapter.endTyping = vi.fn().mockResolvedValue(undefined);
      const currentMessage = createTestMessage("msg-1", "Hello");
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
        currentMessage,
      });

      await thread.startTyping();
      await thread.post("Done");

      expect(adapter.startTyping).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        undefined,
        {
          initiatorUserId: currentMessage.author.userId,
          messageId: "msg-1",
        }
      );
      expect(adapter.endTyping).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "active"
      );
    });

    it("passes the current message ID", async () => {
      const adapter = createMockAdapter();
      const currentMessage = createTestMessage("msg-2", "Hello");
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
        currentMessage,
      });

      await thread.startTyping("thinking...");

      expect(adapter.startTyping).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "thinking...",
        expect.objectContaining({ messageId: "msg-2" })
      );
    });
  });

  describe("markAsRead", () => {
    it("marks the current message when no target is provided", async () => {
      const adapter = createMockAdapter();
      adapter.markAsRead = vi.fn().mockResolvedValue(undefined);
      const message = createTestMessage("msg-1", "Hello");
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
        currentMessage: message,
      });

      await thread.markAsRead();

      expect(adapter.markAsRead).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        message
      );
    });

    it("marks an explicit message id", async () => {
      const adapter = createMockAdapter();
      adapter.markAsRead = vi.fn().mockResolvedValue(undefined);
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
      });

      await thread.markAsRead("msg-2");

      expect(adapter.markAsRead).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-2",
        undefined
      );
    });

    it("marks an explicit message", async () => {
      const adapter = createMockAdapter();
      adapter.markAsRead = vi.fn().mockResolvedValue(undefined);
      const message = createTestMessage("msg-3", "Hello");
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
      });

      await thread.markAsRead(message);

      expect(adapter.markAsRead).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-3",
        message
      );
    });

    it("rejects a message from another thread", async () => {
      const adapter = createMockAdapter();
      adapter.markAsRead = vi.fn().mockResolvedValue(undefined);
      const message = createTestMessage("msg-4", "Hello", {
        threadId: "slack:C999:9999.0000",
      });
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
      });

      await expect(thread.markAsRead(message)).rejects.toThrow(
        "Cannot mark a message from another thread as read"
      );
      expect(adapter.markAsRead).not.toHaveBeenCalled();
    });

    it("requires a target outside a message handler", async () => {
      const adapter = createMockAdapter();
      adapter.markAsRead = vi.fn().mockResolvedValue(undefined);
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
      });

      await expect(thread.markAsRead()).rejects.toThrow(
        "A message is required outside a message handler"
      );
      expect(adapter.markAsRead).not.toHaveBeenCalled();
    });

    it("throws when the adapter does not support read receipts", async () => {
      const adapter = createMockAdapter();
      adapter.markAsRead = undefined;
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
        currentMessage: createTestMessage("msg-5", "Hello"),
      });

      await expect(thread.markAsRead()).rejects.toThrow(NotImplementedError);

      try {
        await thread.markAsRead();
      } catch (error) {
        expect((error as NotImplementedError).feature).toBe("read-receipts");
      }
    });

    it("preserves the current message through serialization", async () => {
      const adapter = createMockAdapter();
      adapter.markAsRead = vi.fn().mockResolvedValue(undefined);
      const original = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter,
        channelId: "C123",
        stateAdapter: createMockState(),
        currentMessage: createTestMessage("msg-6", "Hello"),
      });
      const restored = ThreadImpl.fromJSON(original.toJSON(), adapter);

      await restored.markAsRead();

      expect(adapter.markAsRead).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-6",
        expect.objectContaining({ id: "msg-6" })
      );
    });
  });

  describe("mentionUser", () => {
    it("should return formatted mention string", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      expect(thread.mentionUser("U456")).toBe("<@U456>");
    });

    it("should handle various user ID formats", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      expect(thread.mentionUser("UABC123")).toBe("<@UABC123>");
      expect(thread.mentionUser("bot-user-id")).toBe("<@bot-user-id>");
    });
  });

  describe("createSentMessageFromMessage", () => {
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

    it("should wrap a Message as a SentMessage with same fields", () => {
      const replyTo = createTestMessage("msg-0", "Original message");
      const msg = createTestMessage("msg-1", "Hello world", { replyTo });

      const sent = thread.createSentMessageFromMessage(msg);

      expect(sent.id).toBe("msg-1");
      expect(sent.text).toBe("Hello world");
      expect(sent.toMarkdown()).toBe("Hello world\n");
      expect(sent.threadId).toBe(msg.threadId);
      expect(sent.author).toBe(msg.author);
      expect(sent.metadata).toBe(msg.metadata);
      expect(sent.attachments).toBe(msg.attachments);
      expect(sent.replyTo).toBe(replyTo);
    });

    it("should provide edit capability", async () => {
      const msg = createTestMessage("msg-1", "Hello world");

      const sent = thread.createSentMessageFromMessage(msg);
      await sent.edit("Updated content");

      expect(mockAdapter.editMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        "Updated content"
      );
    });

    it("should provide delete capability", async () => {
      const msg = createTestMessage("msg-1", "Hello world");

      const sent = thread.createSentMessageFromMessage(msg);
      await sent.delete();

      expect(mockAdapter.deleteMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-1"
      );
    });

    it("should provide addReaction capability", async () => {
      const msg = createTestMessage("msg-1", "Hello world");

      const sent = thread.createSentMessageFromMessage(msg);
      await sent.addReaction("thumbsup");

      expect(mockAdapter.addReaction).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        "thumbsup"
      );
    });

    it("should provide removeReaction capability", async () => {
      const msg = createTestMessage("msg-1", "Hello world");

      const sent = thread.createSentMessageFromMessage(msg);
      await sent.removeReaction("thumbsup");

      expect(mockAdapter.removeReaction).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        "thumbsup"
      );
    });

    it("should preserve isMention from original message", () => {
      const msg = createTestMessage("msg-1", "Hello @bot", {
        isMention: true,
      });

      const sent = thread.createSentMessageFromMessage(msg);
      expect(sent.isMention).toBe(true);
    });

    it("should provide toJSON that delegates to the original message", () => {
      const msg = createTestMessage("msg-1", "Hello world");

      const sent = thread.createSentMessageFromMessage(msg);
      const json = sent.toJSON();

      expect(json._type).toBe("chat:Message");
      expect(json.id).toBe("msg-1");
      expect(json.text).toBe("Hello world");
    });
  });

  describe("Streaming with updateIntervalMs", () => {
    it("should use custom streamingUpdateIntervalMs from config", async () => {
      vi.useFakeTimers();
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      mockAdapter.stream = undefined;

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        streamingUpdateIntervalMs: 1000,
      });

      let chunkIndex = 0;
      const chunks = ["A", "B", "C"];
      const textStream: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (chunkIndex < chunks.length) {
                const value = chunks[chunkIndex++];
                return { value, done: false };
              }
              return { value: undefined, done: true };
            },
          };
        },
      };

      const postPromise = thread.post(textStream);

      // Let everything resolve
      await vi.advanceTimersByTimeAsync(5000);
      await postPromise;

      // Final text should be accumulated, wrapped as markdown
      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "ABC" }
      );

      vi.useRealTimers();
    });

    it("should default streamingUpdateIntervalMs to 500", async () => {
      vi.useFakeTimers();
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      mockAdapter.stream = undefined;

      // No streamingUpdateIntervalMs specified - should default to 500
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      let chunkIndex = 0;
      const chunks = ["X"];
      const textStream: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (chunkIndex < chunks.length) {
                const value = chunks[chunkIndex++];
                return { value, done: false };
              }
              return { value: undefined, done: true };
            },
          };
        },
      };

      const postPromise = thread.post(textStream);
      await vi.advanceTimersByTimeAsync(2000);
      await postPromise;

      expect(mockAdapter.editMessage).toHaveBeenLastCalledWith(
        "slack:C123:1234.5678",
        "msg-1",
        { markdown: "X" }
      );

      vi.useRealTimers();
    });

    it("should use custom placeholder text for fallback streaming", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      mockAdapter.stream = undefined;

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        fallbackStreamingPlaceholderText: "Loading...",
      });

      async function* textStream() {
        yield "Done";
      }

      await thread.post(textStream());

      // First post should use the custom placeholder
      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "Loading..."
      );
    });
  });

  describe("serialization", () => {
    it("should serialize to JSON", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        isDM: true,
      });

      const json = thread.toJSON();
      expect(json).toEqual({
        _type: "chat:Thread",
        id: "slack:C123:1234.5678",
        channelId: "C123",
        channelVisibility: "unknown",
        currentMessage: undefined,
        isDM: true,
        adapterName: "slack",
      });
    });

    it("should serialize with currentMessage", () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();
      const msg = createTestMessage("msg-1", "Current");

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        currentMessage: msg,
      });

      const json = thread.toJSON();
      expect(json.currentMessage).toBeDefined();
      expect(json.currentMessage?._type).toBe("chat:Message");
      expect(json.currentMessage?.text).toBe("Current");
    });

    it("should deserialize from JSON with explicit adapter", () => {
      const mockAdapter = createMockAdapter();

      const json = {
        _type: "chat:Thread" as const,
        id: "slack:C123:1234.5678",
        channelId: "C123",
        isDM: false,
        adapterName: "slack",
      };

      const thread = ThreadImpl.fromJSON(json, mockAdapter);

      expect(thread.id).toBe("slack:C123:1234.5678");
      expect(thread.channelId).toBe("C123");
      expect(thread.isDM).toBe(false);
      expect(thread.adapter).toBe(mockAdapter);
    });

    it("should deserialize with currentMessage", () => {
      const mockAdapter = createMockAdapter();
      const msg = createTestMessage("msg-1", "Serialized");
      const serializedMsg = msg.toJSON();

      const json = {
        _type: "chat:Thread" as const,
        id: "slack:C123:1234.5678",
        channelId: "C123",
        currentMessage: serializedMsg,
        isDM: false,
        adapterName: "slack",
      };

      const thread = ThreadImpl.fromJSON(json, mockAdapter);

      // The currentMessage is internal so we test via toJSON roundtrip
      const roundTripped = thread.toJSON();
      expect(roundTripped.currentMessage?.text).toBe("Serialized");
    });
  });

  describe("SentMessage.toJSON from post", () => {
    it("should serialize a sent message via toJSON", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      const result = await thread.post("Hello world");
      const json = result.toJSON();

      expect(json._type).toBe("chat:Message");
      expect(json.text).toBe("Hello world");
      expect(json.author.isBot).toBe(true);
      expect(json.author.isMe).toBe(true);
    });
  });

  describe("reply()", () => {
    let mockAdapter: Adapter;
    let mockState: ReturnType<typeof createMockState>;
    let thread: ThreadImpl;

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

    it("throws when the adapter does not support replies", async () => {
      await expect(thread.reply("original", "Hello")).rejects.toThrow(
        NotImplementedError
      );
    });

    it("delegates a message id and content to the adapter", async () => {
      mockAdapter.reply = vi.fn().mockResolvedValue({
        id: "reply-1",
        threadId: "slack:C123:1234.5678",
        raw: {},
      });

      const result = await thread.reply("original", { markdown: "Hello" });

      expect(mockAdapter.reply).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "original",
        { markdown: "Hello" }
      );
      expect(result.id).toBe("reply-1");
    });

    it("accepts a Message and preserves it on the result", async () => {
      mockAdapter.reply = vi.fn().mockResolvedValue({
        id: "reply-1",
        threadId: "slack:C123:1234.5678",
        raw: {},
      });
      const original = createTestMessage("original", "Question");

      const result = await thread.reply(original, "Answer");

      expect(mockAdapter.reply).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "original",
        "Answer"
      );
      expect(result.replyTo).toBe(original);
    });

    it("rejects a Message from another thread", async () => {
      mockAdapter.reply = vi.fn();
      const original = createTestMessage("original", "Question", {
        threadId: "slack:C999:9999.0000",
      });

      await expect(thread.reply(original, "Answer")).rejects.toThrow(
        "Cannot reply to a message from another thread"
      );
      expect(mockAdapter.reply).not.toHaveBeenCalled();
    });

    it("converts JSX cards before delegating", async () => {
      mockAdapter.reply = vi.fn().mockResolvedValue({
        id: "reply-1",
        threadId: "slack:C123:1234.5678",
        raw: {},
      });

      await thread.reply("original", Card({ title: "Answer" }));

      expect(mockAdapter.reply).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "original",
        expect.objectContaining({ type: "card", title: "Answer" })
      );
    });

    it("buffers streams into one markdown reply", async () => {
      mockAdapter.reply = vi.fn().mockResolvedValue({
        id: "reply-1",
        threadId: "slack:C123:1234.5678",
        raw: {},
      });
      const stream = (async function* () {
        yield "Hello ";
        yield "world";
      })();

      await thread.reply("original", stream);

      expect(mockAdapter.reply).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "original",
        { markdown: "Hello world" }
      );
    });

    it("falls back to a space when a stream produces no text", async () => {
      mockAdapter.reply = vi.fn().mockResolvedValue({
        id: "reply-1",
        threadId: "slack:C123:1234.5678",
        raw: {},
      });
      const stream = (async function* () {
        yield { type: "tool-call", toolName: "search" };
        yield { type: "finish-step" };
      })();

      await thread.reply("original", stream);

      expect(mockAdapter.reply).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "original",
        { markdown: " " }
      );
    });

    it("resolves a message id against messages the thread knows", async () => {
      mockAdapter.reply = vi.fn().mockResolvedValue({
        id: "reply-1",
        threadId: "slack:C123:1234.5678",
        raw: {},
      });
      const original = createTestMessage("original", "Question");
      thread.recentMessages = [original];

      const result = await thread.reply("original", "Answer");

      expect(result.replyTo).toBe(original);
    });

    it("leaves replyTo undefined for an unknown message id", async () => {
      mockAdapter.reply = vi.fn().mockResolvedValue({
        id: "reply-1",
        threadId: "slack:C123:1234.5678",
        raw: {},
      });

      const result = await thread.reply("not-in-memory", "Answer");

      expect(mockAdapter.reply).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "not-in-memory",
        "Answer"
      );
      expect(result.replyTo).toBeUndefined();
    });
  });

  describe("schedule()", () => {
    let mockAdapter: Adapter;
    let mockState: ReturnType<typeof createMockState>;
    let thread: ThreadImpl;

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

    // ---- Error handling: adapter without scheduling support ----

    it("should throw NotImplementedError when adapter has no scheduleMessage", async () => {
      await expect(
        thread.schedule("Hello", { postAt: futureDate })
      ).rejects.toThrow(NotImplementedError);
    });

    it("should include 'scheduling' as the feature in NotImplementedError", async () => {
      try {
        await thread.schedule("Hello", { postAt: futureDate });
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(NotImplementedError);
        expect((err as NotImplementedError).feature).toBe("scheduling");
      }
    });

    it("should include descriptive message in NotImplementedError", async () => {
      await expect(
        thread.schedule("Hello", { postAt: futureDate })
      ).rejects.toThrow("Scheduled messages are not supported by this adapter");
    });

    // ---- Basic delegation ----

    it("should delegate to adapter.scheduleMessage with correct threadId", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      await thread.schedule("Hello", { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "Hello",
        { postAt: futureDate }
      );
    });

    it("should return the ScheduledMessage from adapter", async () => {
      const expected = mockScheduleResult();
      mockAdapter.scheduleMessage = vi.fn().mockResolvedValue(expected);

      const result = await thread.schedule("Hello", { postAt: futureDate });

      expect(result).toBe(expected);
    });

    // ---- Different message formats ----

    it("should pass string messages through directly", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      await thread.schedule("Plain text", { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        expect.any(String),
        "Plain text",
        expect.any(Object)
      );
    });

    it("should pass raw message objects through", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const rawMsg = { raw: "raw text" };
      await thread.schedule(rawMsg, { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        expect.any(String),
        rawMsg,
        expect.any(Object)
      );
    });

    it("should pass markdown message objects through", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const mdMsg = { markdown: "**bold** text" };
      await thread.schedule(mdMsg, { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        expect.any(String),
        mdMsg,
        expect.any(Object)
      );
    });

    it("should pass AST message objects through", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const astMsg = {
        ast: { type: "root" as const, children: [] },
      };
      await thread.schedule(astMsg, { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        expect.any(String),
        astMsg,
        expect.any(Object)
      );
    });

    // ---- JSX / CardElement conversion ----

    it("should resolve a JSX Card and its children before scheduling", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const jsxCard = jsxs(Card, {
        title: "Reminder",
        subtitle: "Tomorrow",
        children: [jsx(Text, { children: "Bring notes" })],
      });
      await thread.schedule(jsxCard, { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        {
          type: "card",
          title: "Reminder",
          subtitle: "Tomorrow",
          children: [{ type: "text", content: "Bring notes" }],
        },
        { postAt: futureDate }
      );
    });

    // ---- postAt variations ----

    it("should pass the exact Date object to adapter", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const specificDate = new Date("2028-12-25T08:00:00Z");
      await thread.schedule("Merry Christmas!", { postAt: specificDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        expect.any(String),
        "Merry Christmas!",
        { postAt: specificDate }
      );
    });

    // ---- Adapter error propagation ----

    it("should propagate errors thrown by adapter.scheduleMessage", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockRejectedValue(new Error("Slack API error"));

      await expect(
        thread.schedule("Hello", { postAt: futureDate })
      ).rejects.toThrow("Slack API error");
    });

    it("should not call adapter.postMessage when scheduling", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      await thread.schedule("Hello", { postAt: futureDate });

      expect(mockAdapter.postMessage).not.toHaveBeenCalled();
    });

    // ---- Different thread IDs ----

    it("should use the thread's own ID for scheduling", async () => {
      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValue(mockScheduleResult());

      const otherThread = new ThreadImpl({
        id: "slack:C999:9999.0000",
        adapter: mockAdapter,
        channelId: "C999",
        stateAdapter: mockState,
      });

      await otherThread.schedule("Hello", { postAt: futureDate });

      expect(mockAdapter.scheduleMessage).toHaveBeenCalledWith(
        "slack:C999:9999.0000",
        "Hello",
        { postAt: futureDate }
      );
    });

    // ---- Multiple schedules ----

    it("should allow scheduling multiple messages on the same thread", async () => {
      const result1 = mockScheduleResult({ scheduledMessageId: "Q1" });
      const result2 = mockScheduleResult({ scheduledMessageId: "Q2" });
      const result3 = mockScheduleResult({ scheduledMessageId: "Q3" });

      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValueOnce(result1)
        .mockResolvedValueOnce(result2)
        .mockResolvedValueOnce(result3);

      const s1 = await thread.schedule("First", { postAt: futureDate });
      const s2 = await thread.schedule("Second", { postAt: futureDate });
      const s3 = await thread.schedule("Third", { postAt: futureDate });

      expect(s1.scheduledMessageId).toBe("Q1");
      expect(s2.scheduledMessageId).toBe("Q2");
      expect(s3.scheduledMessageId).toBe("Q3");
      expect(mockAdapter.scheduleMessage).toHaveBeenCalledTimes(3);
    });

    it("should cancel individual messages independently", async () => {
      const cancel1 = vi.fn().mockResolvedValue(undefined);
      const cancel2 = vi.fn().mockResolvedValue(undefined);

      mockAdapter.scheduleMessage = vi
        .fn()
        .mockResolvedValueOnce(
          mockScheduleResult({ scheduledMessageId: "Q1", cancel: cancel1 })
        )
        .mockResolvedValueOnce(
          mockScheduleResult({ scheduledMessageId: "Q2", cancel: cancel2 })
        );

      const s1 = await thread.schedule("First", { postAt: futureDate });
      await thread.schedule("Second", { postAt: futureDate });

      await s1.cancel();

      expect(cancel1).toHaveBeenCalledOnce();
      expect(cancel2).not.toHaveBeenCalled();
    });
  });

  describe("getParticipants", () => {
    it("should return unique non-bot authors from messages", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const msg1 = createTestMessage("1", "Hello", {
        author: {
          userId: "U1",
          userName: "alice",
          fullName: "Alice",
          isBot: false,
          isMe: false,
        },
      });
      const msg2 = createTestMessage("2", "Hi", {
        author: {
          userId: "U2",
          userName: "bob",
          fullName: "Bob",
          isBot: false,
          isMe: false,
        },
      });
      const msg3 = createTestMessage("3", "Hello again", {
        author: {
          userId: "U1",
          userName: "alice",
          fullName: "Alice",
          isBot: false,
          isMe: false,
        },
      });

      mockAdapter.fetchMessages = vi
        .fn()
        .mockResolvedValue({ messages: [msg1, msg2, msg3], nextCursor: null });

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      const participants = await thread.getParticipants();
      expect(participants).toHaveLength(2);
      expect(participants.map((p) => p.userId)).toEqual(
        expect.arrayContaining(["U1", "U2"])
      );
    });

    it("should exclude bot messages", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const humanMsg = createTestMessage("1", "Hello", {
        author: {
          userId: "U1",
          userName: "alice",
          fullName: "Alice",
          isBot: false,
          isMe: false,
        },
      });
      const selfBotMsg = createTestMessage("2", "Hi there!", {
        author: {
          userId: "B1",
          userName: "bot",
          fullName: "Bot",
          isBot: true,
          isMe: true,
        },
      });
      const thirdPartyBotMsg = createTestMessage("3", "Notification", {
        author: {
          userId: "B2",
          userName: "jira-bot",
          fullName: "Jira Bot",
          isBot: true,
          isMe: false,
        },
      });

      mockAdapter.fetchMessages = vi.fn().mockResolvedValue({
        messages: [humanMsg, selfBotMsg, thirdPartyBotMsg],
        nextCursor: null,
      });

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      const participants = await thread.getParticipants();
      expect(participants).toHaveLength(1);
      expect(participants[0].userId).toBe("U1");
    });

    it("should return empty array for thread with only bot messages", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      mockAdapter.fetchMessages = vi.fn().mockResolvedValue({
        messages: [
          createTestMessage("1", "Bot message", {
            author: {
              userId: "B1",
              userName: "bot",
              fullName: "Bot",
              isBot: true,
              isMe: true,
            },
          }),
        ],
        nextCursor: null,
      });

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
      });

      const participants = await thread.getParticipants();
      expect(participants).toHaveLength(0);
    });

    it("should include currentMessage author", async () => {
      const mockAdapter = createMockAdapter();
      const mockState = createMockState();

      const currentMsg = createTestMessage("1", "Hey bot", {
        author: {
          userId: "U1",
          userName: "alice",
          fullName: "Alice",
          isBot: false,
          isMe: false,
        },
      });

      mockAdapter.fetchMessages = vi
        .fn()
        .mockResolvedValue({ messages: [], nextCursor: null });

      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: mockAdapter,
        channelId: "C123",
        stateAdapter: mockState,
        currentMessage: currentMsg,
      });

      const participants = await thread.getParticipants();
      expect(participants).toHaveLength(1);
      expect(participants[0].userId).toBe("U1");
    });
  });

  describe("callbackUrl processing", () => {
    let thread: ThreadImpl;
    let mockAdapter: Adapter;
    let mockState: ReturnType<typeof createMockState>;

    function makeCardWithCallback(callbackUrl = "https://example.com/hook") {
      return Card({
        title: "Test",
        children: [
          Actions([Button({ id: "approve", label: "Approve", callbackUrl })]),
        ],
      });
    }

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

    it("should encode callbackUrl when posting a card", async () => {
      await thread.post(makeCardWithCallback("https://example.com/post-hook"));

      const postedCard = (mockAdapter.postMessage as ReturnType<typeof vi.fn>)
        .mock.calls[0][1];
      const button = postedCard.children[0].children[0];

      const { callbackToken } = decodeCallbackValue(button.value);
      expect(callbackToken).toBeDefined();
      expect(button.callbackUrl).toBeUndefined();

      const stored = await mockState.get<{
        scope: { id: string; type: string };
        url: string;
      }>(`chat:callback:${callbackToken}`);
      expect(stored?.url).toBe("https://example.com/post-hook");
      expect(stored?.scope).toEqual({
        id: "slack:C123:1234.5678",
        type: "thread",
      });
    });

    it("should encode callbackUrl when posting via postEphemeral with native support", async () => {
      const mockPostEphemeral = vi.fn().mockResolvedValue({
        id: "ephemeral-1",
        threadId: "slack:C123:1234.5678",
        usedFallback: false,
        raw: {},
      });
      mockAdapter.postEphemeral = mockPostEphemeral;

      await thread.postEphemeral(
        "U456",
        makeCardWithCallback("https://example.com/eph"),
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

      await thread.postEphemeral(
        "U456",
        makeCardWithCallback("https://example.com/dm"),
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
        id: "slack:DU456",
        type: "channel",
      });
    });

    it("should encode callbackUrl when scheduling a card", async () => {
      const futureDate = new Date("2030-01-01T00:00:00Z");
      mockAdapter.scheduleMessage = vi.fn().mockResolvedValue({
        scheduledMessageId: "Q1",
        channelId: "C123",
        postAt: futureDate,
        raw: {},
        cancel: vi.fn().mockResolvedValue(undefined),
      });

      await thread.schedule(makeCardWithCallback("https://example.com/sched"), {
        postAt: futureDate,
      });

      const sentCard = (mockAdapter.scheduleMessage as ReturnType<typeof vi.fn>)
        .mock.calls[0][1];
      const button = sentCard.children[0].children[0];
      const { callbackToken } = decodeCallbackValue(button.value);

      expect(callbackToken).toBeDefined();
      const stored = await mockState.get<{ url: string }>(
        `chat:callback:${callbackToken}`
      );
      expect(stored?.url).toBe("https://example.com/sched");
    });

    it("should encode callbackUrl when editing a sent message with a card", async () => {
      const sent = await thread.post("Hello");

      await sent.edit(makeCardWithCallback("https://example.com/edit"));

      const editArgs = (mockAdapter.editMessage as ReturnType<typeof vi.fn>)
        .mock.calls[0];
      const editedCard = editArgs[2];
      const button = editedCard.children[0].children[0];
      const { callbackToken } = decodeCallbackValue(button.value);

      expect(callbackToken).toBeDefined();
      const stored = await mockState.get<{ url: string }>(
        `chat:callback:${callbackToken}`
      );
      expect(stored?.url).toBe("https://example.com/edit");
    });

    it("should pass plain string posts through unchanged", async () => {
      await thread.post("Just text");

      expect(mockAdapter.postMessage).toHaveBeenCalledWith(
        "slack:C123:1234.5678",
        "Just text"
      );
      expect(mockState.set).not.toHaveBeenCalledWith(
        expect.stringContaining("chat:callback:"),
        expect.anything(),
        expect.anything()
      );
    });

    it("should leave cards without callback buttons untouched", async () => {
      const card = Card({
        title: "Plain",
        children: [Actions([Button({ id: "ok", label: "OK", value: "keep" })])],
      });
      await thread.post(card);

      const postedCard = (mockAdapter.postMessage as ReturnType<typeof vi.fn>)
        .mock.calls[0][1];
      // No state writes for callback storage
      const setCalls = (mockState.set as ReturnType<typeof vi.fn>).mock.calls;
      expect(
        setCalls.some(
          ([key]) => typeof key === "string" && key.startsWith("chat:callback:")
        )
      ).toBe(false);
      expect(postedCard.children[0].children[0].value).toBe("keep");
    });
  });

  describe("Workflow VM compatibility", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    it("loads and constructs without a global AbortController", async () => {
      vi.stubGlobal("AbortController", undefined);
      vi.resetModules();

      const { ThreadImpl: IsolatedThreadImpl } = await import("./thread");
      const thread = new IsolatedThreadImpl({
        id: "slack:C123:1234.5678",
        adapterName: "slack",
        channelId: "slack:C123",
      });

      expect(thread.signal.aborted).toBe(false);
      expect(() => thread.signal.throwIfAborted()).not.toThrow();
    });

    it("defaults to a real never-aborted AbortSignal when available", () => {
      const thread = new ThreadImpl({
        id: "slack:C123:1234.5678",
        adapter: createMockAdapter(),
        channelId: "slack:C123",
        stateAdapter: createMockState(),
      });

      expect(thread.signal).toBeInstanceOf(AbortSignal);
      expect(thread.signal.aborted).toBe(false);
    });
  });
});
