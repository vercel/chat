import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AuthenticationError, ValidationError } from "@chat-adapter/shared";
import {
  createMockChatInstance,
  createMockLogger,
  createMockState,
  inboundMarkdownContract,
  markdownFallbackCases,
  threadIdContract,
} from "@chat-adapter/tests";
import type { IStreamer } from "@microsoft/teams.apps";
import {
  Actions,
  type AdapterPostableMessage,
  Button,
  Card,
  CardText,
  Chat,
  type ChatInstance,
  ConsoleLogger,
  DEFAULT_MAX_INCOMING_PARSE_LENGTH,
  Field,
  Fields,
  getEmoji,
  type Logger,
  type Message,
  paragraph,
  root,
  text,
} from "chat";
import { createChatTools } from "chat/ai";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import channelMention from "../fixtures/channel-mention.json";
import {
  createTeamsAttachment,
  type TeamsActivityAttachment,
} from "./attachments";
import { cardToAdaptiveCard } from "./cards";
import {
  createTeamsAdapter,
  TeamsAdapter,
  type TeamsPostableMessage,
  type TeamsThreadId,
} from "./index";
import { TeamsFormatConverter } from "./markdown";
import {
  MAX_SEARCH_RESULTS,
  SEARCH_CONTEXT_MAX_TRACKED,
  SEARCH_CONTEXT_REFRESH_INTERVAL_MS,
  SEARCH_INVOKE_TIMEOUT_MS,
} from "./search";
import {
  appId,
  StreamTestAdapter,
  sampleQueryLinkInvoke,
  sampleSearchInvoke,
  TestTeamsAdapter,
} from "./test-utils";
import { LINK_UNFURL_TIMEOUT_MS } from "./unfurl";

const WHITESPACE_START_PATTERN = /^\s/;
const WHITESPACE_END_PATTERN = /\s$/;

class MockTeamsError extends Error {
  statusCode?: number;
  retryAfter?: number;
  innerHttpError?: { statusCode?: number };
  constructor(props: {
    statusCode?: number;
    message?: string;
    retryAfter?: number;
    innerHttpError?: { statusCode?: number };
  }) {
    super(props.message ?? "Mock error");
    this.statusCode = props.statusCode;
    this.retryAfter = props.retryAfter;
    this.innerHttpError = props.innerHttpError;
  }
}

const logger = new ConsoleLogger("error");
const TEST_SERVICE_URL = "https://smba.trafficmanager.net/teams/";

async function streamInDM(options: {
  aiGenerated?: boolean;
  feedbackButtons?: boolean;
}) {
  const adapter = new StreamTestAdapter({ appId, appPassword: "test", logger });
  const bot = new Chat({
    userName: "test",
    adapters: { teams: adapter },
    state: createMockState(),
    logger,
  });
  vi.spyOn(adapter, "getUser").mockResolvedValue(null);
  bot.onDirectMessage(async (thread) => {
    await adapter.stream(
      thread.id,
      (async function* () {
        yield "Usage ";
        yield "rose.";
      })(),
      options
    );
  });
  await bot.initialize();
  await adapter.receiveDM("test");
  return adapter.emit;
}

class AttachmentTestAdapter extends TeamsAdapter {
  createTestAttachment(
    attachment: TeamsActivityAttachment,
    serviceUrl?: string
  ) {
    return this.createAttachment(attachment, serviceUrl);
  }
}

function createAttachmentTestAdapter(): AttachmentTestAdapter {
  return new AttachmentTestAdapter({
    appId: "test-app",
    appPassword: "test",
    logger,
  });
}

function setAuthenticatedAttachmentGet(
  adapter: TeamsAdapter,
  get: ReturnType<typeof vi.fn>
): void {
  const app = (
    adapter as unknown as {
      app: {
        api: {
          http: { get: typeof get };
        };
      };
    }
  ).app;
  app.api.http.get = get;
}

// encodeThreadId/decodeThreadId/isDM are pure — a minimally configured adapter
// suffices for the shared thread-id contract (no init/network needed).
const contractAdapter = createTeamsAdapter({
  appId: "test",
  appPassword: "test",
  logger,
});

threadIdContract<TeamsThreadId>({
  name: "teams",
  encode: (d) => contractAdapter.encodeThreadId(d),
  decode: (id) => contractAdapter.decodeThreadId(id),
  cases: [
    {
      decoded: {
        conversationId: "19:abc123@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      },
      encoded:
        "teams:MTk6YWJjMTIzQHRocmVhZC50YWN2Mg:aHR0cHM6Ly9zbWJhLnRyYWZmaWNtYW5hZ2VyLm5ldC90ZWFtcy8",
    },
    {
      // Channel thread carrying a ;messageid= suffix (threaded reply root).
      decoded: {
        conversationId:
          "19:d441d38c655c47a085215b2726e76927@thread.tacv2;messageid=1767297849909",
        serviceUrl: "https://smba.trafficmanager.net/amer/",
      },
      encoded:
        "teams:MTk6ZDQ0MWQzOGM2NTVjNDdhMDg1MjE1YjI3MjZlNzY5MjdAdGhyZWFkLnRhY3YyO21lc3NhZ2VpZD0xNzY3Mjk3ODQ5OTA5:aHR0cHM6Ly9zbWJhLnRyYWZmaWNtYW5hZ2VyLm5ldC9hbWVyLw",
    },
    {
      // DM conversation (non-19: prefix).
      decoded: {
        conversationId: "a]8:orgid:user-id-here",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      },
      encoded:
        "teams:YV04Om9yZ2lkOnVzZXItaWQtaGVyZQ:aHR0cHM6Ly9zbWJhLnRyYWZmaWNtYW5hZ2VyLm5ldC90ZWFtcy8",
    },
    {
      // Special characters in both segments survive base64url round-trip.
      decoded: {
        conversationId:
          "19:meeting_MDE4OWI4N2UtNzEzNC00ZGE2LTkxMGEtNDM3@thread.v2",
        serviceUrl:
          "https://smba.trafficmanager.net/amer/?special=chars&foo=bar",
      },
      encoded:
        "teams:MTk6bWVldGluZ19NREU0T1dJNE4yVXROekV6TkMwMFpHRTJMVGt4TUdFdE5ETTNAdGhyZWFkLnYy:aHR0cHM6Ly9zbWJhLnRyYWZmaWNtYW5hZ2VyLm5ldC9hbWVyLz9zcGVjaWFsPWNoYXJzJmZvbz1iYXI",
    },
  ],
  invalidIds: [
    ["invalid", ValidationError],
    ["slack:abc:def", ValidationError],
    ["teams", ValidationError],
  ],
  isDM: {
    fn: (id) => contractAdapter.isDM(id),
    dmThreadId: contractAdapter.encodeThreadId({
      conversationId: "a]8:orgid:user-id-here",
      conversationType: "personal",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    }),
    nonDmThreadId: contractAdapter.encodeThreadId({
      conversationId: "a:group-chat-id",
      conversationType: "groupChat",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    }),
  },
});

describe("Teams conversation type routing", () => {
  it.each([
    ["19:opaque", "channel"],
    ["19:channel@thread.skype", "channel"],
    ["19:channel@thread.skype;messageid=1767297849909", "channel"],
    ["19:group@thread.tacv2", "groupChat"],
    ["19:group@thread.tacv2;messageid=1767297849909", "groupChat"],
  ] as const)("preserves the explicit type of %s", (conversationId, conversationType) => {
    const target = {
      conversationId,
      conversationType,
      serviceUrl: TEST_SERVICE_URL,
    };
    const encoded = contractAdapter.encodeThreadId(target);

    expect(contractAdapter.decodeThreadId(encoded)).toEqual(target);
    expect(contractAdapter.isDM(encoded)).toBe(false);
  });

  it.each([
    ["19:channel@thread.tacv2;messageid=1767297849909", "channel"],
    ["19:group@thread.v2", "groupChat"],
  ] as const)("keeps the legacy ID for %s", (conversationId, conversationType) => {
    const target = { conversationId, serviceUrl: TEST_SERVICE_URL };

    expect(
      contractAdapter.encodeThreadId({ ...target, conversationType })
    ).toBe(contractAdapter.encodeThreadId(target));
  });

  it("keeps the legacy ID when the conversation type agrees with its prefix", () => {
    const personal = contractAdapter.encodeThreadId({
      conversationId: "a:personal-conversation",
      conversationType: "personal",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    });
    const legacyPersonal = contractAdapter.encodeThreadId({
      conversationId: "a:personal-conversation",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    });
    const channel = contractAdapter.encodeThreadId({
      conversationId: "19:channel@thread.tacv2",
      conversationType: "channel",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    });
    const legacyChannel = contractAdapter.encodeThreadId({
      conversationId: "19:channel@thread.tacv2",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    });

    expect(personal).toBe(legacyPersonal);
    expect(channel).toBe(legacyChannel);
  });

  it("falls back to isGroup when conversationType is missing", () => {
    const groupMessage = contractAdapter.parseMessage({
      conversation: { id: "a:group-chat-id", isGroup: true },
      from: { id: "user-1", name: "Alice" },
      id: "group-message",
      serviceUrl: TEST_SERVICE_URL,
      text: "hello",
      type: "message",
    });
    const channelMessage = contractAdapter.parseMessage({
      channelData: { team: { id: "team-id" } },
      conversation: { id: "a:channel-id", isGroup: true },
      from: { id: "user-1", name: "Alice" },
      id: "channel-message",
      serviceUrl: TEST_SERVICE_URL,
      text: "hello",
      type: "message",
    });
    const personalMessage = contractAdapter.parseMessage({
      conversation: { id: "19:personal-id", isGroup: false },
      from: { id: "user-1", name: "Alice" },
      id: "personal-message",
      serviceUrl: TEST_SERVICE_URL,
      text: "hello",
      type: "message",
    });

    expect(contractAdapter.decodeThreadId(groupMessage.threadId)).toMatchObject(
      {
        conversationType: "groupChat",
      }
    );
    expect(contractAdapter.isDM(groupMessage.threadId)).toBe(false);
    expect(
      contractAdapter.decodeThreadId(channelMessage.threadId)
    ).toMatchObject({
      conversationType: "channel",
    });
    expect(contractAdapter.isDM(channelMessage.threadId)).toBe(false);
    expect(
      contractAdapter.decodeThreadId(personalMessage.threadId)
    ).toMatchObject({
      conversationType: "personal",
    });
    expect(contractAdapter.isDM(personalMessage.threadId)).toBe(true);
  });

  it("prefers an explicit conversationType over isGroup", () => {
    const message = contractAdapter.parseMessage({
      conversation: {
        conversationType: "personal",
        id: "19:personal-id",
        isGroup: true,
      },
      from: { id: "user-1", name: "Alice" },
      id: "personal-message",
      serviceUrl: TEST_SERVICE_URL,
      text: "hello",
      type: "message",
    });

    expect(contractAdapter.isDM(message.threadId)).toBe(true);
  });
});

describe("ESM compatibility", () => {
  it(
    "all subpath imports resolve in Node.js ESM (no bare directory imports)",
    {
      timeout: 30_000,
    },
    () => {
      const source = readFileSync(
        resolve(import.meta.dirname, "index.ts"),
        "utf-8"
      );
      const pkgDir = resolve(import.meta.dirname, "..");

      // Extract non-relative, non-type-only import specifiers with subpaths
      const importRegex = /from\s+["']([^"'.][^"']*)["']/g;
      const specifiers = new Set<string>();
      for (const [, specifier] of source.matchAll(importRegex)) {
        specifiers.add(specifier);
      }

      for (const specifier of specifiers) {
        // Spawn a real Node.js ESM process — vitest uses esbuild which
        // tolerates bare directory imports, but Node.js ESM does not.
        const script = `await import(${JSON.stringify(specifier)})`;
        try {
          execSync(`node --input-type=module -e ${JSON.stringify(script)}`, {
            cwd: pkgDir,
            stdio: "pipe",
          });
        } catch (error: unknown) {
          const stderr =
            error instanceof Error && "stderr" in error
              ? String((error as { stderr: Buffer }).stderr)
              : "";
          throw new Error(
            `Import "${specifier}" fails in Node.js ESM.\n` +
              "Bare directory imports need an explicit /index.js suffix.\n" +
              stderr
          );
        }
      }
    }
  );
});

describe("TeamsAdapter", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (
        key.startsWith("TEAMS_") ||
        key === "CLIENT_ID" ||
        key === "CLIENT_SECRET" ||
        key === "TENANT_ID" ||
        key === "TEAMS_APP_ID" ||
        key === "TEAMS_APP_PASSWORD" ||
        key === "TEAMS_APP_TENANT_ID"
      ) {
        delete process.env[key];
      }
    }
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.unstubAllGlobals();
  });

  it("should create an adapter instance", () => {
    const adapter = createTeamsAdapter({
      appId: "test-app-id",
      appPassword: "test-password",
      logger,
    });
    expect(adapter).toBeInstanceOf(TeamsAdapter);
    expect(adapter.name).toBe("teams");
  });

  // ==========================================================================
  // Constructor / Initialization Tests
  // ==========================================================================

  describe("constructor", () => {
    it("should set default userName to 'bot'", () => {
      const adapter = createTeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });
      expect(adapter.userName).toBe("bot");
    });

    it("should use provided userName", () => {
      const adapter = createTeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
        userName: "mybot",
      });
      expect(adapter.userName).toBe("mybot");
    });

    it("should accept appTenantId config", () => {
      expect(
        () =>
          new TeamsAdapter({
            appId: "test",
            appPassword: "test",
            logger,
            appTenantId: "some-tenant-id",
          })
      ).not.toThrow();
    });
  });

  it("preserves the empty dialog response when an action rejects", async () => {
    class DialogAdapter extends TeamsAdapter {
      open(chat: ChatInstance) {
        this.chat = chat;
        return this.handleDialogOpen({
          activity: {
            type: "invoke",
            name: "task/fetch",
            id: "activity",
            serviceUrl: TEST_SERVICE_URL,
            from: { id: "user", name: "User" },
            conversation: { id: "conversation", conversationType: "personal" },
            value: { data: { actionId: "review" } },
          },
        } as Parameters<typeof this.handleDialogOpen>[0]);
      }
    }
    const adapter = new DialogAdapter({
      appId: "test-app",
      appPassword: "test",
      logger,
    });
    const chat = createMockChatInstance({
      overrides: {
        processAction: vi.fn().mockRejectedValue(new Error("Admission failed")),
      },
    });
    await expect(adapter.open(chat)).resolves.toBeUndefined();
  });

  describe("streaming", () => {
    class StreamingTestAdapter extends TeamsAdapter {
      streamNatively(
        textStream: AsyncIterable<string>,
        stream: IStreamer,
        placeholderText?: string | null
      ) {
        return this.streamViaEmit(
          "teams:dm",
          textStream,
          stream,
          placeholderText
        );
      }
    }

    let adapter: StreamingTestAdapter;

    beforeEach(() => {
      adapter = new StreamingTestAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });
    });

    const textStream = async function* (chunks: string[]) {
      yield* chunks;
    };

    const createStreamer = () => {
      let onChunk: ((activity: { id: string }) => void) | undefined;
      return {
        canceled: false,
        close: vi.fn(),
        emit: vi.fn(() => onChunk?.({ id: "answer-id" })),
        events: {
          once: vi.fn((_event, listener) => {
            onChunk = listener;
          }),
        },
        update: vi.fn(),
      } as unknown as IStreamer;
    };

    it("uses core fallback for an explicit group-chat placeholder", async () => {
      let consumed = false;
      const source = {
        async *[Symbol.asyncIterator]() {
          consumed = true;
          yield "Done";
        },
      };

      const result = await adapter.stream("teams:group", source, {
        fallbackStreamingPlaceholderText: "Working...",
      });

      expect(result).toBeNull();
      expect(consumed).toBe(false);
    });

    it.each([
      undefined,
      null,
    ])("preserves buffered group-chat streaming for placeholder %s", async (placeholderText) => {
      const postMessage = vi.spyOn(adapter, "postMessage").mockResolvedValue({
        id: "answer-id",
        threadId: "teams:group",
        raw: {},
      });

      const result = await adapter.stream(
        "teams:group",
        textStream(["Do", "ne"]),
        placeholderText === undefined
          ? undefined
          : { fallbackStreamingPlaceholderText: placeholderText }
      );

      expect(postMessage).toHaveBeenCalledOnce();
      expect(postMessage).toHaveBeenCalledWith("teams:group", {
        markdown: "Done",
      });
      expect(result?.id).toBe("answer-id");
    });

    it("sends an explicit placeholder as native status before the first chunk", async () => {
      const stream = createStreamer();

      const result = await adapter.streamNatively(
        textStream(["Do", "ne"]),
        stream,
        "Working..."
      );

      expect(stream.update).toHaveBeenCalledWith("Working...");
      expect(vi.mocked(stream.update).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(stream.emit).mock.invocationCallOrder[0] ?? 0
      );
      expect(stream.emit).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ id: "answer-id", threadId: "teams:dm" });
    });
  });

  // ==========================================================================
  // Constructor env var resolution
  // ==========================================================================

  describe("constructor env var resolution", () => {
    it("should resolve appId from TEAMS_APP_ID env var", () => {
      process.env.TEAMS_APP_ID = "env-app-id";
      process.env.TEAMS_APP_PASSWORD = "env-password";
      const adapter = new TeamsAdapter();
      expect(adapter).toBeInstanceOf(TeamsAdapter);
    });

    it("should resolve appPassword from TEAMS_APP_PASSWORD env var", () => {
      process.env.TEAMS_APP_PASSWORD = "env-password";
      const adapter = new TeamsAdapter({ appId: "test" });
      expect(adapter).toBeInstanceOf(TeamsAdapter);
    });

    it("should resolve appTenantId from TEAMS_APP_TENANT_ID env var", () => {
      process.env.TEAMS_APP_TENANT_ID = "env-tenant";
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
      });
      expect(adapter).toBeInstanceOf(TeamsAdapter);
    });

    it("should prefer config values over env vars", () => {
      process.env.TEAMS_APP_ID = "env-app-id";
      const adapter = new TeamsAdapter({
        appId: "config-app-id",
        appPassword: "test",
      });
      expect(adapter.botUserId).toBe("28:config-app-id");
    });

    it("should resolve apiUrl from TEAMS_API_URL env var", () => {
      process.env.TEAMS_APP_ID = "env-app-id";
      process.env.TEAMS_APP_PASSWORD = "env-password";
      process.env.TEAMS_API_URL = "https://custom-teams.example.com";
      const adapter = new TeamsAdapter();
      expect(adapter).toBeInstanceOf(TeamsAdapter);
    });

    it("should accept apiUrl config", () => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        apiUrl: "https://custom-teams.example.com",
        logger,
      });
      expect(adapter).toBeInstanceOf(TeamsAdapter);
    });
  });

  // ==========================================================================
  // createTeamsAdapter Factory Tests
  // ==========================================================================

  describe("createTeamsAdapter factory", () => {
    it("should create adapter with federated auth", () => {
      const adapter = createTeamsAdapter({
        appId: "test",
        federated: { clientId: "managed-identity-client-id" },
        logger,
      });
      expect(adapter).toBeInstanceOf(TeamsAdapter);
    });

    it("should create adapter with a custom token factory", () => {
      const adapter = createTeamsAdapter({
        appId: "test",
        appTenantId: "test-tenant",
        token: async () => "custom-access-token",
        logger,
      });
      expect(adapter).toBeInstanceOf(TeamsAdapter);
    });
  });

  // ==========================================================================
  // isMessageFromSelf Tests (via parseMessage)
  // ==========================================================================

  describe("isMessageFromSelf (via parseMessage)", () => {
    it("should detect exact match of appId", () => {
      const adapter = createTeamsAdapter({
        appId: "abc123-def456",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-1",
        text: "Hello",
        from: { id: "abc123-def456", name: "Bot" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const message = adapter.parseMessage(activity);
      expect(message.author.isMe).toBe(true);
    });

    it("should detect Teams-prefixed bot ID (28:appId)", () => {
      const adapter = createTeamsAdapter({
        appId: "abc123-def456",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-2",
        text: "Hello",
        from: { id: "28:abc123-def456", name: "Bot" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const message = adapter.parseMessage(activity);
      expect(message.author.isMe).toBe(true);
    });

    it("should not detect unrelated user as self", () => {
      const adapter = createTeamsAdapter({
        appId: "abc123-def456",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-3",
        text: "Hello",
        from: { id: "user-xyz", name: "User" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const message = adapter.parseMessage(activity);
      expect(message.author.isMe).toBe(false);
    });

    it("should return false when from.id is undefined", () => {
      const adapter = createTeamsAdapter({
        appId: "abc123",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-4",
        text: "Hello",
        from: { name: "Unknown" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const message = adapter.parseMessage(activity);
      expect(message.author.isMe).toBe(false);
    });
  });

  // ==========================================================================
  // parseMessage / parseTeamsMessage Tests
  // ==========================================================================

  describe("parseMessage", () => {
    it("should parse basic text message", () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-100",
        text: "Hello world",
        from: { id: "user-1", name: "Alice", role: "user" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
        timestamp: "2024-01-01T00:00:00.000Z",
      };

      const message = adapter.parseMessage(activity);
      expect(message.id).toBe("msg-100");
      expect(message.text).toContain("Hello world");
      expect(message.author.userId).toBe("user-1");
      expect(message.author.userName).toBe("Alice");
      expect(message.author.isMe).toBe(false);
    });

    it.each([
      { id: "other-bot", role: "bot", isBot: true, isMe: false },
      { id: "other-bot", role: "Bot", isBot: true, isMe: false },
      { id: "28:other-bot", isBot: true, isMe: false },
      { id: "28:test-app", isBot: true, isMe: true },
      { id: "test-app", isBot: true, isMe: true },
      { id: "29:human", role: "user", isBot: false, isMe: false },
      { id: "29:human", isBot: false, isMe: false },
    ])("classifies sender $id with role $role", ({ id, role, isBot, isMe }) => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });
      const message = adapter.parseMessage({
        type: "message",
        id: "reply-100",
        text: "Reply in a subscribed thread",
        from: { id, name: "Sender", role },
        conversation: { id: "19:channel@thread.tacv2;messageid=root-100" },
        serviceUrl: TEST_SERVICE_URL,
      });

      expect(message.author.isBot).toBe(isBot);
      expect(message.author.isMe).toBe(isMe);
    });

    it("should handle missing text gracefully", () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-102",
        from: { id: "user-1", name: "Alice" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const message = adapter.parseMessage(activity);
      expect(message.text).toBe("");
    });

    it("should handle missing from fields gracefully", () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-103",
        text: "test",
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const message = adapter.parseMessage(activity);
      expect(message.author.userId).toBe("unknown");
      expect(message.author.userName).toBe("unknown");
    });

    it("should filter out adaptive card attachments", () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-104",
        text: "test",
        from: { id: "user-1", name: "Alice" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: {},
          },
          {
            contentType: "image/png",
            contentUrl: "https://example.com/image.png",
            name: "screenshot.png",
          },
        ],
      };

      const message = adapter.parseMessage(activity);
      expect(message.attachments).toHaveLength(1);
      expect(message.attachments[0].type).toBe("image");
      expect(message.attachments[0].name).toBe("screenshot.png");
    });

    it("should filter out text/html attachments without contentUrl", () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-105",
        text: "test",
        from: { id: "user-1", name: "Alice" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
        attachments: [
          {
            contentType: "text/html",
            content: "<p>Formatted version</p>",
          },
        ],
      };

      const message = adapter.parseMessage(activity);
      expect(message.attachments).toHaveLength(0);
    });

    it("should classify attachment types by contentType", () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-106",
        text: "test",
        from: { id: "user-1", name: "Alice" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
        attachments: [
          {
            contentType: "image/jpeg",
            contentUrl: "https://example.com/photo.jpg",
            name: "photo.jpg",
          },
          {
            contentType: "video/mp4",
            contentUrl: "https://example.com/video.mp4",
            name: "video.mp4",
          },
          {
            contentType: "audio/mpeg",
            contentUrl: "https://example.com/audio.mp3",
            name: "audio.mp3",
          },
          {
            contentType: "application/pdf",
            contentUrl: "https://example.com/doc.pdf",
            name: "doc.pdf",
          },
        ],
      };

      const message = adapter.parseMessage(activity);
      expect(message.attachments).toHaveLength(4);
      expect(message.attachments[0].type).toBe("image");
      expect(message.attachments[1].type).toBe("video");
      expect(message.attachments[2].type).toBe("audio");
      expect(message.attachments[3].type).toBe("file");
    });

    it("authenticates trusted inline attachment downloads", async () => {
      const adapter = createAttachmentTestAdapter();
      const authenticatedGet = vi.fn(async () => ({
        data: new TextEncoder().encode("protected image").buffer,
      }));
      setAuthenticatedAttachmentGet(adapter, authenticatedGet);
      const anonymousFetch = vi.fn();
      vi.stubGlobal("fetch", anonymousFetch);
      const url =
        "https://smba.trafficmanager.net/teams/v3/attachments/image/views/original";

      const attachment = adapter.createTestAttachment(
        {
          contentType: "image/png",
          contentUrl: url,
          name: "screenshot.png",
        },
        TEST_SERVICE_URL
      );

      expect(attachment.fetchMetadata).toEqual({
        url,
        auth: "bot",
        connectorOrigin: "https://smba.trafficmanager.net",
      });
      await expect(attachment.fetchData?.()).resolves.toEqual(
        Buffer.from("protected image")
      );
      expect(authenticatedGet).toHaveBeenCalledWith(url, {
        maxRedirects: 0,
        responseType: "arraybuffer",
      });
      expect(anonymousFetch).not.toHaveBeenCalled();
    });

    it("rejects internal file download URLs from activities", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });
      const anonymousFetch = vi.fn(async () => new Response("private data"));
      vi.stubGlobal("fetch", anonymousFetch);
      const url = "http://169.254.169.254/latest/meta-data";
      const activity = {
        type: "message",
        id: "msg-107",
        text: "file",
        from: { id: "user-1", name: "Alice" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: TEST_SERVICE_URL,
        attachments: [
          {
            contentType: "application/vnd.microsoft.teams.file.download.info",
            content: {
              downloadUrl: url,
              fileType: ".txt",
            },
            name: "file.txt",
          },
        ],
      };

      const message = adapter.parseMessage(activity);
      await expect(message.attachments[0].fetchData?.()).rejects.toThrow(
        "Refusing to fetch an internal attachment URL"
      );
      expect(anonymousFetch).not.toHaveBeenCalled();
    });

    it("preserves anonymous fetch overrides during rehydration", async () => {
      const overriddenFetch = vi.fn(async () => Buffer.from("overridden"));

      class CustomTeamsAdapter extends TeamsAdapter {
        protected override createFetchDataFn(
          url: string
        ): () => Promise<Buffer> {
          expect(url).toBe("https://files.example.com/report.pdf");
          return overriddenFetch;
        }
      }

      const adapter = new CustomTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });
      const attachment = adapter.rehydrateAttachment({
        type: "file",
        url: "https://files.example.com/report.pdf",
        fetchMetadata: { url: "https://files.example.com/report.pdf" },
      });

      await expect(attachment.fetchData?.()).resolves.toEqual(
        Buffer.from("overridden")
      );
      expect(overriddenFetch).toHaveBeenCalledOnce();
    });

    it("should set metadata.edited to false for new messages", () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-107",
        text: "test",
        from: { id: "user-1", name: "Alice" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
        timestamp: "2024-06-01T12:00:00Z",
      };

      const message = adapter.parseMessage(activity);
      expect(message.metadata.edited).toBe(false);
      expect(message.metadata.dateSent).toEqual(
        new Date("2024-06-01T12:00:00Z")
      );
    });
  });

  // ==========================================================================
  // normalizeMentions Tests (via parseMessage)
  // ==========================================================================

  describe("normalizeMentions (via parseMessage)", () => {
    it("should trim whitespace from text", () => {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });

      const activity = {
        type: "message",
        id: "msg-200",
        text: "  Hello world  ",
        from: { id: "user-1", name: "Alice" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const message = adapter.parseMessage(activity);
      expect(message.text).not.toMatch(WHITESPACE_START_PATTERN);
      expect(message.text).not.toMatch(WHITESPACE_END_PATTERN);
    });
  });

  // ==========================================================================
  // Inbound markdown parsing (via parseMessage)
  // ==========================================================================

  describe("inbound markdown parsing (via parseMessage)", () => {
    function parse(body: string) {
      const adapter = createTeamsAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });
      return adapter.parseMessage({
        type: "message",
        id: "msg-300",
        text: body,
        from: { id: "user-1", name: "Alice" },
        conversation: { id: "19:abc@thread.tacv2" },
        serviceUrl: TEST_SERVICE_URL,
      });
    }

    inboundMarkdownContract({
      name: "teams",
      converter: TeamsFormatConverter.prototype,
      maxLength: DEFAULT_MAX_INCOMING_PARSE_LENGTH,
      receive: parse,
    });

    it.each([
      markdownFallbackCases.emphasis,
      markdownFallbackCases.blockquotes,
    ])("should keep a message with %s verbatim", (_case, value) => {
      const message = parse(value);

      expect(message).toBeMarkdownFallback(value);
    });
  });

  // ==========================================================================
  // Inbound markdown budget (via handleWebhook)
  // ==========================================================================

  describe("inbound markdown budget (via handleWebhook)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function receive(body: string) {
      const adapter = new TestTeamsAdapter({
        appId,
        appPassword: "test",
        logger,
      });
      adapter.allowUnauthenticatedWebhooks();
      vi.spyOn(adapter, "getUser").mockResolvedValue(null);
      const chat = createMockChatInstance();
      await adapter.initialize(chat);
      const toAst = vi.spyOn(TeamsFormatConverter.prototype, "toAst");
      try {
        await adapter.handleWebhook(
          new Request("https://example.com/api/webhooks/teams", {
            method: "POST",
            body: JSON.stringify({
              type: "message",
              id: "msg-400",
              channelId: "msteams",
              serviceUrl: TEST_SERVICE_URL,
              text: body,
              from: { id: "29:user-1", name: "Alice" },
              recipient: { id: `28:${appId}` },
              conversation: {
                id: "19:abc@thread.tacv2",
                conversationType: "channel",
                isGroup: true,
              },
            }),
            headers: { "content-type": "application/json" },
          })
        );
        const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2] as
          | Message
          | undefined;
        return { message, parsed: toAst.mock.calls.length > 0 };
      } finally {
        toAst.mockRestore();
      }
    }

    it.each([
      [
        "a blockquote marker followed by list markers",
        `&gt;${"- ".repeat(8000)}a`,
      ],
      ["repeated blockquote and list markers", "&gt;- ".repeat(2700)],
      [
        "a blockquote marker followed by ordered list markers",
        `&gt;${"1. ".repeat(3000)}`,
      ],
    ])("should check the budget after decoding entities: %s", async (_case, body) => {
      const expected = body.replaceAll("&gt;", ">").trim();
      const { message, parsed } = await receive(body);

      expect(message?.text).toBe(expected);
      expect(message?.formatted).toEqual(root([paragraph([text(expected)])]));
      expect(parsed).toBe(false);
    });

    it("should still parse an encoded blockquote under the budget", async () => {
      const { message, parsed } = await receive("&gt; quoted &amp; kept");

      expect(message?.text).toBe("quoted & kept");
      expect(message?.formatted.children).toMatchObject([
        {
          type: "blockquote",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: "quoted & kept" }],
            },
          ],
        },
      ]);
      expect(parsed).toBe(true);
    });

    it("should convert links in a message under the budget", async () => {
      const { message } = await receive(
        '<p><at>Bot</at> see <a href="https://example.com/a?b=1&amp;c=2" target="_blank">the docs</a></p>'
      );

      expect(message?.text).toBe("@Bot see the docs");
      expect(message?.formatted.children).toMatchObject([
        {
          type: "paragraph",
          children: [
            { type: "text", value: "@Bot see " },
            {
              type: "link",
              url: "https://example.com/a?b=1&c=2",
              children: [{ type: "text", value: "the docs" }],
            },
          ],
        },
      ]);
    });

    it("keeps the link in a long channel mention with nested formatting", () => {
      const adapter = new TestTeamsAdapter({
        appId,
        appPassword: "test",
        logger,
      });
      const padding = "x".repeat(DEFAULT_MAX_INCOMING_PARSE_LENGTH);
      const message = adapter.parseMessage({
        ...channelMention,
        text: `${channelMention.text} <a href="https://example.com/a>b"><span>docs</span></a> ${padding}`,
      });
      expect(message.text).toBe(`@Chat SDK Demo test docs ${padding}`);
      expect(message.formatted.children).toMatchObject([
        {
          type: "paragraph",
          children: [
            { type: "text", value: "@Chat SDK Demo test " },
            {
              type: "link",
              url: "https://example.com/a>b",
              children: [{ type: "text", value: "docs" }],
            },
            { type: "text", value: ` ${padding}` },
          ],
        },
      ]);
    });

    it("should preserve explicit link destinations when over the budget", async () => {
      const { message, parsed } = await receive(
        `<p><at>Bot</at> see <a href="https://example.com/a?b=1&amp;c=2" target="_blank"><b>the docs</b></a></p>${"[1] ".repeat(130)}`
      );

      expect(parsed).toBe(false);
      expect(message?.text).toContain("@Bot see the docs");
      expect(message?.formatted.children).toMatchObject([
        {
          type: "paragraph",
          children: [
            { type: "text", value: "@Bot see " },
            {
              type: "link",
              url: "https://example.com/a?b=1&c=2",
              children: [{ type: "text", value: "the docs" }],
            },
            { type: "text", value: `\n${"[1] ".repeat(130).trimEnd()}` },
          ],
        },
      ]);
    });

    it.each([
      ["unclosed hrefs", '<a href="'.repeat(1820)],
      ["unclosed attributes", '<a b href="x"'.repeat(1260)],
      ["unquoted values", '<a href="x"'.repeat(1489)],
    ])("should keep %s as text without backtracking", async (_name, body) => {
      const { message, parsed } = await receive(body);
      expect(message?.text).toBe(body);
      expect(parsed).toBe(false);
    });

    it("should convert a link closed after many unclosed tags without backtracking", async () => {
      const { message, parsed } = await receive(
        `${'<a href="'.repeat(1800)}">t</a>`
      );
      expect(message?.text).toBe("[t](<a href=)");
      expect(parsed).toBe(true);
    });

    it("should apply the length limit before decoding entities", async () => {
      const body = `**bold** ${"&amp;".repeat(4000)}`;
      const { message, parsed } = await receive(body);

      expect(message?.text).toBe(`**bold** ${"&".repeat(4000)}`);
      expect(parsed).toBe(false);
    });

    it("should keep a huge run of unclosed tags as text", async () => {
      const body = "<".repeat(200_000);
      const { message, parsed } = await receive(body);

      expect(message?.text).toBe(body);
      expect(parsed).toBe(false);
    });

    it("should render skipped HTML as plain text", async () => {
      const brackets = "[x]".repeat(513);
      const { message, parsed } = await receive(
        `<p><at>Bot</at> Tom &amp; Jerry &lt;3 &quot;cheese&quot; &#39;n&#39;&nbsp;crackers ${brackets}</p>`
      );

      expect(message?.text).toBe(
        `@Bot Tom & Jerry <3 "cheese" 'n'\u00a0crackers ${brackets}`
      );
      expect(parsed).toBe(false);
    });

    it("should turn line breaks and block ends into newlines when skipped", async () => {
      const brackets = "]".repeat(129);
      const { message } = await receive(
        `<div><p>first</p><p>second<br>third &amp;lt;b&amp;gt;</p>\n\n<ul><li>one</li><li><b>two</b></li></ul></div>${brackets}`
      );

      expect(message?.text).toBe(
        `first\nsecond\nthird &lt;b&gt;\n\none\ntwo\n\n${brackets}`
      );
    });
  });

  // ==========================================================================
  // isDM Tests
  // ==========================================================================

  // Baseline DM vs non-DM detection is covered by the top-level
  // threadIdContract's isDM check. This retains the Teams-specific edge case
  // where a ;messageid= suffix must not flip a channel thread to a DM.
  describe("isDM", () => {
    it("should return false for channel threads with messageid", () => {
      const threadId = contractAdapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2;messageid=1767297849909",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      expect(contractAdapter.isDM(threadId)).toBe(false);
    });
  });

  // ==========================================================================
  // channelIdFromThreadId Tests
  // ==========================================================================

  describe("channelIdFromThreadId", () => {
    it("should strip messageid from thread ID", () => {
      const threadId = contractAdapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2;messageid=1767297849909",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      const channelId = contractAdapter.channelIdFromThreadId(threadId);
      const decoded = contractAdapter.decodeThreadId(channelId);

      expect(decoded.conversationId).toBe("19:abc@thread.tacv2");
      expect(decoded.conversationId).not.toContain(";messageid=");
    });

    it("should return same ID when no messageid present", () => {
      const threadId = contractAdapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      const channelId = contractAdapter.channelIdFromThreadId(threadId);
      const decoded = contractAdapter.decodeThreadId(channelId);

      expect(decoded.conversationId).toBe("19:abc@thread.tacv2");
    });
  });

  // ==========================================================================
  // fetchThread Tests
  // ==========================================================================

  describe("fetchThread", () => {
    it.each([
      ["a:personal", undefined, true],
      ["19:personal", "personal", true],
      ["a:group", "groupChat", false],
      ["19:channel@thread.tacv2;messageid=123", "channel", false],
    ] as const)("reports DM status without changing %s in the AI tool", async (conversationId, conversationType, isDM) => {
      const adapter = createTeamsAdapter({
        appId,
        appPassword: "test",
        logger,
      });
      const bot = new Chat({
        userName: "test",
        adapters: { teams: adapter },
        state: createMockState(),
        logger,
      });
      const threadId = adapter.encodeThreadId({
        conversationId,
        conversationType,
        serviceUrl: TEST_SERVICE_URL,
      });
      const tools = createChatTools({
        chat: bot,
        scope: threadId,
        preset: "reader",
      });
      await expect(adapter.fetchThread(threadId)).resolves.toMatchObject({
        isDM,
        channelId: conversationId,
      });
      await expect(
        tools.fetchThread?.execute?.(
          { threadId },
          { toolCallId: "info", messages: [], context: {} }
        )
      ).resolves.toMatchObject({ isDM, channelId: conversationId });
    });

    it("should return basic thread info", async () => {
      const adapter = createTeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      const info = await adapter.fetchThread(threadId);
      expect(info.id).toBe(threadId);
      expect(info.channelId).toBe("19:abc@thread.tacv2");
      expect(info.metadata).toEqual({});
    });
  });

  // ==========================================================================
  // handleWebhook Tests
  // ==========================================================================

  describe("handleWebhook", () => {
    it("should return 400 for invalid JSON body", async () => {
      const adapter = createTeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const request = new Request("https://example.com/webhook", {
        method: "POST",
        body: "not valid json{{{",
        headers: { "content-type": "application/json" },
      });

      const response = await adapter.handleWebhook(request);
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toBe("Invalid JSON");
    });
  });

  // ==========================================================================
  // renderFormatted Tests
  // ==========================================================================

  describe("renderFormatted", () => {
    it("should delegate to format converter", () => {
      const adapter = createTeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const ast = {
        type: "root" as const,
        children: [
          {
            type: "paragraph" as const,
            children: [{ type: "text" as const, value: "Hello world" }],
          },
        ],
      };

      const result = adapter.renderFormatted(ast);
      expect(typeof result).toBe("string");
      expect(result).toContain("Hello world");
    });
  });

  // ==========================================================================
  // postMessage / editMessage / deleteMessage Tests (mock app API)
  // ==========================================================================

  describe("postMessage", () => {
    it("should call app.sendTo and return message ID", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      // Mock app.send
      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({
        id: "sent-msg-123",
        type: "message",
      }));

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      const result = await adapter.postMessage(threadId, {
        markdown: "Hi there",
      });

      expect(result.id).toBe("sent-msg-123");
      expect(result.threadId).toBe(threadId);
      expect(mockApp.sendTo).toHaveBeenCalledTimes(1);
    });

    it("should handle send failure by calling handleTeamsError", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => {
        throw new MockTeamsError({ statusCode: 401, message: "Unauthorized" });
      });

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      await expect(
        adapter.postMessage(threadId, { markdown: "Hi" })
      ).rejects.toThrow(AuthenticationError);
    });
  });

  describe("postChannelMessage", () => {
    it.each([
      "text",
      "card",
    ] as const)("should return a replyable thread ID for a %s channel post", async (kind) => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      const rootMessageId = "1767297849909";
      mockApp.sendTo = vi.fn(async () => ({ id: rootMessageId }));
      const channel = {
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: TEST_SERVICE_URL,
      };
      const message =
        kind === "card"
          ? { card: { type: "card" as const, title: "Root", children: [] } }
          : { markdown: "Root" };

      const sent = await adapter.postChannelMessage(
        adapter.encodeThreadId(channel),
        message
      );
      const thread = {
        ...channel,
        conversationId: `${channel.conversationId};messageid=${rootMessageId}`,
      };
      expect(sent.id).toBe(rootMessageId);
      expect(adapter.decodeThreadId(sent.threadId)).toEqual(thread);

      await adapter.postMessage(sent.threadId, { markdown: "Follow-up" });
      expect(mockApp.sendTo).toHaveBeenNthCalledWith(
        1,
        channel,
        expect.anything()
      );
      expect(mockApp.sendTo).toHaveBeenNthCalledWith(
        2,
        thread,
        expect.anything()
      );

      await adapter.postChannelMessage(sent.threadId, message);
      expect(mockApp.sendTo).toHaveBeenNthCalledWith(
        3,
        channel,
        expect.anything()
      );
    });

    it.each([
      "text",
      "card",
    ] as const)("should preserve group chat and personal IDs for a %s post", async (kind) => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({ id: "1767297849909" }));
      const message =
        kind === "card"
          ? { card: { type: "card" as const, title: "Root", children: [] } }
          : { markdown: "Root" };

      for (const conversationId of [
        "19:group@thread.v2",
        "a:personal-conversation",
      ]) {
        const channelId = adapter.encodeThreadId({
          conversationId,
          serviceUrl: TEST_SERVICE_URL,
        });
        const sent = await adapter.postChannelMessage(channelId, message);
        expect(sent.threadId).toBe(channelId);
      }
    });

    it("uses the explicit conversation type for channel receipt IDs", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({ id: "root-100" }));

      const personalId = adapter.encodeThreadId({
        conversationId: "19:personal@thread.tacv2",
        conversationType: "personal",
        serviceUrl: TEST_SERVICE_URL,
      });
      const channelId = adapter.encodeThreadId({
        conversationId: "a:channel",
        conversationType: "channel",
        serviceUrl: TEST_SERVICE_URL,
      });

      await expect(
        adapter.postChannelMessage(personalId, { markdown: "Personal" })
      ).resolves.toMatchObject({ threadId: personalId });
      await expect(
        adapter.postChannelMessage(channelId, { markdown: "Channel" })
      ).resolves.toMatchObject({
        threadId: adapter.encodeThreadId({
          conversationId: "a:channel;messageid=root-100",
          conversationType: "channel",
          serviceUrl: TEST_SERVICE_URL,
        }),
      });
    });

    it.each([
      "text",
      "card",
    ] as const)("should preserve the channel ID when a %s post has no message ID", async (kind) => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({}));
      const channelId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: TEST_SERVICE_URL,
      });
      const message =
        kind === "card"
          ? { card: { type: "card" as const, title: "Root", children: [] } }
          : { markdown: "Root" };

      const sent = await adapter.postChannelMessage(channelId, message);
      expect(sent.id).toBe("");
      expect(sent.threadId).toBe(channelId);
    });
  });

  describe("postEphemeral", () => {
    it.each([
      "channel",
      "groupChat",
    ] as const)("still targets a user in %s when fallback is disabled", async (conversationType) => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({
        id: "targeted-msg-123",
        type: "message",
      }));

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        conversationType,
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      const result = await adapter.postEphemeral(
        threadId,
        "29:target-user",
        {
          markdown: "Only you can see this",
        },
        { fallbackToDM: false }
      );

      expect(result).toMatchObject({
        id: "targeted-msg-123",
        threadId,
        usedFallback: false,
      });
      expect(mockApp.sendTo).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: "19:abc@thread.tacv2" }),
        expect.objectContaining({
          recipient: expect.objectContaining({
            id: "29:target-user",
            isTargeted: true,
            role: "user",
          }),
          textFormat: "markdown",
        })
      );
    });

    it("should send targeted adaptive cards", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({
        id: "targeted-card-123",
        type: "message",
      }));

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      const result = await adapter.postEphemeral(threadId, "29:target-user", {
        card: {
          type: "card",
          title: "Private card",
          children: [],
        },
      });

      expect(result.id).toBe("targeted-card-123");
      expect(result.usedFallback).toBe(false);
      expect(mockApp.sendTo).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: "19:abc@thread.tacv2" }),
        expect.objectContaining({
          attachments: expect.arrayContaining([
            expect.objectContaining({
              contentType: "application/vnd.microsoft.card.adaptive",
            }),
          ]),
          recipient: expect.objectContaining({
            id: "29:target-user",
            isTargeted: true,
          }),
        })
      );
    });

    it("should handle targeted send failure by calling handleTeamsError", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => {
        throw new MockTeamsError({ statusCode: 401, message: "Unauthorized" });
      });

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      await expect(
        adapter.postEphemeral(threadId, "29:target-user", "Private")
      ).rejects.toThrow(AuthenticationError);
    });

    it("honors the fallback option and the requested recipient in a personal chat", async () => {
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
        logger,
      });
      const other = adapter.encodeThreadId({
        conversationId: "a:other",
        serviceUrl: TEST_SERVICE_URL,
      });
      const open = vi.spyOn(adapter, "openDM").mockResolvedValue(other);
      const results: unknown[] = [];
      bot.onDirectMessage(async (thread, message) => {
        results.push(
          await thread.postEphemeral(message.author, "disabled", {
            fallbackToDM: false,
          })
        );
        results.push(
          await thread.channel.postEphemeral("29:other", "disabled", {
            fallbackToDM: false,
          })
        );
        results.push(
          await thread.postEphemeral(message.author, "same", {
            fallbackToDM: true,
          })
        );
        results.push(
          await thread.channel.postEphemeral("29:other", "different", {
            fallbackToDM: true,
          })
        );
      });
      await bot.initialize();
      await adapter.receiveDM("personal");
      expect(results).toEqual([
        null,
        null,
        expect.objectContaining({
          usedFallback: true,
          threadId: adapter.dmThreadId,
        }),
        expect.objectContaining({ usedFallback: true, threadId: other }),
      ]);
      expect(open).toHaveBeenCalledExactlyOnceWith("29:other");
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ conversationId: "a:1-dm" }),
        expect.objectContaining({ text: "same" })
      );
      expect(send).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ conversationId: "a:other" }),
        expect.objectContaining({ text: "different" })
      );
    });

    it.each([
      "thread",
      "channel",
    ])("binds %s button callbacks to the destination DM only", async (surface) => {
      const adapter = new TestTeamsAdapter({
        appId,
        appPassword: "test",
        logger,
      });
      const state = createMockState();
      const bot = new Chat({
        userName: "test",
        adapters: { teams: adapter },
        state,
        logger,
      });
      const source = adapter.encodeThreadId({
        conversationId: "a:source",
        serviceUrl: TEST_SERVICE_URL,
      });
      const destination = adapter.encodeThreadId({
        conversationId: "a:destination",
        serviceUrl: TEST_SERVICE_URL,
      });
      const open = vi.spyOn(adapter, "openDM").mockResolvedValue(destination);
      const send = adapter.stubOutbound();
      const card = Card({
        children: [
          Actions([
            Button({
              id: "ack",
              label: "OK",
              callbackUrl: "https://example.com/ack",
            }),
          ]),
        ],
      });
      await bot.initialize();
      const target =
        surface === "thread" ? bot.thread(source) : bot.channel(source);
      await expect(
        target.postEphemeral("29:other", card, { fallbackToDM: false })
      ).resolves.toBeNull();
      expect(state.cache.size).toBe(0);
      await target.postEphemeral("29:other", card, { fallbackToDM: true });
      expect(open).toHaveBeenCalledExactlyOnceWith("29:other");
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ conversationId: "a:destination" }),
        expect.anything()
      );
      expect([...state.cache.values()]).toContainEqual(
        expect.objectContaining({
          actionId: "ack",
          scope: { id: destination, type: "channel" },
        })
      );
    });

    it("never sends to the current DM when resolving another recipient fails", async () => {
      const adapter = new TestTeamsAdapter({
        appId,
        appPassword: "test",
        logger,
      });
      const send = adapter.stubOutbound();
      const id = adapter.encodeThreadId({
        conversationId: "a:personal",
        serviceUrl: TEST_SERVICE_URL,
      });
      vi.spyOn(adapter, "openDM").mockRejectedValue(new Error("No tenant"));
      await expect(
        adapter.postEphemeral(id, "29:other", "private", { fallbackToDM: true })
      ).rejects.toThrow("No tenant");
      expect(send).not.toHaveBeenCalled();
    });

    it("falls back to a normal post in a 1:1 chat instead of a targeted send", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({
        id: "personal-msg-123",
        type: "message",
      }));

      const threadId = adapter.encodeThreadId({
        conversationId: "a:1personal-chat-id",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      const open = vi.spyOn(adapter, "openDM").mockResolvedValue(threadId);
      await expect(
        adapter.postEphemeral(threadId, "29:target-user", "skip", {
          fallbackToDM: false,
        })
      ).resolves.toBeNull();
      expect(mockApp.sendTo).not.toHaveBeenCalled();
      const result = await adapter.postEphemeral(threadId, "29:target-user", {
        markdown: "Only you can see this",
      });
      expect(open).toHaveBeenCalledExactlyOnceWith("29:target-user");
      expect(result.id).toBe("personal-msg-123");
      expect(result.usedFallback).toBe(true);

      const sentActivity = mockApp.sendTo.mock.calls[0]?.[1] as {
        recipient?: { isTargeted?: boolean };
      };
      expect(sentActivity.recipient?.isTargeted).not.toBe(true);
    });
  });

  describe("editMessage", () => {
    it("should call api.conversations.activities.update", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      const mockUpdate = vi.fn(async () => ({ id: "edit-msg-1" }));
      const mockApp = (adapter as unknown as { app: { api: unknown } }).app;
      mockApp.api = {
        conversations: {
          activities: () => ({
            update: mockUpdate,
            delete: vi.fn(),
          }),
        },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      const result = await adapter.editMessage(threadId, "edit-msg-1", {
        markdown: "Updated text",
      });

      expect(result.id).toBe("edit-msg-1");
      expect(result.threadId).toBe(threadId);
      expect(mockUpdate).toHaveBeenCalledTimes(1);
    });
  });

  describe("raw Adaptive Cards", () => {
    const CARD_CONTENT_TYPE = "application/vnd.microsoft.card.adaptive";
    const DM_CONVERSATION_ID = "a:1personal-chat-id";
    const adaptiveCard = {
      type: "AdaptiveCard",
      version: "1.5",
      body: [{ type: "Badge", text: "Bug", style: "Attention" }],
    };

    interface SentActivity {
      attachments?: unknown[];
      entities?: { additionalType?: string[] }[];
      recipient?: { id?: string; isTargeted?: boolean };
      summary?: string;
    }

    function createAdapterWithMocks(conversationId = "19:abc@thread.tacv2") {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const app = (
        adapter as unknown as {
          app: { api: unknown; sendTo: ReturnType<typeof vi.fn> };
        }
      ).app;
      app.sendTo = vi.fn(async () => ({ id: "card-msg-1", type: "message" }));
      const update = vi.fn(async () => ({ id: "card-msg-1" }));
      app.api = {
        conversations: { activities: () => ({ update, delete: vi.fn() }) },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: TEST_SERVICE_URL,
      };
      const threadId = adapter.encodeThreadId({
        conversationId,
        serviceUrl: TEST_SERVICE_URL,
      });
      const sent = () => app.sendTo.mock.calls[0]?.[1] as SentActivity;
      const updated = () =>
        (update.mock.calls as unknown[][])[0]?.[1] as SentActivity;
      return { adapter, sendTo: app.sendTo, sent, threadId, update, updated };
    }

    const isAiLabeled = (activity: SentActivity) =>
      (activity.entities ?? []).some((entity) =>
        entity.additionalType?.includes("AIGeneratedContent")
      );

    it("posts the card as is with fallbackText as the summary", async () => {
      const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

      await adapter.postMessage(threadId, {
        adaptiveCard,
        fallbackText: "Bug · Suggested reply",
      });

      expect(sendTo).toHaveBeenCalledTimes(1);
      expect(sent().attachments).toEqual([
        { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
      ]);
      expect(sent().summary).toBe("Bug · Suggested reply");
    });

    it("edits a message to the card as is", async () => {
      const { adapter, threadId, update, updated } = createAdapterWithMocks();

      await adapter.editMessage(threadId, "card-msg-1", {
        adaptiveCard,
        fallbackText: "Bug · Sent",
      });

      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0]).toEqual(["card-msg-1", expect.anything()]);
      expect(updated().attachments).toEqual([
        { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
      ]);
      expect(updated().summary).toBe("Bug · Sent");
    });

    it("posts the card to a channel with postChannelMessage", async () => {
      const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

      const result = await adapter.postChannelMessage(threadId, {
        adaptiveCard,
        fallbackText: "Bug · New report",
      });

      expect(sendTo).toHaveBeenCalledTimes(1);
      expect(sendTo.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ conversationId: "19:abc@thread.tacv2" })
      );
      expect(sent().attachments).toEqual([
        { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
      ]);
      expect(sent().summary).toBe("Bug · New report");
      expect(result.id).toBe("card-msg-1");
    });

    it("sends the card to one user with postEphemeral in a channel", async () => {
      const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

      const result = await adapter.postEphemeral(threadId, "29:target-user", {
        adaptiveCard,
        fallbackText: "Bug · Only you",
      });

      expect(sendTo).toHaveBeenCalledTimes(1);
      expect(result.usedFallback).toBe(false);
      expect(sent().attachments).toEqual([
        { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
      ]);
      expect(sent().summary).toBe("Bug · Only you");
      expect(sent().recipient).toEqual(
        expect.objectContaining({ id: "29:target-user", isTargeted: true })
      );
    });

    it("posts the card normally when postEphemeral runs in a 1:1 chat", async () => {
      const { adapter, sent, sendTo, threadId } =
        createAdapterWithMocks(DM_CONVERSATION_ID);
      vi.spyOn(adapter, "openDM").mockResolvedValue(threadId);

      const result = await adapter.postEphemeral(threadId, "29:target-user", {
        adaptiveCard,
        fallbackText: "Bug · Only you",
      });

      expect(sendTo).toHaveBeenCalledTimes(1);
      expect(result.usedFallback).toBe(true);
      expect(sent().attachments).toEqual([
        { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
      ]);
      expect(sent().summary).toBe("Bug · Only you");
      expect(sent().recipient?.isTargeted).not.toBe(true);
    });

    it("sends a card built with cardToAdaptiveCard without copying it", async () => {
      const { adapter, sent, threadId } = createAdapterWithMocks();
      const built = cardToAdaptiveCard({
        type: "card",
        title: "Weekly report",
        children: [],
      });

      await adapter.postMessage(threadId, { adaptiveCard: built });

      const [attachment] = sent().attachments as { content: unknown }[];
      expect(attachment?.content).toBe(built);
    });

    it("sets no summary when fallbackText is omitted", async () => {
      const { adapter, sent, threadId, updated } = createAdapterWithMocks();

      await adapter.postMessage(threadId, { adaptiveCard });
      await adapter.editMessage(threadId, "card-msg-1", { adaptiveCard });

      expect(sent().attachments).toHaveLength(1);
      expect(sent().summary).toBeUndefined();
      expect(updated().attachments).toHaveLength(1);
      expect(updated().summary).toBeUndefined();
    });

    it.each([
      "postMessage",
      "postChannelMessage",
      "postEphemeral",
    ] as const)("attaches files after the card with %s", async (method) => {
      const { adapter, sent, threadId } = createAdapterWithMocks();
      const message = {
        adaptiveCard,
        files: [
          {
            data: Buffer.from("steps to reproduce"),
            filename: "repro.txt",
            mimeType: "text/plain",
          },
        ],
      };

      await (method === "postEphemeral"
        ? adapter.postEphemeral(threadId, "29:target-user", message)
        : adapter[method](threadId, message));

      expect(sent().attachments).toEqual([
        { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
        {
          contentType: "text/plain",
          contentUrl: `data:text/plain;base64,${Buffer.from("steps to reproduce").toString("base64")}`,
          name: "repro.txt",
        },
      ]);
    });

    describe.each([
      [
        "card",
        { card: { type: "card" as const, title: "Repro", children: [] } },
        1,
      ],
      ["markdown message", { markdown: "Repro attached" }, 0],
    ])("a Chat SDK %s with files", (_kind, postable, fileIndex) => {
      it.each([
        "postMessage",
        "postChannelMessage",
        "postEphemeral",
      ] as const)("still attaches them with %s", async (method) => {
        const { adapter, sent, threadId } = createAdapterWithMocks();
        const message = {
          ...postable,
          files: [
            {
              data: Buffer.from("steps to reproduce"),
              filename: "repro.txt",
              mimeType: "text/plain",
            },
          ],
        };

        await (method === "postEphemeral"
          ? adapter.postEphemeral(threadId, "29:target-user", message)
          : adapter[method](threadId, message));

        expect(sent().attachments).toHaveLength(fileIndex + 1);
        expect(sent().attachments?.[fileIndex]).toEqual({
          contentType: "text/plain",
          contentUrl: `data:text/plain;base64,${Buffer.from("steps to reproduce").toString("base64")}`,
          name: "repro.txt",
        });
      });
    });

    it.each([
      "postMessage",
      "postChannelMessage",
      "postEphemeral",
    ] as const)("sends a markdown message's HTTPS attachments by URL with %s", async (method) => {
      const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();
      const message = {
        markdown: "Screenshot attached",
        attachments: [
          {
            type: "image" as const,
            url: "https://example.com/screenshot.png",
            mimeType: "image/png",
            name: "screenshot.png",
          },
          { type: "image" as const, url: "http://example.com/insecure.png" },
        ],
      };

      await (method === "postEphemeral"
        ? adapter.postEphemeral(threadId, "29:target-user", message)
        : adapter[method](threadId, message));

      expect(sendTo).toHaveBeenCalledTimes(1);
      expect(sent().attachments).toEqual([
        {
          contentType: "image/png",
          contentUrl: "https://example.com/screenshot.png",
          name: "screenshot.png",
        },
      ]);
    });

    describe("postable attachments", () => {
      const PNG_BYTES = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
        0x49, 0x48, 0x44, 0x52,
      ]);
      const JPEG_BYTES = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
      ]);
      const SEND_METHODS = [
        "postMessage",
        "postChannelMessage",
        "postEphemeral",
      ] as const;
      const SKIP_WARNING = "Teams: skipped attachments that can't be sent";

      let warn: MockInstance<typeof logger.warn>;
      let debug: MockInstance<typeof logger.debug>;

      beforeEach(() => {
        warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
        debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
      });

      afterEach(() => {
        warn.mockRestore();
        debug.mockRestore();
      });

      const send = (
        adapter: TeamsAdapter,
        method: (typeof SEND_METHODS)[number],
        threadId: string,
        message: TeamsPostableMessage
      ) =>
        method === "postEphemeral"
          ? adapter.postEphemeral(threadId, "29:target-user", message)
          : adapter[method](threadId, message);

      const textOf = (activity: SentActivity) =>
        (activity as { text?: string }).text;

      const decodeDataUri = (attachment: unknown) => {
        const { contentType, contentUrl } = attachment as {
          contentType: string;
          contentUrl: string;
        };
        const [header, base64] = contentUrl.split(",");
        return {
          bytes: Buffer.from(base64, "base64"),
          contentType,
          header,
        };
      };

      it.each(
        SEND_METHODS
      )("%s sends an attachment's bytes inline and its text", async (method) => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();
        const fetchData = vi.fn(async () => PNG_BYTES);

        await send(adapter, method, threadId, {
          markdown: "Two images",
          attachments: [
            { type: "image", data: JPEG_BYTES, name: "photo" },
            {
              type: "image",
              fetchData,
              url: "https://private.example.com/needs-auth.png",
              name: "shot.png",
              mimeType: "image/png",
            },
          ],
        });

        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(textOf(sent())).toBe("Two images");
        expect(sent().attachments).toEqual([
          {
            contentType: "image/jpeg",
            contentUrl: `data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}`,
            name: "photo",
          },
          {
            contentType: "image/png",
            contentUrl: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
            name: "shot.png",
          },
        ]);
        const [jpeg, png] = (sent().attachments ?? []).map(decodeDataUri);
        expect(jpeg.header).toBe("data:image/jpeg;base64");
        expect(jpeg.bytes.equals(JPEG_BYTES)).toBe(true);
        expect(png.header).toBe("data:image/png;base64");
        expect(png.bytes.equals(PNG_BYTES)).toBe(true);
        expect(fetchData).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
      });

      it("sends an inbound Teams attachment back as its bytes, not its private URL", async () => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();
        const privateUrl = `${TEST_SERVICE_URL}v3/attachments/att-1/views/original`;
        const fetchAuthenticated = vi.fn(async () => JPEG_BYTES);
        const inbound = createTeamsAttachment(
          { contentType: "image/jpeg", contentUrl: privateUrl, name: "in.jpg" },
          TEST_SERVICE_URL,
          {
            createAnonymousFetchData: () => () =>
              Promise.reject(new Error("anonymous fetch must not be used")),
            fetchAuthenticated,
            fetchGraphFile: () =>
              Promise.reject(new Error("Graph fetch must not be used")),
          }
        );
        expect(inbound.url).toBe(privateUrl);

        await adapter.postMessage(threadId, {
          markdown: "Mirrored",
          attachments: [inbound],
        });

        expect(fetchAuthenticated).toHaveBeenCalledTimes(1);
        expect(fetchAuthenticated).toHaveBeenCalledWith(privateUrl);
        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(sent().attachments).toEqual([
          {
            contentType: "image/jpeg",
            contentUrl: `data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}`,
            name: "in.jpg",
          },
        ]);
        expect(
          decodeDataUri(sent().attachments?.[0]).bytes.equals(JPEG_BYTES)
        ).toBe(true);
        expect(JSON.stringify(sent().attachments)).not.toContain(privateUrl);
        expect(warn).not.toHaveBeenCalled();
      });

      it.each(
        SEND_METHODS
      )("%s still sends the text when an attachment's fetchData rejects", async (method) => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();
        const fetchData = vi.fn(() => Promise.reject(new Error("403")));

        await send(adapter, method, threadId, {
          markdown: "Report ready",
          attachments: [
            {
              type: "image",
              fetchData,
              url: "https://private.example.com/shot.png?token=secret",
              name: "shot.png",
            },
          ],
        });

        expect(fetchData).toHaveBeenCalledTimes(1);
        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(textOf(sent())).toBe("Report ready");
        expect(sent().attachments).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
          count: 1,
          skipped: [{ index: 0, name: "shot.png", reason: "fetch-failed" }],
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
      });

      it("still sends the text and the images when other attachments can't be sent", async () => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

        await adapter.postMessage(threadId, {
          markdown: "Mixed",
          attachments: [
            {
              type: "file",
              url: "https://example.com/report.pdf",
              mimeType: "application/pdf",
              name: "report.pdf",
            },
            { type: "video", url: "https://example.com/clip.mp4" },
            { type: "audio", url: "https://example.com/clip.mp3" },
            {
              type: "image",
              url: "https://example.com/fake.png",
              mimeType: "application/pdf",
              name: "fake.png",
            },
            {
              type: "image",
              data: Buffer.alloc(1024 * 1024 + 1),
              mimeType: "image/png",
              name: "big.png",
            },
            { type: "image", url: "HTTPS://Example.com/ok.gif" },
          ],
        });

        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(textOf(sent())).toBe("Mixed");
        expect(sent().attachments).toEqual([
          {
            contentType: "image/gif",
            contentUrl: "HTTPS://Example.com/ok.gif",
            name: undefined,
          },
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
          count: 5,
          skipped: [
            { index: 0, name: "report.pdf", reason: "unsupported-type" },
            { index: 1, name: undefined, reason: "unsupported-type" },
            { index: 2, name: undefined, reason: "unsupported-type" },
            { index: 3, name: "fake.png", reason: "unsupported-type" },
            { index: 4, name: "big.png", reason: "too-large" },
          ],
        });
      });

      it.each(
        SEND_METHODS
      )("%s leaves zero-length image bytes off the activity and still sends the text", async (method) => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();
        const fetchData = vi.fn(async () => Buffer.alloc(0));

        await send(adapter, method, threadId, {
          markdown: "Empty images",
          attachments: [
            {
              type: "image",
              data: Buffer.alloc(0),
              mimeType: "image/png",
              name: "empty-data.png",
            },
            {
              type: "image",
              fetchData,
              url: "https://example.com/public.png",
              name: "empty-fetch.png",
            },
          ],
        });

        expect(fetchData).toHaveBeenCalledTimes(1);
        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(textOf(sent())).toBe("Empty images");
        expect(sent().attachments).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
          count: 2,
          skipped: [
            { index: 0, name: "empty-data.png", reason: "no-content" },
            { index: 1, name: "empty-fetch.png", reason: "no-content" },
          ],
        });
      });

      it("skips an attachment whose fetchData resolves to undefined and sends the rest", async () => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();
        const fetchData = vi.fn(async () => undefined as unknown as Buffer);

        await adapter.postMessage(threadId, {
          markdown: "Nothing fetched",
          attachments: [
            {
              type: "image",
              fetchData,
              url: "https://example.com/public.png",
              name: "missing.png",
            },
            { type: "image", url: "https://example.com/kept.jpg" },
          ],
        });

        expect(fetchData).toHaveBeenCalledTimes(1);
        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(sent().attachments).toEqual([
          {
            contentType: "image/jpeg",
            contentUrl: "https://example.com/kept.jpg",
            name: undefined,
          },
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
          count: 1,
          skipped: [{ index: 0, name: "missing.png", reason: "fetch-failed" }],
        });
      });

      it.each(
        SEND_METHODS
      )("%s sends files, then the kept attachments in order, and reports skipped ones by their position", async (method) => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

        await send(adapter, method, threadId, {
          markdown: "Ordered",
          files: [
            {
              data: Buffer.from("one"),
              filename: "one.txt",
              mimeType: "text/plain",
            },
            {
              data: Buffer.from("two"),
              filename: "two.csv",
              mimeType: "text/csv",
            },
          ],
          attachments: [
            { type: "image", url: "https://example.com/first.gif" },
            {
              type: "video",
              url: "https://example.com/clip.mp4",
              name: "clip.mp4",
            },
            { type: "image", data: JPEG_BYTES, name: "third.jpg" },
            {
              type: "image",
              url: "http://example.com/fourth.png",
              name: "fourth.png",
            },
            { type: "image", url: "https://example.com/fifth.png" },
          ],
        });

        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(textOf(sent())).toBe("Ordered");
        expect(sent().attachments).toEqual([
          {
            contentType: "text/plain",
            contentUrl: "data:text/plain;base64,b25l",
            name: "one.txt",
          },
          {
            contentType: "text/csv",
            contentUrl: "data:text/csv;base64,dHdv",
            name: "two.csv",
          },
          {
            contentType: "image/gif",
            contentUrl: "https://example.com/first.gif",
            name: undefined,
          },
          {
            contentType: "image/jpeg",
            contentUrl: `data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}`,
            name: "third.jpg",
          },
          {
            contentType: "image/png",
            contentUrl: "https://example.com/fifth.png",
            name: undefined,
          },
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
          count: 2,
          skipped: [
            { index: 1, name: "clip.mp4", reason: "unsupported-type" },
            { index: 3, name: "fourth.png", reason: "not-https" },
          ],
        });
      });

      it("sends files before attachments", async () => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

        await adapter.postMessage(threadId, {
          markdown: "Both",
          files: [
            {
              data: Buffer.from("log"),
              filename: "log.txt",
              mimeType: "text/plain",
            },
          ],
          attachments: [{ type: "image", url: "https://example.com/a.png" }],
        });

        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(sent().attachments).toEqual([
          {
            contentType: "text/plain",
            contentUrl: `data:text/plain;base64,${Buffer.from("log").toString("base64")}`,
            name: "log.txt",
          },
          {
            contentType: "image/png",
            contentUrl: "https://example.com/a.png",
            name: undefined,
          },
        ]);
        expect(warn).not.toHaveBeenCalled();
      });

      it("doesn't warn when a message has no attachments", async () => {
        const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

        await adapter.postMessage(threadId, { markdown: "Plain" });

        expect(sendTo).toHaveBeenCalledTimes(1);
        expect(sent().attachments).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
      });

      it.each([
        [
          "postMessage",
          "Teams API: send (message)",
          {
            conversationId: "19:abc@thread.tacv2",
            textLength: 7,
            attachmentCount: 2,
          },
        ],
        [
          "postEphemeral",
          "Teams API: send (targeted message)",
          {
            conversationId: "19:abc@thread.tacv2",
            userId: "29:target-user",
            textLength: 7,
            attachmentCount: 2,
          },
        ],
      ] as const)("%s logs the number of attachments as attachmentCount", async (method, logMessage, expected) => {
        const { adapter, threadId } = createAdapterWithMocks();

        await send(adapter, method, threadId, {
          markdown: "Counted",
          files: [{ data: Buffer.from("log"), filename: "log.txt" }],
          attachments: [{ type: "image", url: "https://example.com/a.png" }],
        });

        const fields = debug.mock.calls.find(
          ([message]) => message === logMessage
        )?.[1];
        expect(fields).toEqual(expected);
      });

      it.each([
        [
          "postMessage",
          "Teams API: send (adaptive card)",
          { conversationId: "19:abc@thread.tacv2", attachmentCount: 1 },
        ],
        [
          "postEphemeral",
          "Teams API: send (targeted adaptive card)",
          {
            conversationId: "19:abc@thread.tacv2",
            userId: "29:target-user",
            attachmentCount: 1,
          },
        ],
      ] as const)("%s logs a card's files as attachmentCount", async (method, logMessage, expected) => {
        const { adapter, threadId } = createAdapterWithMocks();

        await send(adapter, method, threadId, {
          adaptiveCard,
          files: [{ data: Buffer.from("log"), filename: "log.txt" }],
        });

        const fields = debug.mock.calls.find(
          ([message]) => message === logMessage
        )?.[1];
        expect(fields).toEqual(expected);
      });

      describe("on a card message", () => {
        const attachments = [
          {
            type: "image" as const,
            url: "https://example.com/a.png",
            name: "a.png",
          },
          { type: "image" as const, data: PNG_BYTES },
        ];
        const droppedWarning = {
          count: 2,
          skipped: [
            { index: 0, name: "a.png", reason: "card-message" },
            { index: 1, name: undefined, reason: "card-message" },
          ],
        };

        it.each(
          SEND_METHODS
        )("%s sends a Chat SDK card without them and warns", async (method) => {
          const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();
          const card = { type: "card" as const, title: "Repro", children: [] };

          await send(adapter, method, threadId, {
            card,
            attachments,
          } as unknown as TeamsPostableMessage);

          expect(sendTo).toHaveBeenCalledTimes(1);
          expect(sent().attachments).toEqual([
            {
              contentType: CARD_CONTENT_TYPE,
              content: cardToAdaptiveCard(card),
            },
          ]);
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(SKIP_WARNING, droppedWarning);
        });

        it.each(
          SEND_METHODS
        )("%s sends a raw Adaptive Card without them and warns", async (method) => {
          const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

          await send(adapter, method, threadId, {
            adaptiveCard,
            attachments,
          } as unknown as TeamsPostableMessage);

          expect(sendTo).toHaveBeenCalledTimes(1);
          expect(sent().attachments).toEqual([
            { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
          ]);
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(SKIP_WARNING, droppedWarning);
        });

        it.each(
          SEND_METHODS
        )("%s sends a card with its files but not its attachments, and never resolves their bytes", async (method) => {
          const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();
          const fetchData = vi.fn(async () => PNG_BYTES);

          await send(adapter, method, threadId, {
            adaptiveCard,
            files: [
              {
                data: Buffer.from("log"),
                filename: "log.txt",
                mimeType: "text/plain",
              },
            ],
            attachments: [
              { type: "image", url: "https://example.com/a.png" },
              { type: "image", fetchData, name: "fetched.png" },
            ],
          } as unknown as TeamsPostableMessage);

          expect(fetchData).not.toHaveBeenCalled();
          expect(sendTo).toHaveBeenCalledTimes(1);
          expect(sent().attachments).toEqual([
            { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
            {
              contentType: "text/plain",
              contentUrl: "data:text/plain;base64,bG9n",
              name: "log.txt",
            },
          ]);
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
            count: 2,
            skipped: [
              { index: 0, name: undefined, reason: "card-message" },
              { index: 1, name: "fetched.png", reason: "card-message" },
            ],
          });
        });

        it.each(
          SEND_METHODS
        )("%s sends a Chat SDK card with its files but not its attachments", async (method) => {
          const { adapter, sent, sendTo, threadId } = createAdapterWithMocks();

          await send(adapter, method, threadId, {
            card: { type: "card" as const, title: "Repro", children: [] },
            files: [
              {
                data: Buffer.from("log"),
                filename: "log.txt",
                mimeType: "text/plain",
              },
            ],
            attachments: [
              {
                type: "image",
                url: "https://example.com/a.png",
                name: "a.png",
              },
            ],
          } as unknown as TeamsPostableMessage);

          expect(sendTo).toHaveBeenCalledTimes(1);
          expect(
            (sent().attachments ?? []).map(
              (attachment) => attachment.contentType
            )
          ).toEqual([CARD_CONTENT_TYPE, "text/plain"]);
          expect(sent().attachments?.[1]).toEqual({
            contentType: "text/plain",
            contentUrl: "data:text/plain;base64,bG9n",
            name: "log.txt",
          });
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
            count: 1,
            skipped: [{ index: 0, name: "a.png", reason: "card-message" }],
          });
        });

        it("edits to a card without them and warns", async () => {
          const { adapter, threadId, update, updated } =
            createAdapterWithMocks();

          await adapter.editMessage(threadId, "card-msg-1", {
            adaptiveCard,
            attachments,
          } as unknown as TeamsPostableMessage);

          expect(update).toHaveBeenCalledTimes(1);
          expect(updated().attachments).toEqual([
            { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
          ]);
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(SKIP_WARNING, droppedWarning);
        });

        it("doesn't warn for a card with no attachments", async () => {
          const { adapter, sendTo, threadId } = createAdapterWithMocks();

          await adapter.postMessage(threadId, { adaptiveCard });

          expect(sendTo).toHaveBeenCalledTimes(1);
          expect(warn).not.toHaveBeenCalled();
        });
      });

      describe("when editing a text message", () => {
        it("sends the attachments that go by URL again", async () => {
          const { adapter, threadId, update, updated } =
            createAdapterWithMocks();

          await adapter.editMessage(threadId, "card-msg-1", {
            markdown: "Edited",
            attachments: [
              {
                type: "image",
                url: "https://example.com/a.jpg?v=2",
                name: "a.jpg",
              },
              { type: "image", url: "HTTPS://Example.com/b" },
            ],
          });

          expect(update).toHaveBeenCalledTimes(1);
          expect(update.mock.calls[0]?.[0]).toBe("card-msg-1");
          expect(textOf(updated())).toBe("Edited");
          expect(updated().attachments).toEqual([
            {
              contentType: "image/jpeg",
              contentUrl: "https://example.com/a.jpg?v=2",
              name: "a.jpg",
            },
            {
              contentType: "image/png",
              contentUrl: "HTTPS://Example.com/b",
              name: undefined,
            },
          ]);
          expect(warn).not.toHaveBeenCalled();
        });

        it("never resolves bytes or uploads files, and sets no attachments when none go by URL", async () => {
          const { adapter, threadId, update, updated } =
            createAdapterWithMocks();
          const fetchData = vi.fn(async () => PNG_BYTES);

          await adapter.editMessage(threadId, "card-msg-1", {
            markdown: "Edited",
            files: [{ data: Buffer.from("log"), filename: "log.txt" }],
            attachments: [
              {
                type: "image",
                fetchData,
                url: "https://example.com/a.png",
                name: "a.png",
              },
              {
                type: "image",
                data: PNG_BYTES,
                url: "https://example.com/b.png",
                name: "b.png",
              },
              {
                type: "file",
                url: "https://example.com/c.pdf",
                mimeType: "application/pdf",
                name: "c.pdf",
              },
              { type: "image", url: "http://example.com/d.png", name: "d.png" },
            ],
          });

          expect(fetchData).not.toHaveBeenCalled();
          expect(update).toHaveBeenCalledTimes(1);
          expect(textOf(updated())).toBe("Edited");
          expect(updated().attachments).toBeUndefined();
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
            count: 4,
            skipped: [
              { index: 0, name: "a.png", reason: "edit-no-upload" },
              { index: 1, name: "b.png", reason: "edit-no-upload" },
              { index: 2, name: "c.pdf", reason: "unsupported-type" },
              { index: 3, name: "d.png", reason: "not-https" },
            ],
          });
        });

        it("keeps the URL attachments next to ones it can't upload", async () => {
          const { adapter, threadId, update, updated } =
            createAdapterWithMocks();
          const fetchData = vi.fn(async () => PNG_BYTES);

          await adapter.editMessage(threadId, "card-msg-1", {
            markdown: "Edited",
            attachments: [
              { type: "image", fetchData, name: "upload.png" },
              { type: "image", url: "https://example.com/keep.gif" },
            ],
          });

          expect(fetchData).not.toHaveBeenCalled();
          expect(update).toHaveBeenCalledTimes(1);
          expect(updated().attachments).toEqual([
            {
              contentType: "image/gif",
              contentUrl: "https://example.com/keep.gif",
              name: undefined,
            },
          ]);
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(SKIP_WARNING, {
            count: 1,
            skipped: [
              { index: 0, name: "upload.png", reason: "edit-no-upload" },
            ],
          });
        });

        it("sets no attachments and doesn't warn for a plain text edit", async () => {
          const { adapter, threadId, update, updated } =
            createAdapterWithMocks();

          await adapter.editMessage(threadId, "card-msg-1", {
            markdown: "Edited",
          });

          expect(update).toHaveBeenCalledTimes(1);
          expect(updated().attachments).toBeUndefined();
          expect(warn).not.toHaveBeenCalled();
        });
      });
    });

    it("doesn't upload files when editing, as with any other message", async () => {
      const { adapter, threadId, updated } = createAdapterWithMocks();

      await adapter.editMessage(threadId, "card-msg-1", {
        adaptiveCard,
        files: [{ data: Buffer.from("log"), filename: "log.txt" }],
      });

      expect(updated().attachments).toEqual([
        { contentType: CARD_CONTENT_TYPE, content: adaptiveCard },
      ]);
    });

    it.each([
      "postMessage",
      "postChannelMessage",
      "postEphemeral",
      "editMessage",
    ] as const)("%s labels the card as AI-generated only when aiGenerated is true", async (method) => {
      const send = async (aiGenerated: boolean | undefined) => {
        const { adapter, sent, threadId, updated } = createAdapterWithMocks();
        const message = { adaptiveCard, aiGenerated };
        if (method === "editMessage") {
          await adapter.editMessage(threadId, "card-msg-1", message);
          return updated();
        }
        await (method === "postEphemeral"
          ? adapter.postEphemeral(threadId, "29:target-user", message)
          : adapter[method](threadId, message));
        return sent();
      };

      expect(isAiLabeled(await send(true))).toBe(true);

      for (const flag of [false, undefined, "yes" as unknown as boolean]) {
        const activity = await send(flag);
        expect(activity.attachments).toHaveLength(1);
        expect(isAiLabeled(activity)).toBe(false);
      }
    });

    it.each([
      "postMessage",
      "postChannelMessage",
      "postEphemeral",
      "editMessage",
    ] as const)("%s adds feedback buttons to the card only when feedbackButtons is true", async (method) => {
      const send = async (feedbackButtons: boolean | undefined) => {
        const { adapter, sent, threadId, updated } = createAdapterWithMocks();
        const message = { adaptiveCard, feedbackButtons };
        if (method === "editMessage") {
          await adapter.editMessage(threadId, "card-msg-1", message);
          return updated();
        }
        await (method === "postEphemeral"
          ? adapter.postEphemeral(threadId, "29:target-user", message)
          : adapter[method](threadId, message));
        return sent();
      };
      const feedbackLoop = (activity: unknown) =>
        (activity as { channelData?: { feedbackLoop?: unknown } }).channelData
          ?.feedbackLoop;

      expect(feedbackLoop(await send(true))).toEqual({ type: "default" });

      for (const flag of [false, undefined, "yes" as unknown as boolean]) {
        expect(feedbackLoop(await send(flag))).toBeUndefined();
      }
    });

    it.each([
      ["markdown", { markdown: "Bug report" }],
      ["raw", { raw: "Bug report" }],
      ["card", { card: { type: "card", title: "Bug", children: [] } }],
      ["ast", { ast: root([paragraph([text("Bug report")])]) }],
    ])("rejects adaptiveCard combined with %s instead of dropping it", async (key, content) => {
      const { adapter, sendTo, threadId, update } = createAdapterWithMocks();
      const message = {
        adaptiveCard,
        ...content,
      } as unknown as TeamsPostableMessage;

      for (const call of [
        () => adapter.postMessage(threadId, message),
        () => adapter.postChannelMessage(threadId, message),
        () => adapter.postEphemeral(threadId, "29:target-user", message),
        () => adapter.editMessage(threadId, "card-msg-1", message),
      ]) {
        const error = await call().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).message).toContain(`\`${key}\``);
      }
      expect(sendTo).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    describe.each([
      ["undefined", undefined],
      ["null", null],
      ["a string", "AdaptiveCard"],
      ["false", false],
      ["an array", [{ type: "TextBlock", text: "Bug" }]],
    ])("when adaptiveCard is %s", (_kind, invalidCard) => {
      const message = {
        adaptiveCard: invalidCard,
        fallbackText: "Bug",
      } as unknown as TeamsPostableMessage;

      it.each([
        ["postMessage", DM_CONVERSATION_ID],
        ["postChannelMessage", "19:abc@thread.tacv2"],
        ["postEphemeral", "19:abc@thread.tacv2"],
        ["postEphemeral", DM_CONVERSATION_ID],
        ["editMessage", "19:abc@thread.tacv2"],
      ] as const)("%s in %s rejects it and sends nothing", async (method, conversationId) => {
        const { adapter, sendTo, threadId, update } =
          createAdapterWithMocks(conversationId);

        const calls = {
          editMessage: () =>
            adapter.editMessage(threadId, "card-msg-1", message),
          postChannelMessage: () =>
            adapter.postChannelMessage(threadId, message),
          postEphemeral: () =>
            adapter.postEphemeral(threadId, "29:target-user", message),
          postMessage: () => adapter.postMessage(threadId, message),
        };

        const error = await calls[method]().catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).message).toContain("adaptiveCard");
        expect(sendTo).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });
    });
  });

  describe("Chat SDK card fallbackText", () => {
    const card = { type: "card" as const, title: "Bug report", children: [] };

    function setUp() {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const app = (
        adapter as unknown as {
          app: { api: unknown; sendTo: ReturnType<typeof vi.fn> };
        }
      ).app;
      app.sendTo = vi.fn(async () => ({ id: "card-msg-1", type: "message" }));
      const update = vi.fn(async () => ({ id: "card-msg-1" }));
      app.api = {
        conversations: { activities: () => ({ update, delete: vi.fn() }) },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: TEST_SERVICE_URL,
      };
      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: TEST_SERVICE_URL,
      });
      interface CardActivity {
        attachments: { content: { body: { text?: string }[] } }[];
        summary?: string;
      }
      const sent = () => app.sendTo.mock.calls[0]?.[1] as CardActivity;
      const updated = () =>
        (update.mock.calls as unknown[][])[0]?.[1] as CardActivity;
      return { adapter, sent, threadId, updated };
    }

    it.each([
      "postMessage",
      "postChannelMessage",
      "postEphemeral",
      "editMessage",
    ] as const)("%s converts the card and uses fallbackText as the summary", async (method) => {
      const { adapter, sent, threadId, updated } = setUp();
      const message = { card, fallbackText: "New bug report" };

      if (method === "editMessage") {
        await adapter.editMessage(threadId, "card-msg-1", message);
      } else if (method === "postEphemeral") {
        await adapter.postEphemeral(threadId, "29:target-user", message);
      } else {
        await adapter[method](threadId, message);
      }

      const activity = method === "editMessage" ? updated() : sent();
      expect(activity.attachments).toHaveLength(1);
      expect(activity.attachments[0]?.content.body[0]?.text).toBe("Bug report");
      expect(activity.summary).toBe("New bug report");
    });

    it.each([
      ["a card without fallbackText", { card }],
      ["a bare card element", card],
    ])("sets no summary for %s", async (_kind, message) => {
      const { adapter, sent, threadId, updated } = setUp();

      await adapter.postMessage(threadId, message);
      await adapter.editMessage(threadId, "card-msg-1", message);

      expect(sent().attachments[0]?.content.body[0]?.text).toBe("Bug report");
      expect(sent().summary).toBeUndefined();
      expect(updated().attachments[0]?.content.body[0]?.text).toBe(
        "Bug report"
      );
      expect(updated().summary).toBeUndefined();
    });
  });

  describe("AI-generated label", () => {
    const SERVICE_URL = "https://smba.trafficmanager.net/teams/";
    const AI_LABEL = expect.arrayContaining([
      expect.objectContaining({
        type: "https://schema.org/Message",
        "@type": "Message",
        "@context": "https://schema.org",
        additionalType: ["AIGeneratedContent"],
      }),
    ]);

    const labeledMessages: [string, AdapterPostableMessage][] = [
      [
        "markdown",
        { markdown: "Usage rose 12% this week.", aiGenerated: true },
      ],
      [
        "card",
        {
          card: { type: "card", title: "Weekly report", children: [] },
          aiGenerated: true,
        },
      ],
    ];

    function setUp() {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const mockApp = (
        adapter as unknown as {
          app: { api: unknown; sendTo: ReturnType<typeof vi.fn> };
        }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({
        id: "sent-msg-1",
        type: "message",
      }));
      const update = vi.fn(async () => ({ id: "edit-msg-1" }));
      mockApp.api = {
        conversations: {
          activities: () => ({ update, delete: vi.fn() }),
        },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: SERVICE_URL,
      };
      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: SERVICE_URL,
      });
      const sentEntities = () =>
        (mockApp.sendTo.mock.calls[0]?.[1] as { entities?: unknown[] })
          .entities;
      const updatedEntities = () =>
        (update.mock.calls[0]?.[1] as { entities?: unknown[] } | undefined)
          ?.entities;
      return { adapter, threadId, sentEntities, updatedEntities };
    }

    it.each(
      labeledMessages
    )("labels a %s message sent with postMessage", async (_kind, message) => {
      const { adapter, threadId, sentEntities } = setUp();
      await adapter.postMessage(threadId, message);
      expect(sentEntities()).toEqual(AI_LABEL);
    });

    it.each(
      labeledMessages
    )("labels a %s message sent with postChannelMessage", async (_kind, message) => {
      const { adapter, threadId, sentEntities } = setUp();
      await adapter.postChannelMessage(threadId, message);
      expect(sentEntities()).toEqual(AI_LABEL);
    });

    it.each(
      labeledMessages
    )("labels a targeted %s message sent with postEphemeral", async (_kind, message) => {
      const { adapter, threadId, sentEntities } = setUp();
      await adapter.postEphemeral(threadId, "29:target-user", message);
      expect(sentEntities()).toEqual(AI_LABEL);
    });

    it.each(
      labeledMessages
    )("labels a %s message updated with editMessage", async (_kind, message) => {
      const { adapter, threadId, updatedEntities } = setUp();
      await adapter.editMessage(threadId, "edit-msg-1", message);
      expect(updatedEntities()).toEqual(AI_LABEL);
    });

    it.each<[string, AdapterPostableMessage]>([
      ["a plain string", "Sorry, something went wrong."],
      ["markdown without the flag", { markdown: "Here's how to get started." }],
      [
        "markdown with the flag set to false",
        { markdown: "Here's how to get started.", aiGenerated: false },
      ],
      ["a bare card element", { type: "card", title: "Help", children: [] }],
    ])("does not label %s", async (_kind, message) => {
      const { adapter, threadId, sentEntities } = setUp();
      await adapter.postMessage(threadId, message);
      expect(sentEntities()).not.toEqual(AI_LABEL);
    });

    it("does not label a postChannelMessage without the flag", async () => {
      const { adapter, threadId, sentEntities } = setUp();
      await adapter.postChannelMessage(threadId, {
        markdown: "Here's how to get started.",
      });
      expect(sentEntities()).not.toEqual(AI_LABEL);
    });

    it("does not label an editMessage without the flag", async () => {
      const { adapter, threadId, updatedEntities } = setUp();
      await adapter.editMessage(threadId, "edit-msg-1", {
        markdown: "Here's how to get started.",
      });
      expect(updatedEntities()).not.toEqual(AI_LABEL);
    });

    it("does not carry the label over to an edit that omits the flag", async () => {
      const { adapter, threadId, sentEntities, updatedEntities } = setUp();
      await adapter.postMessage(threadId, {
        markdown: "Usage rose 12% this week.",
        aiGenerated: true,
      });
      await adapter.editMessage(threadId, "sent-msg-1", "Usage rose 15%.");
      expect(sentEntities()).toEqual(AI_LABEL);
      expect(updatedEntities()).not.toEqual(AI_LABEL);
    });

    it("labels an edit of a targeted message", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      await adapter.initialize(createMockChatInstance());
      const calls = {
        update: vi.fn(async () => ({ id: "targeted-msg-1" })),
        updateTargeted: vi.fn(async () => ({ id: "targeted-msg-1" })),
        delete: vi.fn(),
        deleteTargeted: vi.fn(),
      };
      const mockApp = (
        adapter as unknown as { app: { api: unknown; sendTo: unknown } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({
        id: "targeted-msg-1",
        type: "message",
      }));
      mockApp.api = {
        conversations: { activities: () => calls },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: SERVICE_URL,
      };
      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: SERVICE_URL,
      });
      await adapter.postEphemeral(threadId, "29:target-user", {
        markdown: "Only you can see this",
      });

      await adapter.editMessage(threadId, "targeted-msg-1", {
        markdown: "Updated",
        aiGenerated: true,
      });

      expect(calls.update).not.toHaveBeenCalled();
      expect(calls.updateTargeted).toHaveBeenCalledTimes(1);
      const activity = calls.updateTargeted.mock.calls[0]?.[1] as
        | { entities?: unknown[] }
        | undefined;
      expect(activity?.entities).toEqual(AI_LABEL);
    });

    describe("stream", () => {
      async function* chunks(parts: string[]) {
        yield* parts;
      }

      it("labels a buffered stream when aiGenerated is set", async () => {
        const { adapter, threadId, sentEntities } = setUp();
        await adapter.stream(threadId, chunks(["Usage ", "rose."]), {
          aiGenerated: true,
        });
        expect(sentEntities()).toEqual(AI_LABEL);
      });

      it("does not label a buffered stream without the flag", async () => {
        const { adapter, threadId, sentEntities } = setUp();
        await adapter.stream(threadId, chunks(["Usage ", "rose."]));
        expect(sentEntities()).not.toEqual(AI_LABEL);
      });

      it("labels every chunk emitted to an active streamer", async () => {
        const emit = await streamInDM({ aiGenerated: true });
        expect(emit).toHaveBeenCalledTimes(2);
        for (const [arg] of emit.mock.calls) {
          expect(arg).toEqual(expect.objectContaining({ entities: AI_LABEL }));
        }
      });

      it("emits plain strings to an active streamer without the flag", async () => {
        const emit = await streamInDM({});
        expect(emit.mock.calls.map(([chunk]) => chunk)).toEqual([
          "Usage ",
          "rose.",
        ]);
      });
    });
  });

  describe("feedback buttons", () => {
    const SERVICE_URL = "https://smba.trafficmanager.net/teams/";
    const FEEDBACK_LOOP = { type: "default" };

    const messagesWithButtons: [string, AdapterPostableMessage][] = [
      [
        "markdown",
        { markdown: "Usage rose 12% this week.", feedbackButtons: true },
      ],
      [
        "card",
        {
          card: { type: "card", title: "Weekly report", children: [] },
          feedbackButtons: true,
        },
      ],
    ];

    interface SentActivity {
      channelData?: { feedbackLoop?: unknown };
    }

    function setUp() {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const mockApp = (
        adapter as unknown as {
          app: { api: unknown; sendTo: ReturnType<typeof vi.fn> };
        }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({
        id: "sent-msg-1",
        type: "message",
      }));
      const update = vi.fn(async () => ({ id: "edit-msg-1" }));
      mockApp.api = {
        conversations: {
          activities: () => ({ update, delete: vi.fn() }),
        },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: SERVICE_URL,
      };
      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: SERVICE_URL,
      });
      const sentFeedbackLoop = () =>
        (mockApp.sendTo.mock.calls[0]?.[1] as SentActivity).channelData
          ?.feedbackLoop;
      const updatedFeedbackLoop = () =>
        (update.mock.calls[0]?.[1] as SentActivity).channelData?.feedbackLoop;
      return { adapter, threadId, sentFeedbackLoop, updatedFeedbackLoop };
    }

    it.each(
      messagesWithButtons
    )("adds buttons to a %s message sent with postMessage", async (_kind, message) => {
      const { adapter, threadId, sentFeedbackLoop } = setUp();
      await adapter.postMessage(threadId, message);
      expect(sentFeedbackLoop()).toEqual(FEEDBACK_LOOP);
    });

    it.each(
      messagesWithButtons
    )("adds buttons to a %s message sent with postChannelMessage", async (_kind, message) => {
      const { adapter, threadId, sentFeedbackLoop } = setUp();
      await adapter.postChannelMessage(threadId, message);
      expect(sentFeedbackLoop()).toEqual(FEEDBACK_LOOP);
    });

    it.each(
      messagesWithButtons
    )("adds buttons to a targeted %s message sent with postEphemeral", async (_kind, message) => {
      const { adapter, threadId, sentFeedbackLoop } = setUp();
      await adapter.postEphemeral(threadId, "29:target-user", message);
      expect(sentFeedbackLoop()).toEqual(FEEDBACK_LOOP);
    });

    it.each(
      messagesWithButtons
    )("adds buttons to a %s message updated with editMessage", async (_kind, message) => {
      const { adapter, threadId, updatedFeedbackLoop } = setUp();
      await adapter.editMessage(threadId, "edit-msg-1", message);
      expect(updatedFeedbackLoop()).toEqual(FEEDBACK_LOOP);
    });

    it.each<[string, AdapterPostableMessage]>([
      ["a plain string", "Sorry, something went wrong."],
      ["markdown without the flag", { markdown: "Here's how to get started." }],
      [
        "markdown with the flag set to false",
        { markdown: "Here's how to get started.", feedbackButtons: false },
      ],
      ["a bare card element", { type: "card", title: "Help", children: [] }],
    ])("does not add buttons to %s", async (_kind, message) => {
      const { adapter, threadId, sentFeedbackLoop } = setUp();
      await adapter.postMessage(threadId, message);
      expect(sentFeedbackLoop()).toBeUndefined();
    });

    it("does not carry the buttons over to an edit that omits the flag", async () => {
      const { adapter, threadId, sentFeedbackLoop, updatedFeedbackLoop } =
        setUp();
      await adapter.postMessage(threadId, {
        markdown: "Usage rose 12% this week.",
        feedbackButtons: true,
      });
      await adapter.editMessage(threadId, "sent-msg-1", "Usage rose 15%.");
      expect(sentFeedbackLoop()).toEqual(FEEDBACK_LOOP);
      expect(updatedFeedbackLoop()).toBeUndefined();
    });

    it("sets the buttons independently of the AI-generated label", async () => {
      const { adapter, threadId } = setUp();
      const mockApp = (
        adapter as unknown as {
          app: { sendTo: ReturnType<typeof vi.fn> };
        }
      ).app;
      await adapter.postMessage(threadId, {
        markdown: "Usage rose 12% this week.",
        aiGenerated: true,
        feedbackButtons: true,
      });
      const activity = mockApp.sendTo.mock.calls[0]?.[1] as SentActivity & {
        entities?: { additionalType?: string[] }[];
      };
      expect(activity.channelData?.feedbackLoop).toEqual(FEEDBACK_LOOP);
      expect(
        activity.entities?.some((entity) =>
          entity.additionalType?.includes("AIGeneratedContent")
        )
      ).toBe(true);
    });

    describe("stream", () => {
      async function* chunks(parts: string[]) {
        yield* parts;
      }

      it("adds buttons to a buffered stream when feedbackButtons is set", async () => {
        const { adapter, threadId, sentFeedbackLoop } = setUp();
        await adapter.stream(threadId, chunks(["Usage ", "rose."]), {
          feedbackButtons: true,
        });
        expect(sentFeedbackLoop()).toEqual(FEEDBACK_LOOP);
      });

      it("does not add buttons to a buffered stream without the flag", async () => {
        const { adapter, threadId, sentFeedbackLoop } = setUp();
        await adapter.stream(threadId, chunks(["Usage ", "rose."]));
        expect(sentFeedbackLoop()).toBeUndefined();
      });

      it("adds buttons to every chunk emitted to an active streamer", async () => {
        const emit = await streamInDM({ feedbackButtons: true });
        expect(emit).toHaveBeenCalledTimes(2);
        for (const [arg] of emit.mock.calls as unknown[][]) {
          expect((arg as SentActivity).channelData?.feedbackLoop).toEqual(
            FEEDBACK_LOOP
          );
        }
      });
    });
  });

  describe("deleteMessage", () => {
    it("should call api.conversations.activities.delete", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      const mockDelete = vi.fn(async () => undefined);
      const mockApp = (adapter as unknown as { app: { api: unknown } }).app;
      mockApp.api = {
        conversations: {
          activities: () => ({
            update: vi.fn(),
            delete: mockDelete,
          }),
        },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      await expect(
        adapter.deleteMessage(threadId, "del-msg-1")
      ).resolves.not.toThrow();
      expect(mockDelete).toHaveBeenCalledTimes(1);
    });
  });

  describe("targeted message mutation", () => {
    /**
     * Teams accepts an update or a delete for a targeted activity only through
     * the `?isTargetedActivity=true` endpoint variant, so the adapter has to
     * remember which activities it sent targeted.
     */
    async function createTargetedAdapter() {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      await adapter.initialize(createMockChatInstance());

      const calls = {
        update: vi.fn(async () => ({ id: "targeted-msg-1" })),
        updateTargeted: vi.fn(async () => ({ id: "targeted-msg-1" })),
        delete: vi.fn(async () => undefined),
        deleteTargeted: vi.fn(async () => undefined),
      };
      const mockApp = (
        adapter as unknown as { app: { api: unknown; sendTo: unknown } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({
        id: "targeted-msg-1",
        type: "message",
      }));
      mockApp.api = {
        conversations: { activities: () => calls },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      return { adapter, calls, threadId };
    }

    it("deletes a message it sent targeted through the targeted endpoint", async () => {
      const { adapter, calls, threadId } = await createTargetedAdapter();
      await adapter.postEphemeral(threadId, "29:target-user", {
        markdown: "Only you can see this",
      });

      await adapter.deleteMessage(threadId, "targeted-msg-1");

      expect(calls.deleteTargeted).toHaveBeenCalledWith("targeted-msg-1");
      expect(calls.delete).not.toHaveBeenCalled();
    });

    it("edits a message it sent targeted through the targeted endpoint", async () => {
      const { adapter, calls, threadId } = await createTargetedAdapter();
      await adapter.postEphemeral(threadId, "29:target-user", {
        markdown: "Only you can see this",
      });

      await adapter.editMessage(threadId, "targeted-msg-1", {
        markdown: "Updated",
      });

      expect(calls.updateTargeted).toHaveBeenCalledTimes(1);
      expect(calls.update).not.toHaveBeenCalled();
    });

    it("leaves a message it did not send targeted on the plain endpoint", async () => {
      const { adapter, calls, threadId } = await createTargetedAdapter();

      await adapter.deleteMessage(threadId, "public-msg-1");
      await adapter.editMessage(threadId, "public-msg-1", {
        markdown: "Updated",
      });

      expect(calls.delete).toHaveBeenCalledWith("public-msg-1");
      expect(calls.update).toHaveBeenCalledTimes(1);
      expect(calls.deleteTargeted).not.toHaveBeenCalled();
      expect(calls.updateTargeted).not.toHaveBeenCalled();
    });

    it("stops treating a targeted message as targeted once it is deleted", async () => {
      const { adapter, calls, threadId } = await createTargetedAdapter();
      await adapter.postEphemeral(threadId, "29:target-user", {
        markdown: "Only you can see this",
      });

      await adapter.deleteMessage(threadId, "targeted-msg-1");
      await adapter.deleteMessage(threadId, "targeted-msg-1");

      expect(calls.deleteTargeted).toHaveBeenCalledTimes(1);
      expect(calls.delete).toHaveBeenCalledTimes(1);
    });

    it("falls back to the plain endpoint when the state adapter cannot be read", async () => {
      const state = createMockState();
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      await adapter.initialize(createMockChatInstance({ state }));
      state.get = vi.fn().mockRejectedValue(new Error("state unavailable"));

      const mockDelete = vi.fn(async () => undefined);
      const mockApp = (adapter as unknown as { app: { api: unknown } }).app;
      mockApp.api = {
        conversations: {
          activities: () => ({
            delete: mockDelete,
            deleteTargeted: vi.fn(),
            update: vi.fn(),
            updateTargeted: vi.fn(),
          }),
        },
        reactions: { add: vi.fn(), remove: vi.fn() },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      await expect(
        adapter.deleteMessage(threadId, "msg-1")
      ).resolves.not.toThrow();
      expect(mockDelete).toHaveBeenCalledTimes(1);
    });
  });

  describe("reactions", () => {
    function createReactionTestAdapter() {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });
      const addReaction = vi.fn(async () => undefined);
      const deleteReaction = vi.fn(async () => undefined);
      const mockApp = (adapter as unknown as { app: { api: unknown } }).app;
      mockApp.api = {
        conversations: {
          addReaction,
          deleteReaction,
        },
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      };

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      return { adapter, addReaction, deleteReaction, threadId };
    }

    it("should add a raw Teams reaction ID", async () => {
      const { adapter, addReaction, threadId } = createReactionTestAdapter();

      await adapter.addReaction(threadId, "message-1", "think");

      expect(addReaction).toHaveBeenCalledWith(
        "19:abc@thread.tacv2",
        "message-1",
        "think"
      );
    });

    it.each([
      ["check", "2705_whiteheavycheckmark"],
      ["eyes", "1f440_eyes"],
      ["pin", "1f4cc_pushpin"],
      ["rocket", "launch"],
      ["thinking", "think"],
      ["thumbs_up", "like"],
      ["x", "274c_crossmark"],
    ])("should map %s to the Teams reaction ID %s", async (name, teamsId) => {
      const { adapter, addReaction, threadId } = createReactionTestAdapter();

      await adapter.addReaction(threadId, "message-1", getEmoji(name));

      expect(addReaction).toHaveBeenCalledWith(
        "19:abc@thread.tacv2",
        "message-1",
        teamsId
      );
    });

    it("should remove a reaction with the Teams conversation API", async () => {
      const { adapter, deleteReaction, threadId } = createReactionTestAdapter();

      await adapter.removeReaction(threadId, "message-1", getEmoji("check"));

      expect(deleteReaction).toHaveBeenCalledWith(
        "19:abc@thread.tacv2",
        "message-1",
        "2705_whiteheavycheckmark"
      );
    });

    it("should translate Teams API failures", async () => {
      const { adapter, addReaction, threadId } = createReactionTestAdapter();
      addReaction.mockRejectedValueOnce(
        new MockTeamsError({ statusCode: 401, message: "Unauthorized" })
      );

      await expect(
        adapter.addReaction(threadId, "message-1", "like")
      ).rejects.toThrow(AuthenticationError);
    });
  });

  // ==========================================================================
  // startTyping Tests
  // ==========================================================================

  describe("startTyping", () => {
    it("should send typing activity via app.sendTo", async () => {
      const adapter = createTeamsAdapter({
        appId: "test-app-id",
        appPassword: "test",
        logger,
      });

      const mockApp = (
        adapter as unknown as { app: { sendTo: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.sendTo = vi.fn(async () => ({ id: "typing-1", type: "typing" }));

      const threadId = adapter.encodeThreadId({
        conversationId: "19:abc@thread.tacv2",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      });

      await adapter.startTyping(threadId);

      expect(mockApp.sendTo).toHaveBeenCalledTimes(1);
    });
  });

  // ==========================================================================
  // openDM Tests
  // ==========================================================================

  describe("openDM", () => {
    it("should throw ValidationError when no tenantId available", async () => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      // Mock app.initialize to avoid real HTTP setup
      const mockApp = (
        adapter as unknown as { app: { initialize: ReturnType<typeof vi.fn> } }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);
      await adapter.initialize(createMockChatInstance());

      await expect(adapter.openDM("user-123")).rejects.toThrow(ValidationError);
    });
  });

  // ==========================================================================
  // getUser Tests
  // ==========================================================================

  describe("incoming sender email", () => {
    class IncomingMessageTestAdapter extends TeamsAdapter {
      handleIncoming(
        activity: Record<string, unknown>,
        getMemberById: ReturnType<typeof vi.fn>
      ) {
        return this.handleMessageActivity({
          activity,
          api: { conversations: { getMemberById } },
        } as never);
      }
    }

    const activity = (aadObjectId?: string) => ({
      type: "message",
      id: "msg-100",
      text: "Hello world",
      from: {
        id: "29:user-123",
        name: "Alice",
        aadObjectId,
      },
      conversation: { id: "19:abc@thread.tacv2" },
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    });

    const setup = async (
      userResult: Record<string, unknown> | Error,
      cachedAadObjectId?: string
    ) => {
      const adapter = new IncomingMessageTestAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });
      const state = createMockState();
      if (cachedAadObjectId) {
        state.cache.set("teams:aadObjectId:29:user-123", cachedAadObjectId);
      }
      const chat = createMockChatInstance({ state });
      const mockApp = (
        adapter as unknown as {
          app: {
            initialize: ReturnType<typeof vi.fn>;
            graph: { call: ReturnType<typeof vi.fn> };
          };
        }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);
      mockApp.graph = {
        call: vi.fn(async () => {
          if (userResult instanceof Error) {
            throw userResult;
          }
          return userResult;
        }),
      };
      const getMemberById = vi.fn(async () => {
        if (userResult instanceof Error) {
          throw userResult;
        }
        return userResult;
      });
      await adapter.initialize(chat);
      return { adapter, chat, getMemberById, mockApp, state };
    };

    it("preserves bot authors when hydrating sender email", async () => {
      const { adapter, chat, getMemberById } = await setup({
        email: "bot@example.com",
        name: "Other bot",
      });
      const botActivity = {
        ...activity("activity-aad-id"),
        from: {
          id: "28:other-bot",
          name: "Other bot",
          aadObjectId: "activity-aad-id",
        },
      };

      await adapter.handleIncoming(botActivity, getMemberById);

      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.author.email).toBe("bot@example.com");
      expect(message?.author.isBot).toBe(true);
      expect(message?.author.isMe).toBe(false);
    });

    it("skips the cached user lookup for bot senders without an AAD object ID", async () => {
      const { adapter, chat, getMemberById, state } = await setup({
        email: "bot@example.com",
        name: "Other bot",
      });
      state.cache.set("teams:aadObjectId:28:other-bot", "bot-aad-id");
      const getUser = vi.spyOn(adapter, "getUser");
      const botActivity = {
        ...activity(),
        from: { id: "28:other-bot", name: "Other bot" },
      };

      await adapter.handleIncoming(botActivity, getMemberById);

      expect(getUser).not.toHaveBeenCalled();
      expect(state.get).not.toHaveBeenCalledWith(
        "teams:aadObjectId:28:other-bot"
      );
      expect(getMemberById).not.toHaveBeenCalled();
      expect(chat.processMessage).toHaveBeenCalledOnce();
      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.author.isBot).toBe(true);
      expect(message?.author.email).toBeUndefined();
    });

    it("hydrates email from the conversation member without Graph", async () => {
      const { adapter, chat, getMemberById, mockApp, state } = await setup({
        email: "alice@example.com",
        name: "Alice",
        userPrincipalName: "alice@contoso.com",
      });

      await adapter.handleIncoming(activity("activity-aad-id"), getMemberById);

      expect(state.get).not.toHaveBeenCalledWith(
        "teams:aadObjectId:29:user-123"
      );
      expect(getMemberById).toHaveBeenCalledWith(
        "19:abc@thread.tacv2",
        "29:user-123"
      );
      expect(mockApp.graph.call).not.toHaveBeenCalled();
      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.author.email).toBe("alice@example.com");
    });

    it("falls back to the conversation member user principal name", async () => {
      const { adapter, chat, getMemberById } = await setup({
        name: "Alice",
        userPrincipalName: "alice@contoso.com",
      });

      await adapter.handleIncoming(activity("activity-aad-id"), getMemberById);

      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.author.email).toBe("alice@contoso.com");
    });

    it("replaces a failed Graph lookup cached for the sender", async () => {
      const { adapter, chat, getMemberById, state } = await setup({
        email: "alice@example.com",
        name: "Alice",
      });
      state.cache.set("teams:userInfo:activity-aad-id", "unresolvable");

      await adapter.handleIncoming(activity("activity-aad-id"), getMemberById);

      expect(getMemberById).toHaveBeenCalledOnce();
      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.author.email).toBe("alice@example.com");
    });

    it("falls back to the cached AAD object ID", async () => {
      const { adapter, chat, getMemberById, mockApp } = await setup(
        {
          displayName: "Alice",
          mail: null,
          userPrincipalName: "alice@contoso.com",
        },
        "cached-aad-id"
      );

      await adapter.handleIncoming(activity(), getMemberById);

      expect(mockApp.graph.call).toHaveBeenCalledWith(expect.anything(), {
        "user-id": "cached-aad-id",
      });
      expect(getMemberById).not.toHaveBeenCalled();
      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.author.email).toBe("alice@contoso.com");
    });

    it("dispatches the message when conversation member lookup fails", async () => {
      const { adapter, chat, getMemberById, mockApp } = await setup(
        new Error("Forbidden")
      );

      await adapter.handleIncoming(activity("activity-aad-id"), getMemberById);

      expect(mockApp.graph.call).not.toHaveBeenCalled();
      expect(chat.processMessage).toHaveBeenCalledOnce();
      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.author.email).toBeUndefined();
    });

    it("caches the conversation member lookup across messages", async () => {
      const { adapter, chat, getMemberById } = await setup({
        email: "alice@example.com",
        name: "Alice",
        userPrincipalName: "alice@contoso.com",
      });

      await adapter.handleIncoming(activity("activity-aad-id"), getMemberById);
      await adapter.handleIncoming(activity("activity-aad-id"), getMemberById);

      expect(getMemberById).toHaveBeenCalledOnce();
      const message = vi.mocked(chat.processMessage).mock.calls[1]?.[2];
      expect(message?.author.email).toBe("alice@example.com");
    });

    it("does not let a failed conversation lookup suppress retries", async () => {
      const { adapter, chat, getMemberById } = await setup(
        new Error("Forbidden")
      );

      await adapter.handleIncoming(activity("activity-aad-id"), getMemberById);
      await adapter.handleIncoming(activity("activity-aad-id"), getMemberById);

      expect(getMemberById).toHaveBeenCalledTimes(2);
      expect(chat.processMessage).toHaveBeenCalledTimes(2);
      const message = vi.mocked(chat.processMessage).mock.calls[1]?.[2];
      expect(message?.author.email).toBeUndefined();
    });

    it("marks a mention of this bot when the entity ID casing differs", async () => {
      const { adapter, chat, getMemberById } = await setup(
        new Error("Forbidden")
      );

      await adapter.handleIncoming(
        {
          ...activity(),
          text: "<at>Bot</at> hello",
          entities: [{ type: "mention", mentioned: { id: "28:TEST" } }],
        },
        getMemberById
      );

      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.isMention).toBe(true);
    });

    it("marks a mention of another bot whose name starts with ours as not a mention", async () => {
      const { adapter, chat, getMemberById } = await setup(
        new Error("Forbidden")
      );

      await adapter.handleIncoming(
        {
          ...activity(),
          text: "<at>bot Dev</at> hello",
          entities: [{ type: "mention", mentioned: { id: "28:other-app" } }],
        },
        getMemberById
      );

      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.text).toBe("@bot Dev hello");
      expect(message?.isMention).toBe(false);
    });

    it("hydrates email on the DM path and completes processing", async () => {
      const { adapter, chat, getMemberById } = await setup({
        email: "alice@example.com",
        name: "Alice",
        userPrincipalName: "alice@contoso.com",
      });
      // DM handling blocks on a waitUntil-driven promise for native
      // streaming, so the mock must invoke waitUntil for the handler
      // to resolve.
      vi.mocked(chat.processMessage).mockImplementation(
        (_adapter, _threadId, _message, options) => {
          (
            options as { waitUntil?: (task: Promise<unknown>) => void }
          )?.waitUntil?.(Promise.resolve());
        }
      );

      await adapter.handleIncoming(
        {
          ...activity("activity-aad-id"),
          conversation: { id: "a:1dm-conversation" },
        },
        getMemberById
      );

      expect(chat.processMessage).toHaveBeenCalledOnce();
      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      expect(message?.author.email).toBe("alice@example.com");
    });
  });

  describe("activity events", () => {
    class EventTestAdapter extends TeamsAdapter {
      reaction(activity: Record<string, unknown>) {
        this.handleReactionFromContext({ activity } as never);
      }

      message(activity: Record<string, unknown>) {
        return this.handleMessageActivity({ activity } as never);
      }

      cardAction(activity: Record<string, unknown>) {
        return this.handleAdaptiveCardAction({ activity } as never);
      }

      dialogSubmit(activity: Record<string, unknown>) {
        return this.handleDialogSubmit({ activity } as never);
      }
    }

    const setup = async () => {
      const adapter = new EventTestAdapter({
        appId: "test-app",
        appPassword: "test",
        logger,
      });
      const chat = createMockChatInstance();
      const mockApp = (
        adapter as unknown as {
          app: { initialize: ReturnType<typeof vi.fn> };
        }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);
      await adapter.initialize(chat);
      return { adapter, chat };
    };

    const baseActivity = (from: { id: string; role?: string }) => ({
      id: "activity-100",
      from: { ...from, name: "Sender" },
      conversation: { id: "19:abc@thread.tacv2;messageid=1767297849909" },
      serviceUrl: TEST_SERVICE_URL,
    });

    it.each([
      { replyToId: "1767297850020", target: "1767297850020" },
      { replyToId: undefined, target: "1767297849909" },
    ])("targets $target for reaction additions and removals", async ({
      replyToId,
      target,
    }) => {
      const { adapter, chat } = await setup();
      adapter.reaction({
        ...baseActivity({ id: "29:human" }),
        type: "messageReaction",
        replyToId,
        reactionsAdded: [{ type: "like" }],
        reactionsRemoved: [{ type: "heart" }],
      });

      expect(
        vi.mocked(chat.processReaction).mock.calls.map(([event]) => ({
          added: event.added,
          messageId: event.messageId,
        }))
      ).toEqual([
        { added: true, messageId: target },
        { added: false, messageId: target },
      ]);
    });

    it.each([
      { id: "28:other-bot", role: undefined, isBot: true },
      { id: "other-bot", role: "Bot", isBot: true },
      { id: "29:human", role: "user", isBot: false },
    ])("classifies reaction sender $id with role $role", async ({
      id,
      role,
      isBot,
    }) => {
      const { adapter, chat } = await setup();

      adapter.reaction({
        ...baseActivity({ id, role }),
        type: "messageReaction",
        reactionsAdded: [{ type: "like" }],
        reactionsRemoved: [{ type: "heart" }],
      });

      expect(chat.processReaction).toHaveBeenCalledTimes(2);
      for (const [event] of vi.mocked(chat.processReaction).mock.calls) {
        expect(event.user.userId).toBe(id);
        expect(event.user.isBot).toBe(isBot);
        expect(event.user.isMe).toBe(false);
      }
    });

    it("classifies a bot sender on an Action.Submit message action", async () => {
      const { adapter, chat } = await setup();

      await adapter.message({
        ...baseActivity({ id: "28:other-bot" }),
        type: "message",
        value: { actionId: "approve", value: "yes" },
      });

      expect(chat.processMessage).not.toHaveBeenCalled();
      const event = vi.mocked(chat.processAction).mock.calls[0]?.[0];
      expect(event?.actionId).toBe("approve");
      expect(event?.user.isBot).toBe(true);
      expect(event?.user.isMe).toBe(false);
    });

    it("classifies a bot sender on an adaptive card action", async () => {
      const { adapter, chat } = await setup();

      await adapter.cardAction({
        ...baseActivity({ id: "28:other-bot" }),
        type: "invoke",
        name: "adaptiveCard/action",
        value: { action: { data: { actionId: "approve", value: "yes" } } },
      });

      const event = vi.mocked(chat.processAction).mock.calls[0]?.[0];
      expect(event?.actionId).toBe("approve");
      expect(event?.user.isBot).toBe(true);
    });

    it("keeps a human sender on an adaptive card action", async () => {
      const { adapter, chat } = await setup();

      await adapter.cardAction({
        ...baseActivity({ id: "29:human", role: "user" }),
        type: "invoke",
        name: "adaptiveCard/action",
        value: { action: { data: { actionId: "approve", value: "yes" } } },
      });

      const event = vi.mocked(chat.processAction).mock.calls[0]?.[0];
      expect(event?.user.isBot).toBe(false);
    });

    it("classifies a bot sender on every auto-submit fan-out action", async () => {
      const { adapter, chat } = await setup();

      await adapter.cardAction({
        ...baseActivity({ id: "28:other-bot" }),
        type: "invoke",
        name: "adaptiveCard/action",
        value: {
          action: {
            data: { actionId: "__auto_submit", color: "red", size: "large" },
          },
        },
      });

      expect(chat.processAction).toHaveBeenCalledTimes(2);
      for (const [event] of vi.mocked(chat.processAction).mock.calls) {
        expect(event.user.isBot).toBe(true);
      }
    });

    it("classifies a bot sender on dialog.submit", async () => {
      const { adapter, chat } = await setup();

      await adapter.dialogSubmit({
        ...baseActivity({ id: "28:other-bot" }),
        type: "invoke",
        name: "task/submit",
        value: {
          data: {
            __contextId: "context-1",
            __callbackId: "feedback",
            comment: "Looks good",
          },
        },
      });

      const event = vi.mocked(chat.processModalSubmit).mock.calls[0]?.[0];
      expect(event?.callbackId).toBe("feedback");
      expect(event?.user.isBot).toBe(true);
      expect(event?.user.isMe).toBe(false);
    });
  });

  describe("getUser", () => {
    it("should return user info when aadObjectId is cached and Graph call succeeds", async () => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const state = createMockState();
      state.cache.set("teams:aadObjectId:29:user-123", "aad-object-id-456");
      const mockChat = createMockChatInstance({ state });

      const mockApp = (
        adapter as unknown as {
          app: {
            initialize: ReturnType<typeof vi.fn>;
            graph: { call: ReturnType<typeof vi.fn> };
          };
        }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);
      mockApp.graph = {
        call: vi.fn(async () => ({
          displayName: "Alice Smith",
          mail: "alice.smith@contoso.com",
          userPrincipalName: "alice@contoso.com",
          id: "aad-object-id-456",
        })),
      };

      await adapter.initialize(mockChat);

      const user = await adapter.getUser("29:user-123");
      expect(user).not.toBeNull();
      expect(user?.fullName).toBe("Alice Smith");
      expect(user?.email).toBe("alice.smith@contoso.com");
      expect(user?.userName).toBe("alice@contoso.com");
      expect(user?.userId).toBe("29:user-123");
      expect(user?.isBot).toBe(false);
    });

    it.each([
      { userId: "28:other-bot", isBot: true },
      { userId: "29:user-123", isBot: false },
    ])("classifies cached user $userId as isBot $isBot", async ({
      userId,
      isBot,
    }) => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const state = createMockState();
      state.cache.set(`teams:aadObjectId:${userId}`, "aad-object-id-456");
      state.cache.set(
        "teams:userInfo:aad-object-id-456",
        JSON.stringify({
          email: "sender@contoso.com",
          fullName: "Sender",
          isBot: false,
          userId: "stale-user-id",
          userName: "sender@contoso.com",
        })
      );
      const mockChat = createMockChatInstance({ state });

      const mockApp = (
        adapter as unknown as {
          app: {
            initialize: ReturnType<typeof vi.fn>;
            graph: { call: ReturnType<typeof vi.fn> };
          };
        }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);
      mockApp.graph = { call: vi.fn() };

      await adapter.initialize(mockChat);

      const user = await adapter.getUser(userId);
      expect(mockApp.graph.call).not.toHaveBeenCalled();
      expect(user?.userId).toBe(userId);
      expect(user?.email).toBe("sender@contoso.com");
      expect(user?.isBot).toBe(isBot);
    });

    it("should return null when aadObjectId is not cached", async () => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const mockChat = createMockChatInstance();

      const mockApp = (
        adapter as unknown as {
          app: { initialize: ReturnType<typeof vi.fn> };
        }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);

      await adapter.initialize(mockChat);

      const user = await adapter.getUser("29:unknown-user");
      expect(user).toBeNull();
    });

    it("should return null when Graph call fails", async () => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const state = createMockState();
      state.cache.set("teams:aadObjectId:29:user-123", "aad-object-id-456");
      const mockChat = createMockChatInstance({ state });

      const mockApp = (
        adapter as unknown as {
          app: {
            initialize: ReturnType<typeof vi.fn>;
            graph: { call: ReturnType<typeof vi.fn> };
          };
        }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);
      mockApp.graph = {
        call: vi.fn(async () => {
          throw new Error("Forbidden");
        }),
      };

      await adapter.initialize(mockChat);

      const user = await adapter.getUser("29:user-123");
      expect(user).toBeNull();
    });

    it("should fall back to userPrincipalName when mail is missing", async () => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const state = createMockState();
      state.cache.set("teams:aadObjectId:29:user-123", "aad-object-id-456");
      const mockChat = createMockChatInstance({ state });

      const mockApp = (
        adapter as unknown as {
          app: {
            initialize: ReturnType<typeof vi.fn>;
            graph: { call: ReturnType<typeof vi.fn> };
          };
        }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);
      mockApp.graph = {
        call: vi.fn(async () => ({
          displayName: "Bob Jones",
          mail: null,
          userPrincipalName: "bob@contoso.com",
          id: "aad-object-id-456",
        })),
      };

      await adapter.initialize(mockChat);

      const user = await adapter.getUser("29:user-123");
      expect(user).not.toBeNull();
      expect(user?.fullName).toBe("Bob Jones");
      expect(user?.email).toBe("bob@contoso.com");
      expect(user?.userName).toBe("bob@contoso.com");
    });

    it("should look up the user in the tenant cached for them", async () => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const state = createMockState();
      state.cache.set("teams:aadObjectId:29:user-123", "aad-object-id-456");
      state.cache.set("teams:tenantId:29:user-123", "tenant-b");
      const mockChat = createMockChatInstance({ state });

      const mockApp = (
        adapter as unknown as {
          app: {
            initialize: ReturnType<typeof vi.fn>;
            graph: { call: ReturnType<typeof vi.fn> };
            graphFor: ReturnType<typeof vi.fn>;
          };
        }
      ).app;
      mockApp.initialize = vi.fn(async () => undefined);
      mockApp.graph = { call: vi.fn() };
      const tenantGraph = {
        call: vi.fn(async () => ({
          displayName: "Carol Tenant",
          mail: "carol@fabrikam.com",
          userPrincipalName: "carol@fabrikam.com",
          id: "aad-object-id-456",
        })),
      };
      mockApp.graphFor = vi.fn(() => tenantGraph);

      await adapter.initialize(mockChat);

      const user = await adapter.getUser("29:user-123");
      expect(mockApp.graphFor).toHaveBeenCalledWith("tenant-b");
      expect(mockApp.graph.call).not.toHaveBeenCalled();
      expect(user?.email).toBe("carol@fabrikam.com");
    });

    it("should return null when adapter is not initialized", async () => {
      const adapter = new TeamsAdapter({
        appId: "test",
        appPassword: "test",
        logger,
      });

      const user = await adapter.getUser("29:user-123");
      expect(user).toBeNull();
    });
  });
});

describe("card.action invoke ack", () => {
  it("returns a non-empty Adaptive Card invoke response so Teams does not retry", async () => {
    const adapter = createTeamsAdapter({
      appId: "test-app",
      appPassword: "test",
      logger,
    });
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    type CardActionHandler = (ctx: {
      activity: Record<string, unknown>;
    }) => Promise<unknown>;

    const app = (
      adapter as unknown as {
        app: {
          router: {
            select: (activity: Record<string, unknown>) => CardActionHandler[];
          };
        };
      }
    ).app;

    const activity = {
      conversation: { id: "19:abc@thread.tacv2" },
      from: { id: "29:user-1", name: "Ada" },
      id: "invoke-1",
      name: "adaptiveCard/action",
      serviceUrl: TEST_SERVICE_URL,
      type: "invoke",
      value: {
        action: {
          data: { actionId: "thumbs_up", value: JSON.stringify({ id: "x" }) },
          type: "Action.Submit",
        },
        trigger: "manual",
      },
    };

    const handlers = app.router.select(activity);
    expect(handlers.length).toBeGreaterThan(0);

    const response = await handlers[0]({ activity });

    expect(response).toEqual({
      statusCode: 200,
      type: "application/vnd.microsoft.activity.message",
      value: "OK",
    });
    expect(
      typeof (response as { value: unknown }).value === "string" &&
        (response as { value: string }).value.length > 0
    ).toBe(true);
    expect(chat.processAction).toHaveBeenCalledOnce();
  });
});

describe("feedback button clicks", () => {
  type InvokeHandler = (ctx: {
    activity: Record<string, unknown>;
  }) => Promise<unknown>;

  // Modeled on Microsoft's documented message/submitAction payload; no
  // captured traffic exists yet.
  function feedbackInvoke(actionValue: Record<string, unknown>) {
    return {
      channelId: "msteams",
      conversation: { conversationType: "personal", id: "a:1-dm" },
      from: { id: "29:user-1", name: "Ada", aadObjectId: "aad-user-1" },
      id: "invoke-feedback-1",
      name: "message/submitAction",
      replyToId: "1700000000000",
      serviceUrl: TEST_SERVICE_URL,
      type: "invoke",
      value: { actionName: "feedback", actionValue },
    };
  }

  async function setUp(adapterLogger: Logger = logger) {
    const adapter = createTeamsAdapter({
      appId: "test-app",
      appPassword: "test",
      logger: adapterLogger,
    });
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const app = (
      adapter as unknown as {
        app: {
          router: {
            select: (activity: Record<string, unknown>) => InvokeHandler[];
          };
        };
      }
    ).app;
    const click = async (activity: Record<string, unknown>) => {
      const [handler] = app.router.select(activity);
      if (!handler) {
        throw new Error(`No route for ${String(activity.name)}`);
      }
      return handler({ activity });
    };
    return { chat, click };
  }

  it("answers the invoke with a 200 and no body", async () => {
    const adapter = new TestTeamsAdapter({
      appId,
      appPassword: "test",
      logger,
    });
    const chat = createMockChatInstance();
    adapter.stubWebhookOptions(undefined);
    await adapter.initialize(chat);

    const response = await adapter.receive(
      feedbackInvoke({ reaction: "like", feedback: "" })
    );

    expect(response).toEqual({ status: 200 });
    expect(chat.processAction).toHaveBeenCalledOnce();
  });

  it("dispatches a thumbs up through onAction and returns nothing to the SDK", async () => {
    const { chat, click } = await setUp();

    const response = await click(
      feedbackInvoke({ reaction: "like", feedback: "" })
    );

    expect(response).toBeUndefined();
    expect(chat.processAction).toHaveBeenCalledOnce();
    expect(chat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "message_feedback",
        messageId: "1700000000000",
        user: expect.objectContaining({ userId: "29:user-1" }),
        value: "positive",
        values: undefined,
      }),
      undefined
    );
  });

  it("dispatches a thumbs down with the comment the user typed", async () => {
    const { chat, click } = await setUp();

    await click(
      feedbackInvoke({
        reaction: "dislike",
        feedback: JSON.stringify({ feedbackText: "The numbers were wrong." }),
      })
    );

    expect(chat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "message_feedback",
        value: "negative",
        values: { feedback: "The numbers were wrong." },
      }),
      undefined
    );
  });

  it("ignores a reaction Teams doesn't document, logging only the reaction", async () => {
    const debug = vi.fn();
    const spyLogger: Logger = {
      child: () => spyLogger,
      debug,
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const { chat, click } = await setUp(spyLogger);

    const response = await click(
      feedbackInvoke({
        reaction: "laugh",
        feedback: JSON.stringify({ feedbackText: "private comment" }),
      })
    );

    expect(response).toBeUndefined();
    expect(chat.processAction).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith(
      "Teams feedback with an unknown reaction",
      { reaction: "laugh" }
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain("private comment");
  });

  it.each([
    ["a string", "private comment", { type: "string", length: 15 }],
    ["a non-string", { feedbackText: "private comment" }, { type: "object" }],
  ])("dispatches without a comment and logs only the shape of %s feedback Teams doesn't document", async (_kind, feedback, shape) => {
    const debug = vi.fn();
    const spyLogger: Logger = {
      child: () => spyLogger,
      debug,
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const { chat, click } = await setUp(spyLogger);

    await click(feedbackInvoke({ reaction: "dislike", feedback }));

    expect(chat.processAction).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        actionId: "message_feedback",
        value: "negative",
        values: undefined,
      }),
      undefined
    );
    expect(debug).toHaveBeenCalledWith(
      "Teams feedback comment in an unrecognized format",
      shape
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain("private comment");
  });

  it("does not log an unrecognized comment for feedback sent without one or with a documented one", async () => {
    const debug = vi.fn();
    const spyLogger: Logger = {
      child: () => spyLogger,
      debug,
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const { chat, click } = await setUp(spyLogger);

    await click(feedbackInvoke({ reaction: "like", feedback: "" }));
    await click(
      feedbackInvoke({
        reaction: "like",
        feedback: JSON.stringify({ feedbackText: "Spot on." }),
      })
    );

    expect(chat.processAction).toHaveBeenCalledTimes(2);
    expect(debug).not.toHaveBeenCalledWith(
      "Teams feedback comment in an unrecognized format",
      expect.anything()
    );
  });

  it("logs a long or non-string reaction without its full value", async () => {
    const debug = vi.fn();
    const spyLogger: Logger = {
      child: () => spyLogger,
      debug,
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const { click } = await setUp(spyLogger);

    await click(feedbackInvoke({ reaction: "x".repeat(500), feedback: "" }));
    await click(feedbackInvoke({ reaction: { nested: true }, feedback: "" }));

    expect(debug).toHaveBeenCalledWith(
      "Teams feedback with an unknown reaction",
      { reaction: "x".repeat(32) }
    );
    expect(debug).toHaveBeenCalledWith(
      "Teams feedback with an unknown reaction",
      { reaction: "object" }
    );
  });
});

describe("subclass extensibility", () => {
  it("exposes protected members and methods to subclasses", () => {
    class TestSubclass extends TeamsAdapter {
      checkAccess() {
        // Compile-time check: if any of these revert to `private`, this fails to type-check.
        return [
          this.logger,
          this.formatConverter,
          this.handleMessageActivity,
        ] as const;
      }
    }
    expect(TestSubclass.prototype.checkAccess).toBeInstanceOf(Function);
  });
});

describe("card input values on actions", () => {
  class ActionTestAdapter extends TeamsAdapter {
    submitAsMessage(activity: unknown, data: Record<string, unknown>): void {
      this.handleMessageAction(activity as never, data as never);
    }

    submitAsInvoke(activity: unknown): Promise<void> {
      return this.handleAdaptiveCardAction({ activity } as never);
    }
  }

  const activity = {
    conversation: { conversationType: "personal", id: "19:abc" },
    from: { id: "29:user", name: "Ada" },
    id: "act-1",
    serviceUrl: TEST_SERVICE_URL,
  };

  async function createAdapter() {
    const chat = createMockChatInstance();
    const adapter = new ActionTestAdapter({
      appId: "test",
      appPassword: "test",
      logger,
    });
    await adapter.initialize(chat);
    return { adapter, chat };
  }

  const lastAction = (chat: ReturnType<typeof createMockChatInstance>) =>
    (chat.processAction as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0][0];

  it("reports the card's inputs on an Action.Submit message", async () => {
    const { adapter, chat } = await createAdapter();

    adapter.submitAsMessage(activity, {
      actionId: "approve",
      value: "plan-1",
      notes: "ship it",
      priority: 2,
    });

    const action = lastAction(chat);
    expect(action).toMatchObject({ actionId: "approve", value: "plan-1" });
    // Exact: toMatchObject would let the adapter's own keys leak in as inputs.
    expect(action.values).toEqual({ notes: "ship it", priority: "2" });
  });

  it("reports the card's inputs on an adaptive card invoke", async () => {
    const { adapter, chat } = await createAdapter();

    await adapter.submitAsInvoke({
      ...activity,
      value: { action: { data: { actionId: "approve", notes: "ship it" } } },
    });

    expect(lastAction(chat)).toMatchObject({
      actionId: "approve",
      values: { notes: "ship it" },
    });
  });

  it("leaves values absent when the card has no inputs", async () => {
    const { adapter, chat } = await createAdapter();

    adapter.submitAsMessage(activity, {
      actionId: "approve",
      value: "plan-1",
      msteams: { type: "task/fetch" },
    });

    expect(lastAction(chat).values).toBeUndefined();
  });

  it("delivers an auto-submit input named value, which only a button reserves", async () => {
    const { adapter, chat } = await createAdapter();

    // The auto-injected submit carries no button value, so `value` here can
    // only be a card input.
    adapter.submitAsMessage(activity, {
      actionId: "__auto_submit",
      value: "opt-1",
      priority: 2,
    });

    const events = (
      chat.processAction as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.map(([event]) => event);
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actionId: "value", value: "opt-1" }),
        expect.objectContaining({ actionId: "priority", value: "2" }),
      ])
    );
    for (const event of events) {
      expect(event.values).toEqual({ value: "opt-1", priority: "2" });
    }
  });

  it("reads a button click's inputs without taking the button's value as one", async () => {
    const { adapter, chat } = await createAdapter();

    adapter.submitAsMessage(activity, {
      actionId: "approve",
      value: "plan-1",
      notes: "ship it",
    });

    const action = lastAction(chat);
    expect(action.value).toBe("plan-1");
    expect(action.values).toEqual({ notes: "ship it" });
  });

  it("keeps only string and number input values", async () => {
    const { adapter, chat } = await createAdapter();

    adapter.submitAsMessage(activity, {
      actionId: "approve",
      notes: "ship it",
      priority: 2,
      toggle: true,
      cleared: null,
      tags: ["a"],
    });

    expect(lastAction(chat).values).toEqual({
      notes: "ship it",
      priority: "2",
    });
  });

  it("gives every fanned-out auto-submit action the whole form", async () => {
    const { adapter, chat } = await createAdapter();

    adapter.submitAsMessage(activity, {
      actionId: "__auto_submit",
      notes: "ship it",
      severity: "high",
    });

    const calls = (chat.processAction as unknown as ReturnType<typeof vi.fn>)
      .mock.calls;
    expect(calls).toHaveLength(2);
    for (const [event] of calls) {
      expect(event.values).toEqual({ notes: "ship it", severity: "high" });
    }
  });
});

describe("dynamic typeahead search invokes (application/search)", () => {
  const sampleSearchActivity = sampleSearchInvoke();
  const sampleUserId = sampleSearchActivity.from.id;

  const emptySearchResponse = {
    status: 200,
    body: {
      statusCode: 200,
      type: "application/vnd.microsoft.search.searchResponse",
      value: { results: [] },
    },
  };

  function searchResponse(results: { title: string; value: string }[]) {
    return {
      status: 200,
      body: { ...emptySearchResponse.body, value: { results } },
    };
  }

  function makeWebhookRequest(activity: Record<string, unknown>): Request {
    return new Request("https://example.com/api/webhooks/teams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(activity),
    });
  }

  function createSearchBot(botLogger: Logger = logger) {
    const adapter = new TestTeamsAdapter({
      appId,
      appPassword: "test",
      logger: botLogger,
    });
    const state = createMockState();
    const bot = new Chat({
      userName: "Chat SDK Demo",
      adapters: { teams: adapter },
      state,
      logger: botLogger,
    });
    return { adapter, bot, state };
  }

  function numberedOptions(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      label: `Person ${index}`,
      value: `user-${index}`,
    }));
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("routes verified application/search invokes through bot.onOptionsLoad and caches user context", async () => {
    const state = createMockState();
    const adapter = new TestTeamsAdapter({
      appId,
      appPassword: "test",
      logger,
      webhookVerifier: () => true,
    });
    adapter.stubUserToken();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("no network in tests"));
    const bot = new Chat({
      userName: "Chat SDK Demo",
      adapters: { teams: adapter },
      state,
      logger,
    });

    const received: unknown[] = [];
    bot.onOptionsLoad("assignee", async (event) => {
      received.push(event);
      return [
        { label: "Ada Lovelace", value: "user-ada" },
        { label: "Adam Smith", value: "user-adam" },
      ];
    });
    await bot.initialize();

    const response = await adapter.handleWebhook(
      makeWebhookRequest(sampleSearchActivity)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual({
      statusCode: 200,
      type: "application/vnd.microsoft.search.searchResponse",
      value: {
        results: [
          { title: "Ada Lovelace", value: "user-ada" },
          { title: "Adam Smith", value: "user-adam" },
        ],
      },
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      actionId: "assignee",
      adapter,
      query: "ada",
      raw: sampleSearchActivity,
      user: {
        userId: sampleUserId,
        userName: "Test User",
        fullName: "Test User",
        isBot: false,
        isMe: false,
      },
    });

    expect(await state.get(`teams:serviceUrl:${sampleUserId}`)).toBe(
      sampleSearchActivity.serviceUrl
    );
    expect(await state.get(`teams:aadObjectId:${sampleUserId}`)).toBe(
      "00000000-1111-2222-3333-444444444444"
    );
    expect(await state.get(`teams:tenantId:${sampleUserId}`)).toBe(
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects unverified application/search invokes without calling onOptionsLoad", async () => {
    const adapter = createTeamsAdapter({
      appId,
      appPassword: "test",
      logger,
      webhookVerifier: () => false,
    });
    const bot = new Chat({
      userName: "Chat SDK Demo",
      adapters: { teams: adapter },
      state: createMockState(),
      logger,
    });
    const handler = vi.fn().mockResolvedValue([]);
    bot.onOptionsLoad("assignee", handler);
    await bot.initialize();

    const response = await adapter.handleWebhook(
      makeWebhookRequest(sampleSearchActivity)
    );

    expect(response.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("flattens grouped options returned by bot.onOptionsLoad", async () => {
    const { adapter, bot } = createSearchBot();
    bot.onOptionsLoad("assignee", () => [
      { label: "Recent", options: [{ label: "Ada", value: "u-1" }] },
      { label: "All", options: [{ label: "Grace", value: "u-2" }] },
    ]);
    await bot.initialize();

    const response = await adapter.receive(sampleSearchActivity);

    expect(response).toStrictEqual(
      searchResponse([
        { title: "Ada", value: "u-1" },
        { title: "Grace", value: "u-2" },
      ])
    );
  });

  it("returns no more results than queryOptions.top asks for", async () => {
    const { adapter, bot } = createSearchBot();
    bot.onOptionsLoad("assignee", () => numberedOptions(40));
    await bot.initialize();

    expect(sampleSearchActivity.value.queryOptions.top).toBe(15);
    const response = await adapter.receive(sampleSearchActivity);

    expect(response).toStrictEqual(
      searchResponse(
        numberedOptions(15).map(({ label, value }) => ({ title: label, value }))
      )
    );
  });

  it("caps results at MAX_SEARCH_RESULTS when the invoke has no queryOptions.top", async () => {
    const { adapter, bot } = createSearchBot();
    bot.onOptionsLoad("assignee", () =>
      numberedOptions(MAX_SEARCH_RESULTS + 50)
    );
    await bot.initialize();

    const response = await adapter.receive({
      ...sampleSearchActivity,
      value: { dataset: "assignee", queryText: "ada" },
    });

    expect(response).toStrictEqual(
      searchResponse(
        numberedOptions(MAX_SEARCH_RESULTS).map(({ label, value }) => ({
          title: label,
          value,
        }))
      )
    );
  });

  it("returns a 200 empty results response when no handler matches", async () => {
    const testLogger = createMockLogger();
    const { adapter, bot } = createSearchBot(testLogger);
    const otherDataset = vi.fn().mockReturnValue([{ label: "X", value: "x" }]);
    bot.onOptionsLoad("reviewer", otherDataset);
    await bot.initialize();

    const response = await adapter.receive(sampleSearchActivity);

    expect(response).toStrictEqual(emptySearchResponse);
    expect(otherDataset).not.toHaveBeenCalled();
    expect(testLogger.debug).toHaveBeenCalledWith(
      "Teams card.search returned no options",
      { actionId: "assignee" }
    );
    expect(testLogger.error).not.toHaveBeenCalled();
  });

  it("returns a 200 empty results response when an onOptionsLoad handler throws", async () => {
    const testLogger = createMockLogger();
    const { adapter, bot } = createSearchBot(testLogger);
    const failure = new Error("boom");
    bot.onOptionsLoad("assignee", () => {
      throw failure;
    });
    await bot.initialize();

    const response = await adapter.receive(sampleSearchActivity);

    expect(response).toStrictEqual(emptySearchResponse);
    expect(testLogger.error).toHaveBeenCalledTimes(1);
    expect(testLogger.error).toHaveBeenCalledWith(
      "Options load handler error",
      { actionId: "assignee", error: failure }
    );
  });

  it("returns a 200 empty results response when an onOptionsLoad handler rejects", async () => {
    const testLogger = createMockLogger();
    const { adapter, bot } = createSearchBot(testLogger);
    const failure = new Error("lookup failed");
    bot.onOptionsLoad("assignee", async () => {
      throw failure;
    });
    await bot.initialize();

    const response = await adapter.receive(sampleSearchActivity);

    expect(response).toStrictEqual(emptySearchResponse);
    expect(testLogger.error).toHaveBeenCalledWith(
      "Options load handler error",
      { actionId: "assignee", error: failure }
    );
  });

  it("logs and returns a 200 empty results response when processOptionsLoad rejects", async () => {
    const testLogger = createMockLogger();
    const adapter = new TestTeamsAdapter({
      appId,
      appPassword: "test",
      logger: testLogger,
    });
    const chat = createMockChatInstance();
    const failure = new Error("boom");
    (chat.processOptionsLoad as ReturnType<typeof vi.fn>).mockRejectedValue(
      failure
    );
    adapter.stubWebhookOptions(undefined);
    await adapter.initialize(chat);

    const response = await adapter.receive(sampleSearchActivity);

    expect(response).toStrictEqual(emptySearchResponse);
    expect(testLogger.error).toHaveBeenCalledWith("Teams card.search failed", {
      actionId: "assignee",
      error: failure,
    });
  });

  it("returns a 200 empty results response when the handler outlasts the response budget", async () => {
    vi.useFakeTimers();
    const testLogger = createMockLogger();
    const { adapter, bot } = createSearchBot(testLogger);
    let enterHandler: () => void = () => {};
    const handlerEntered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    bot.onOptionsLoad("assignee", () => {
      enterHandler();
      return new Promise<never>(() => {});
    });
    await bot.initialize();

    let settled = false;
    const pending = adapter.receive(sampleSearchActivity).then((response) => {
      settled = true;
      return response;
    });
    await handlerEntered;

    await vi.advanceTimersByTimeAsync(SEARCH_INVOKE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toStrictEqual(emptySearchResponse);
    // 2500 is the budget the docs state; keep the literal so they stay in step.
    expect(testLogger.warn).toHaveBeenCalledWith(
      "Teams card.search timed out",
      { actionId: "assignee", timeoutMs: 2500 }
    );
  });

  it("logs a processOptionsLoad rejection that arrives after the response budget", async () => {
    vi.useFakeTimers();
    const testLogger = createMockLogger();
    const adapter = new TestTeamsAdapter({
      appId,
      appPassword: "test",
      logger: testLogger,
    });
    const chat = createMockChatInstance();
    let rejectLoad: (error: Error) => void = () => {};
    let startLoad: () => void = () => {};
    const loadStarted = new Promise<void>((resolve) => {
      startLoad = resolve;
    });
    (chat.processOptionsLoad as ReturnType<typeof vi.fn>).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectLoad = reject;
          startLoad();
        })
    );
    adapter.stubWebhookOptions(undefined);
    await adapter.initialize(chat);

    const pending = adapter.receive(sampleSearchActivity);
    await loadStarted;
    await vi.advanceTimersByTimeAsync(SEARCH_INVOKE_TIMEOUT_MS);
    expect(await pending).toStrictEqual(emptySearchResponse);
    expect(testLogger.error).not.toHaveBeenCalled();

    const failure = new Error("late failure");
    rejectLoad(failure);
    await vi.advanceTimersByTimeAsync(0);

    expect(testLogger.error).toHaveBeenCalledTimes(1);
    expect(testLogger.error).toHaveBeenCalledWith(
      "Teams card.search failed after timeout",
      { actionId: "assignee", error: failure }
    );
  });

  it("returns the handler's options when it answers inside the response budget", async () => {
    vi.useFakeTimers();
    const testLogger = createMockLogger();
    const { adapter, bot } = createSearchBot(testLogger);
    let enterHandler: () => void = () => {};
    const handlerEntered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    bot.onOptionsLoad("assignee", () => {
      enterHandler();
      return new Promise((resolve) => {
        setTimeout(
          () => resolve([{ label: "Ada", value: "user-ada" }]),
          SEARCH_INVOKE_TIMEOUT_MS - 1
        );
      });
    });
    await bot.initialize();

    const pending = adapter.receive(sampleSearchActivity);
    await handlerEntered;
    await vi.advanceTimersByTimeAsync(SEARCH_INVOKE_TIMEOUT_MS - 1);

    expect(await pending).toStrictEqual(
      searchResponse([{ title: "Ada", value: "user-ada" }])
    );
    expect(testLogger.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns empty results without calling handlers when the invoke has no usable dataset", async () => {
    const testLogger = createMockLogger();
    const { adapter, bot } = createSearchBot(testLogger);
    const catchAll = vi
      .fn()
      .mockReturnValue([{ label: "Fallback", value: "fallback" }]);
    bot.onOptionsLoad(catchAll);
    await bot.initialize();

    const invalidValues = [
      undefined,
      "invalid",
      { queryText: "ada" },
      { dataset: 123, queryText: "ada" },
      { dataset: "", queryText: "ada" },
    ];

    for (const value of invalidValues) {
      const response = await adapter.receive({
        ...sampleSearchActivity,
        value,
      });
      expect(response).toStrictEqual(emptySearchResponse);
    }

    expect(catchAll).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(testLogger.debug)
        .mock.calls.filter(
          ([message]) =>
            message === "Ignoring Teams card.search without a dataset"
        )
    ).toHaveLength(invalidValues.length);
  });

  it("dispatches with an empty query when queryText and queryOptions are malformed", async () => {
    const { adapter, bot } = createSearchBot();
    const seen: Array<{ actionId: string; query: string }> = [];
    bot.onOptionsLoad((event) => {
      seen.push({ actionId: event.actionId, query: event.query });
      return [{ label: "Fallback", value: "fallback" }];
    });
    await bot.initialize();

    const response = await adapter.receive({
      ...sampleSearchActivity,
      value: { dataset: "assignee", queryText: null, queryOptions: "invalid" },
    });

    expect(response).toStrictEqual(
      searchResponse([{ title: "Fallback", value: "fallback" }])
    );
    expect(seen).toStrictEqual([{ actionId: "assignee", query: "" }]);
  });

  it("writes user context once for repeated search invokes inside the refresh interval", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-15T12:00:00.000Z"));
    const { adapter, bot, state } = createSearchBot();
    bot.onOptionsLoad("assignee", () => []);
    await bot.initialize();
    const contextWrites = () =>
      vi
        .mocked(state.set)
        .mock.calls.filter(([key]) => key.startsWith("teams:"));

    await adapter.receive(sampleSearchActivity);
    const firstWrites = contextWrites().map(([key]) => key);
    expect(firstWrites).toStrictEqual([
      `teams:serviceUrl:${sampleUserId}`,
      `teams:aadObjectId:${sampleUserId}`,
      `teams:tenantId:${sampleUserId}`,
    ]);

    vi.setSystemTime(Date.now() + SEARCH_CONTEXT_REFRESH_INTERVAL_MS - 1);
    await adapter.receive({
      ...sampleSearchActivity,
      value: { ...sampleSearchActivity.value, queryText: "ada l" },
    });
    expect(contextWrites()).toHaveLength(firstWrites.length);

    vi.setSystemTime(Date.now() + 1);
    await adapter.receive(sampleSearchActivity);
    expect(contextWrites().map(([key]) => key)).toStrictEqual([
      ...firstWrites,
      ...firstWrites,
    ]);
  });

  it("writes user context for another conversation or user inside the refresh interval", async () => {
    const { adapter, bot, state } = createSearchBot();
    bot.onOptionsLoad("assignee", () => []);
    await bot.initialize();
    const userContextWrites = () =>
      vi
        .mocked(state.set)
        .mock.calls.filter(([key]) => key.endsWith(`:${sampleUserId}`)).length;

    await adapter.receive(sampleSearchActivity);
    const writesPerInvoke = userContextWrites();
    expect(writesPerInvoke).toBe(3);

    await adapter.receive({
      ...sampleSearchActivity,
      conversation: {
        ...(sampleSearchActivity.conversation as Record<string, unknown>),
        id: "19:another-channel@thread.tacv2",
      },
    });
    expect(userContextWrites()).toBe(writesPerInvoke * 2);

    await adapter.receive({
      ...sampleSearchActivity,
      from: {
        ...sampleSearchActivity.from,
        aadObjectId: "99999999-1111-2222-3333-444444444444",
        id: "29:another-user",
      },
    });

    expect(await state.get("teams:aadObjectId:29:another-user")).toBe(
      "99999999-1111-2222-3333-444444444444"
    );
  });

  it("writes a user's context again once the tracked pairs are reset", async () => {
    const { adapter, bot, state } = createSearchBot();
    bot.onOptionsLoad("assignee", () => []);
    await bot.initialize();
    const userContextWrites = () =>
      vi
        .mocked(state.set)
        .mock.calls.filter(([key]) => key.endsWith(`:${sampleUserId}`)).length;
    const searchFrom = (id: string) =>
      adapter.receive({
        ...sampleSearchActivity,
        from: { ...sampleSearchActivity.from, id },
      });

    // Fill the remaining tracked pairs without the SDK pipeline, which is too
    // slow to drive this many times inside the test timeout.
    const internals = adapter as unknown as {
      cacheSearchUserContext: (activity: unknown) => void;
    };

    await searchFrom(sampleUserId);
    for (let index = 1; index < SEARCH_CONTEXT_MAX_TRACKED; index++) {
      internals.cacheSearchUserContext({
        ...sampleSearchActivity,
        from: { ...sampleSearchActivity.from, id: `29:filler-${index}` },
      });
    }
    await searchFrom(sampleUserId);
    expect(userContextWrites()).toBe(3);

    await searchFrom("29:one-more-user");
    await searchFrom(sampleUserId);
    expect(userContextWrites()).toBe(6);
  });

  it("preserves raw channelData.tenant.id when conversation.tenantId differs", async () => {
    const { adapter, bot } = createSearchBot();
    let observedRaw: unknown;
    bot.onOptionsLoad("assignee", (event) => {
      observedRaw = event.raw;
      return [];
    });
    await bot.initialize();

    const sharedChannelInvoke = {
      ...sampleSearchActivity,
      conversation: {
        ...(sampleSearchActivity.conversation as Record<string, unknown>),
        tenantId: "host-tenant-id",
      },
      channelData: {
        ...(sampleSearchActivity.channelData as Record<string, unknown>),
        tenant: { id: "guest-tenant-id" },
      },
    };

    await adapter.receive(sharedChannelInvoke);

    expect(
      (observedRaw as { channelData?: { tenant?: { id?: string } } })
        ?.channelData?.tenant?.id
    ).toBe("guest-tenant-id");
  });
});

describe("link unfurling invokes (composeExtension/queryLink)", () => {
  const sampleQueryLinkActivity = sampleQueryLinkInvoke();
  const sampleUserId = sampleQueryLinkActivity.from.id;

  const emptyUnfurlResponse = {
    status: 200,
    body: {
      composeExtension: {
        attachmentLayout: "list",
        attachments: [],
        type: "result",
      },
    },
  };

  function makeWebhookRequest(activity: Record<string, unknown>): Request {
    return new Request("https://example.com/api/webhooks/teams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(activity),
    });
  }

  function createUnfurlBot(
    onLinkUnfurl?: Parameters<typeof createTeamsAdapter>[0] extends infer C
      ? C extends { onLinkUnfurl?: infer H }
        ? H
        : never
      : never,
    botLogger: Logger = logger
  ) {
    const adapter = new TestTeamsAdapter({
      appId,
      appPassword: "test",
      logger: botLogger,
      ...(onLinkUnfurl ? { onLinkUnfurl } : {}),
    });
    const state = createMockState();
    const bot = new Chat({
      userName: "Chat SDK Demo",
      adapters: { teams: adapter },
      state,
      logger: botLogger,
    });
    return { adapter, bot, state };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("routes verified composeExtension/queryLink invokes through config.onLinkUnfurl and caches user context", async () => {
    const state = createMockState();
    const received: unknown[] = [];
    const adapter = new TestTeamsAdapter({
      appId,
      appPassword: "test",
      logger,
      webhookVerifier: () => true,
      onLinkUnfurl: async (event) => {
        received.push(event);
        return {
          card: Card({
            title: "Checkout Button",
            width: "full",
            children: [
              Fields([
                Field({ label: "Visitors", value: "1,240" }),
                Field({ label: "Clicks", value: "4,812" }),
              ]),
              CardText("Snapshot as of posting.", { style: "muted" }),
            ],
          }),
          preview: {
            imageUrl: "https://cdn.example.com/logo.png",
            text: "View feature metrics",
            title: "Checkout Button",
          },
        };
      },
    });
    adapter.stubUserToken();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("no network in tests"));
    const bot = new Chat({
      userName: "Chat SDK Demo",
      adapters: { teams: adapter },
      state,
      logger,
    });
    await bot.initialize();

    const response = await adapter.handleWebhook(
      makeWebhookRequest(sampleQueryLinkActivity)
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      composeExtension: {
        attachmentLayout: string;
        attachments: Array<{
          content: Record<string, unknown>;
          contentType: string;
          preview?: { content: Record<string, unknown>; contentType: string };
        }>;
        type: string;
      };
    };
    expect(body.composeExtension.type).toBe("result");
    expect(body.composeExtension.attachmentLayout).toBe("list");
    expect(body.composeExtension.attachments).toHaveLength(1);
    expect(body.composeExtension.attachments[0]?.contentType).toBe(
      "application/vnd.microsoft.card.adaptive"
    );
    expect(body.composeExtension.attachments[0]?.content).toMatchObject({
      type: "AdaptiveCard",
      version: "1.5",
      msteams: { width: "full" },
    });
    expect(body.composeExtension.attachments[0]?.preview).toStrictEqual({
      contentType: "application/vnd.microsoft.card.thumbnail",
      content: {
        images: [{ url: "https://cdn.example.com/logo.png" }],
        text: "View feature metrics",
        title: "Checkout Button",
      },
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      adapter,
      raw: sampleQueryLinkActivity,
      url: "https://app.example.com/features/checkout-button",
      user: {
        userId: sampleUserId,
        userName: "Test User",
        fullName: "Test User",
        isBot: false,
        isMe: false,
      },
    });

    expect(await state.get(`teams:serviceUrl:${sampleUserId}`)).toBe(
      sampleQueryLinkActivity.serviceUrl
    );
    expect(await state.get(`teams:aadObjectId:${sampleUserId}`)).toBe(
      "00000000-1111-2222-3333-444444444444"
    );
    expect(await state.get(`teams:tenantId:${sampleUserId}`)).toBe(
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("requires an explicit tool scope after an async hop in onLinkUnfurl", async () => {
    let results: PromiseSettledResult<unknown>[] = [];
    const { adapter, bot } = createUnfurlBot(async () => {
      await Promise.resolve();
      results = await Promise.allSettled([
        read(),
        read(otherChannel),
        read(threadId),
      ]);
      return null;
    });
    const { serviceUrl, conversation } = sampleQueryLinkActivity;
    const threadId = adapter.encodeThreadId({
      conversationId: conversation.id,
      serviceUrl,
    });
    const otherChannel = adapter.encodeThreadId({
      conversationId: "19:other@thread.tacv2",
      serviceUrl,
    });
    function read(scope?: string) {
      const tools = createChatTools({ chat: bot, scope, preset: "reader" });
      return tools.fetchMessages?.execute?.(
        { threadId, limit: 1, direction: "backward" },
        { toolCallId: "unfurl", messages: [], context: {} }
      );
    }
    const fetchMessages = vi
      .spyOn(adapter, "fetchMessages")
      .mockResolvedValue({ messages: [] });
    await bot.initialize();

    await adapter.receive(sampleQueryLinkActivity);

    expect(results).toMatchObject([
      {
        status: "rejected",
        reason: { message: expect.stringContaining("no conversation scope") },
      },
      {
        status: "rejected",
        reason: { message: expect.stringContaining("tools are scoped to") },
      },
      { status: "fulfilled", value: { messages: [] } },
    ]);
    expect(fetchMessages).toHaveBeenCalledTimes(1);
  });

  it("rejects unverified composeExtension/queryLink invokes without calling onLinkUnfurl", async () => {
    const handler = vi.fn().mockResolvedValue(Card({ title: "Nope" }));
    const adapter = createTeamsAdapter({
      appId,
      appPassword: "test",
      logger,
      onLinkUnfurl: handler,
      webhookVerifier: () => false,
    });
    const bot = new Chat({
      userName: "Chat SDK Demo",
      adapters: { teams: adapter },
      state: createMockState(),
      logger,
    });
    await bot.initialize();

    const response = await adapter.handleWebhook(
      makeWebhookRequest(sampleQueryLinkActivity)
    );

    expect(response.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns an empty 200 composeExtension result when no onLinkUnfurl callback is configured", async () => {
    const { adapter, bot } = createUnfurlBot();
    await bot.initialize();

    const response = await adapter.receive(sampleQueryLinkActivity);

    expect(response).toStrictEqual(emptyUnfurlResponse);
  });

  it("returns an empty 200 composeExtension result when onLinkUnfurl returns null or undefined", async () => {
    const testLogger = createMockLogger();
    const { adapter: undefAdapter, bot: undefBot } = createUnfurlBot(
      () => undefined,
      testLogger
    );
    await undefBot.initialize();
    expect(await undefAdapter.receive(sampleQueryLinkActivity)).toStrictEqual(
      emptyUnfurlResponse
    );

    const { adapter: nullAdapter, bot: nullBot } = createUnfurlBot(
      () => null,
      testLogger
    );
    await nullBot.initialize();
    expect(await nullAdapter.receive(sampleQueryLinkActivity)).toStrictEqual(
      emptyUnfurlResponse
    );
    expect(testLogger.error).not.toHaveBeenCalled();
  });

  it("returns an empty 200 result and skips onLinkUnfurl when value.url is missing", async () => {
    const handler = vi.fn().mockResolvedValue(Card({ title: "Unused" }));
    const { adapter, bot } = createUnfurlBot(handler);
    await bot.initialize();

    const response = await adapter.receive({
      ...sampleQueryLinkActivity,
      value: {},
    });

    expect(response).toStrictEqual(emptyUnfurlResponse);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns an empty 200 result and logs only the host when onLinkUnfurl throws", async () => {
    const testLogger = createMockLogger();
    const { adapter, bot } = createUnfurlBot(({ url }) => {
      throw new Error(`Could not preview ${url}`);
    }, testLogger);
    await bot.initialize();

    const response = await adapter.receive(sampleQueryLinkActivity);

    expect(response).toStrictEqual(emptyUnfurlResponse);
    expect(testLogger.error).toHaveBeenCalledExactlyOnceWith(
      "Teams message.ext.query-link failed",
      { host: "app.example.com" }
    );
  });

  it("returns an empty 200 result when onLinkUnfurl rejects asynchronously", async () => {
    const testLogger = createMockLogger();
    const { adapter, bot } = createUnfurlBot(
      vi.fn().mockRejectedValue(new Error("transport err")),
      testLogger
    );
    await bot.initialize();

    const response = await adapter.receive(sampleQueryLinkActivity);

    expect(response).toStrictEqual(emptyUnfurlResponse);
    expect(testLogger.error).toHaveBeenCalledExactlyOnceWith(
      "Teams message.ext.query-link failed",
      { host: "app.example.com" }
    );
  });

  it("returns an empty 200 result and logs when onLinkUnfurl returns an invalid card", async () => {
    const testLogger = createMockLogger();
    const { adapter, bot } = createUnfurlBot(
      () => ({}) as unknown as ReturnType<typeof Card>,
      testLogger
    );
    await bot.initialize();

    const response = await adapter.receive(sampleQueryLinkActivity);

    expect(response).toStrictEqual(emptyUnfurlResponse);
    expect(testLogger.error).toHaveBeenCalledWith(
      "Teams message.ext.query-link returned an invalid card",
      expect.objectContaining({ host: "app.example.com" })
    );
  });

  it("returns an empty 200 result when onLinkUnfurl exceeds LINK_UNFURL_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    const testLogger = createMockLogger();
    let rejectLate: ((err: Error) => void) | undefined;
    const { adapter, bot } = createUnfurlBot(
      () =>
        new Promise((_resolve, reject) => {
          rejectLate = reject;
        }),
      testLogger
    );
    await bot.initialize();

    const pending = adapter.receive(sampleQueryLinkActivity);
    await vi.advanceTimersByTimeAsync(LINK_UNFURL_TIMEOUT_MS);
    const response = await pending;

    expect(response).toStrictEqual(emptyUnfurlResponse);
    expect(testLogger.warn).toHaveBeenCalledWith(
      "Teams message.ext.query-link timed out",
      expect.objectContaining({
        host: "app.example.com",
        timeoutMs: LINK_UNFURL_TIMEOUT_MS,
      })
    );

    rejectLate?.(new Error("too late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(testLogger.error).toHaveBeenCalledExactlyOnceWith(
      "Teams message.ext.query-link failed after timeout",
      { host: "app.example.com" }
    );
  });

  it("preserves raw channelData.tenant.id when conversation.tenantId differs", async () => {
    let observedRaw: unknown;
    const { adapter, bot } = createUnfurlBot((event) => {
      observedRaw = event.raw;
      return Card({ title: "OK" });
    });
    await bot.initialize();

    const sharedChannelInvoke = {
      ...sampleQueryLinkActivity,
      conversation: {
        ...(sampleQueryLinkActivity.conversation as Record<string, unknown>),
        tenantId: "host-tenant-id",
      },
      channelData: {
        ...(sampleQueryLinkActivity.channelData as Record<string, unknown>),
        tenant: { id: "guest-tenant-id" },
      },
    };

    await adapter.receive(sharedChannelInvoke);

    expect(
      (observedRaw as { channelData?: { tenant?: { id?: string } } })
        ?.channelData?.tenant?.id
    ).toBe("guest-tenant-id");
  });
});
