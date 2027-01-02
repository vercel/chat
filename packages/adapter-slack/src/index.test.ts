/**
 * Tests for the Slack adapter - webhook handling, message operations, and format conversion.
 */

import { createHmac, randomBytes } from "node:crypto";
import {
  type AttachmentTransport,
  AuthenticationError,
  ValidationError,
} from "@chat-adapter/shared";
import {
  connectWebhookContract,
  createMockChatInstance,
  createMockLogger,
  createMockState,
  markdownFallbackCases,
  mockLogger,
  threadIdContract,
} from "@chat-adapter/tests";
import { WebClient } from "@slack/web-api";
import type {
  AdapterPostableMessage,
  ChatInstance,
  Logger,
  Message,
  StateAdapter,
  StreamChunk,
} from "chat";
import {
  Actions,
  Button,
  Card,
  CardText,
  Chat,
  DEFAULT_MAX_INCOMING_PARSE_LENGTH,
  Field,
  Fields,
  Image,
  Select,
  SelectOption,
  stringifyMarkdown,
  ThreadImpl,
} from "chat";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import datePicker from "../fixtures/date-picker.fixture.json";
import listLinks from "../fixtures/list-links.json";
import multiValueSubmission from "../fixtures/multi-value-submission.json";
import slackConnectViewSubmission from "../fixtures/slack-connect-view-submission.json";
import { cardToBlockKit, cardToFallbackText } from "./cards";
import type {
  SlackAdapterConfig,
  SlackEvent,
  SlackInstallation,
  SlackMessageBlock,
  SlackThreadId,
} from "./index";
import {
  buildFeedbackButtonsBlock,
  createSlackAdapter,
  SlackAdapter,
} from "./index";
import { SlackFormatConverter } from "./markdown";
import { incomingMessage } from "./test-fixtures";

const FILE_ID_PATTERN = /^file-/;
const ANY_TEXT_PATTERN = /./;

// Captures guarded file downloads at the transport seam; the resolved
// per-hop headers show which token (if any) each hop would send.
class TransportSlackAdapter extends SlackAdapter {
  readonly fileTransport = vi.fn(async () =>
    incomingMessage(Buffer.from("file-bytes"), {
      headers: { "content-type": "application/octet-stream" },
    })
  );

  protected override createFileTransport(): AttachmentTransport {
    return this.fileTransport;
  }
}

// Mock @slack/socket-mode
const mockSocketStart = vi.fn().mockResolvedValue({});
const mockSocketDisconnect = vi.fn().mockResolvedValue(undefined);
const mockSocketOn = vi.fn();

vi.mock("@slack/socket-mode", () => {
  return {
    SocketModeClient: class MockSocketModeClient {
      start = mockSocketStart;
      disconnect = mockSocketDisconnect;
      on = mockSocketOn;
      constructor(_opts: Record<string, unknown>) {
        MockSocketModeClient.lastOpts = _opts;
      }
      static lastOpts: Record<string, unknown> = {};
    },
  };
});

// ============================================================================
// Test Helpers
// ============================================================================

function createSlackSignature(
  body: string,
  secret: string,
  timestamp: number
): string {
  const sigBasestring = `v0:${timestamp}:${body}`;
  return `v0=${createHmac("sha256", secret).update(sigBasestring).digest("hex")}`;
}

function createWebhookRequest(
  body: string,
  secret: string,
  options?: {
    timestampOffset?: number;
    contentType?: string;
    headers?: Record<string, string>;
  }
): Request {
  const timestamp =
    Math.floor(Date.now() / 1000) + (options?.timestampOffset ?? 0);
  const signature = createSlackSignature(body, secret, timestamp);

  return new Request("https://example.com/webhook", {
    method: "POST",
    headers: {
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": signature,
      "content-type": options?.contentType ?? "application/json",
      ...options?.headers,
    },
    body,
  });
}

function mockUserLookup(adapter: SlackAdapter) {
  mockClientMethod(
    adapter,
    "users.info",
    vi.fn(async ({ user }: { user: string }) => ({
      ok: true,
      user: { name: user === "U_BOT" ? "Test Bot" : "Alice" },
    }))
  );
}

async function dispatchWebhook(
  body: string,
  signingSecret: string,
  contentType = "application/json"
) {
  const request = createWebhookRequest(body, signingSecret, { contentType });
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    botUserId: "U_BOT",
    signingSecret,
    logger: mockLogger,
  });
  const chat = createMockChatInstance();
  await adapter.initialize(chat);
  mockUserLookup(adapter);
  mockClientMethod(
    adapter,
    "conversations.replies",
    vi.fn().mockResolvedValue({
      ok: true,
      messages: [{ ts: "1234567890.123456" }],
    })
  );

  const tasks: Promise<unknown>[] = [];
  const response = await adapter.handleWebhook(request, {
    waitUntil: (task) => tasks.push(task),
  });
  await Promise.all(tasks);
  return { chat, response };
}

function resolveMessage(message: Message | (() => Promise<Message>)) {
  return typeof message === "function" ? message() : message;
}

// ============================================================================
// Factory Function Tests
// ============================================================================

describe("createSlackAdapter", () => {
  it("creates a SlackAdapter instance", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    expect(adapter).toBeInstanceOf(SlackAdapter);
    expect(adapter.name).toBe("slack");
  });

  it("sets default userName to 'bot'", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    expect(adapter.userName).toBe("bot");
  });

  it("uses provided userName", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
      userName: "custombot",
    });
    expect(adapter.userName).toBe("custombot");
  });

  it("stores botUserId when provided", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
      botUserId: "U12345",
    });
    expect(adapter.botUserId).toBe("U12345");
  });
});

// ============================================================================
// Constructor env var resolution
// ============================================================================

describe("constructor env var resolution", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("SLACK_")) {
        delete process.env[key];
      }
    }
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("should throw when signingSecret is missing and env var not set", () => {
    expect(() => new SlackAdapter({})).toThrow(
      "signingSecret or webhookVerifier is required"
    );
  });

  it("should not throw when webhookVerifier is provided without signingSecret", () => {
    const adapter = new SlackAdapter({
      webhookVerifier: () => true,
    });
    expect(adapter).toBeInstanceOf(SlackAdapter);
  });

  it("should resolve signingSecret from SLACK_SIGNING_SECRET env var", () => {
    process.env.SLACK_SIGNING_SECRET = "env-signing-secret";
    const adapter = new SlackAdapter();
    expect(adapter).toBeInstanceOf(SlackAdapter);
  });

  it("should resolve botToken from SLACK_BOT_TOKEN in zero-config mode", () => {
    process.env.SLACK_SIGNING_SECRET = "env-signing-secret";
    process.env.SLACK_BOT_TOKEN = "xoxb-env-token";
    const adapter = new SlackAdapter();
    expect(adapter).toBeInstanceOf(SlackAdapter);
  });

  it("keeps SLACK_BOT_TOKEN env fallback when only non-auth config is passed", async () => {
    process.env.SLACK_SIGNING_SECRET = "env-signing-secret";
    process.env.SLACK_BOT_TOKEN = "xoxb-env-token";
    const adapter = createSlackAdapter({ agentView: true });
    mockClientMethod(
      adapter,
      "assistant.threads.setSuggestedPrompts",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setSuggestedPrompts("C1", undefined, [
      { title: "t", message: "m" },
    ]);

    const client = getClient(adapter);
    expect(client.assistant.threads.setSuggestedPrompts).toHaveBeenCalledWith(
      expect.objectContaining({ token: "xoxb-env-token" })
    );
  });

  it("disables SLACK_BOT_TOKEN env fallback when another auth field is passed", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-env-token";
    const adapter = createSlackAdapter({
      signingSecret: "config-secret",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: mockLogger,
    });

    // Multi-workspace mode: no bot token resolvable outside a request context.
    await expect(
      adapter.setSuggestedPrompts("C1", undefined, [])
    ).rejects.toThrow();
  });

  it("disables SLACK_BOT_TOKEN env fallback for a signingSecret-only config (multi-workspace)", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-env-token";
    const adapter = createSlackAdapter({
      signingSecret: "config-secret",
      logger: mockLogger,
    });

    // Explicit-secret configs stay multi-workspace even when the environment
    // carries a bot token (as CI does).
    await expect(
      adapter.setSuggestedPrompts("C1", undefined, [])
    ).rejects.toThrow();
  });

  it("should prefer config values over env vars", async () => {
    process.env.SLACK_SIGNING_SECRET = "env-secret";
    const adapter = new SlackAdapter({
      signingSecret: "config-secret",
      logger: mockLogger,
    });
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "test",
    });
    const accepted = await adapter.handleWebhook(
      createWebhookRequest(body, "config-secret")
    );
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ challenge: "test" });

    const rejected = await adapter.handleWebhook(
      createWebhookRequest(body, "env-secret")
    );
    expect(rejected.status).toBe(401);
  });
});

// ============================================================================
// Thread ID Encoding/Decoding Tests
// ============================================================================

const threadIdAdapter = createSlackAdapter({
  botToken: "xoxb-test-token",
  signingSecret: "test-secret",
  logger: mockLogger,
});

threadIdContract<SlackThreadId>({
  name: "slack",
  encode: (d) => threadIdAdapter.encodeThreadId(d),
  decode: (id) => threadIdAdapter.decodeThreadId(id),
  cases: [
    {
      decoded: { channel: "C12345", threadTs: "1234567890.123456" },
      encoded: "slack:C12345:1234567890.123456",
    },
    // Top-level (non-threaded) messages encode with an empty threadTs.
    { decoded: { channel: "C12345", threadTs: "" }, encoded: "slack:C12345:" },
  ],
  invalidIds: [
    ["invalid", ValidationError],
    ["slack", ValidationError],
    ["teams:C12345:123", ValidationError],
    ["slack:A:B:C:D", ValidationError],
  ],
  channelIdFromThreadId: {
    fn: (id) => threadIdAdapter.channelIdFromThreadId(id),
    cases: [
      ["slack:C123:1234567890.000000", "slack:C123"],
      ["slack:C456:", "slack:C456"],
    ],
  },
  isDM: {
    fn: (id) => threadIdAdapter.isDM(id),
    dmThreadId: "slack:D12345:1234567890.123456",
    nonDmThreadId: "slack:C12345:1234567890.123456",
  },
});

describe("decodeThreadId edge cases", () => {
  it("decodes channel-only ID (no threadTs)", () => {
    const result = threadIdAdapter.decodeThreadId("slack:C12345");
    expect(result).toEqual({
      channel: "C12345",
      threadTs: "",
    });
  });
});

describe("isDM edge cases", () => {
  it("returns false for private channels (G prefix)", () => {
    expect(threadIdAdapter.isDM("slack:G12345:1234567890.123456")).toBe(false);
  });
});

// ============================================================================
// Webhook Signature Verification Tests
// ============================================================================

describe("handleWebhook - signature verification", () => {
  const secret = "test-signing-secret";
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: secret,
    logger: mockLogger,
  });

  it("rejects requests without timestamp header", async () => {
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "x-slack-signature": "v0=invalid",
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "url_verification" }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("rejects requests without signature header", async () => {
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)),
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "url_verification" }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("rejects requests with invalid signature", async () => {
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)),
        "x-slack-signature": "v0=invalid",
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "url_verification" }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("rejects requests with old timestamp (>5 min)", async () => {
    const body = JSON.stringify({ type: "url_verification" });
    const request = createWebhookRequest(body, secret, {
      timestampOffset: -400, // 400 seconds old
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });
});

connectWebhookContract({
  name: "slack",
  createAdapter: ({ webhookVerifier }) => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      webhookVerifier,
      logger: mockLogger,
    });
    // Skip initialize()'s auth.test network call for bot-id detection.
    (adapter as unknown as { _botUserId: string })._botUserId = "UBOT";
    return adapter;
  },
  createAdapterWithSecretAndVerifier: ({ webhookVerifier }) => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      webhookVerifier,
      logger: mockLogger,
    });
    (adapter as unknown as { _botUserId: string })._botUserId = "UBOT";
    return adapter;
  },
  makeWebhookRequest: () =>
    new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "url_verification", challenge: "c" }),
    }),
});

describe("handleWebhook - webhookVerifier", () => {
  it("ignores SLACK_SIGNING_SECRET env var when webhookVerifier is configured", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "env-signing-secret");
    try {
      const verifier = vi.fn(() => true);
      const adapter = createSlackAdapter({
        botToken: "xoxb-test-token",
        webhookVerifier: verifier,
        logger: mockLogger,
      });

      const body = JSON.stringify({
        type: "url_verification",
        challenge: "verifier-challenge",
      });
      const request = new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });

      const response = await adapter.handleWebhook(request);
      expect(response.status).toBe(200);
      expect(verifier).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ============================================================================
// URL Verification Challenge Tests
// ============================================================================

describe("handleWebhook - URL verification", () => {
  const secret = "test-signing-secret";
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: secret,
    logger: mockLogger,
  });

  it("responds to url_verification challenge", async () => {
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "test-challenge-123",
    });
    const request = createWebhookRequest(body, secret);

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const responseBody = await response.json();
    expect(responseBody).toEqual({ challenge: "test-challenge-123" });
  });
});

// ============================================================================
// Event Callback Tests
// ============================================================================

describe("handleWebhook - event_callback", () => {
  const secret = "test-signing-secret";
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: secret,
    logger: mockLogger,
  });

  it("handles message events", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        user: "U123",
        channel: "C456",
        text: "Hello world",
        ts: "1234567890.123456",
      },
    });
    const { chat, response } = await dispatchWebhook(body, secret);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, message] = vi.mocked(chat.processMessage).mock.calls[0];
    expect(threadId).toBe("slack:C456:1234567890.123456");
    expect(await resolveMessage(message)).toMatchObject({
      threadId,
      text: "Hello world",
      author: { userId: "U123" },
    });
  });

  it("handles app_mention events", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "app_mention",
        user: "U123",
        channel: "C456",
        text: "<@U_BOT> hello",
        ts: "1234567890.123456",
      },
    });
    const { chat, response } = await dispatchWebhook(body, secret);
    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, message] = vi.mocked(chat.processMessage).mock.calls[0];
    expect(threadId).toBe("slack:C456:1234567890.123456");
    expect(await resolveMessage(message)).toMatchObject({
      threadId,
      isMention: true,
      text: "@Test Bot hello",
      author: { userId: "U123" },
    });
  });

  it("handles reaction_added events", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "reaction_added",
        user: "U123",
        reaction: "thumbsup",
        item: {
          type: "message",
          channel: "C456",
          ts: "1234567890.123456",
        },
      },
    });
    const { chat, response } = await dispatchWebhook(body, secret);
    expect(response.status).toBe(200);
    expect(chat.processReaction).toHaveBeenCalledOnce();
    expect(vi.mocked(chat.processReaction).mock.calls[0][0]).toMatchObject({
      added: true,
      rawEmoji: "thumbsup",
      messageId: "1234567890.123456",
      threadId: "slack:C456:1234567890.123456",
      user: { userId: "U123" },
    });
  });

  it("handles reaction_removed events", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "reaction_removed",
        user: "U123",
        reaction: "thumbsup",
        item: {
          type: "message",
          channel: "C456",
          ts: "1234567890.123456",
        },
      },
    });
    const { chat, response } = await dispatchWebhook(body, secret);
    expect(response.status).toBe(200);
    expect(chat.processReaction).toHaveBeenCalledOnce();
    expect(vi.mocked(chat.processReaction).mock.calls[0][0]).toMatchObject({
      added: false,
      rawEmoji: "thumbsup",
      messageId: "1234567890.123456",
      threadId: "slack:C456:1234567890.123456",
      user: { userId: "U123" },
    });
  });

  it("resolves parent thread_ts for reactions on threaded replies", async () => {
    const parentTs = "1111111111.000000";
    const replyTs = "1234567890.123456";

    mockClientMethod(
      adapter,
      "conversations.replies",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [{ ts: replyTs, thread_ts: parentTs }],
      })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user", profile: { display_name: "User" } },
      })
    );

    const mockChat = createMockChatInstance({ state: createMockState() });
    (adapter as unknown as { chat: ChatInstance }).chat = mockChat;

    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "reaction_added",
        user: "U123",
        reaction: "thumbsup",
        item: {
          type: "message",
          channel: "C456",
          ts: replyTs,
        },
      },
    });
    const request = createWebhookRequest(body, secret);

    await adapter.handleWebhook(request);
    // Wait for async reaction processing
    await new Promise((r) => setTimeout(r, 50));

    expect(mockChat.processReaction).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: `slack:C456:${parentTs}`,
        messageId: replyTs,
      }),
      undefined
    );
  });

  it("resolves reaction user display name", async () => {
    mockClientMethod(
      adapter,
      "conversations.replies",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [{ ts: "1234567890.123456" }],
      })
    );
    const usersInfoMock = vi.fn().mockResolvedValue({
      ok: true,
      user: {
        id: "U123",
        name: "alice",
        real_name: "Alice Example",
        profile: { display_name: "Alice", real_name: "Alice Example" },
      },
    });
    mockClientMethod(adapter, "users.info", usersInfoMock);

    const mockChat = createMockChatInstance({ state: createMockState() });
    (adapter as unknown as { chat: ChatInstance }).chat = mockChat;

    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "reaction_added",
        user: "U123",
        reaction: "thumbsup",
        item: {
          type: "message",
          channel: "C456",
          ts: "1234567890.123456",
        },
      },
    });
    const request = createWebhookRequest(body, secret);

    await adapter.handleWebhook(request);
    await new Promise((r) => setTimeout(r, 50));

    expect(usersInfoMock).toHaveBeenCalledWith(
      expect.objectContaining({ user: "U123" })
    );
    expect(mockChat.processReaction).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({
          userId: "U123",
          userName: "Alice",
          fullName: "Alice Example",
        }),
      }),
      undefined
    );
  });
});

// ============================================================================
// Interactive Payload Tests (Block Actions)
// ============================================================================

describe("handleWebhook - interactive payloads", () => {
  const secret = "test-signing-secret";
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    botUserId: "U_BOT",
    signingSecret: secret,
    logger: mockLogger,
  });

  it("handles block_actions payload", async () => {
    const payload = JSON.stringify({
      type: "block_actions",
      user: {
        id: "U123",
        username: "testuser",
        name: "Test User",
      },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C456",
      },
      channel: {
        id: "C456",
        name: "general",
      },
      message: {
        ts: "1234567890.123456",
        thread_ts: "1234567890.000000",
      },
      actions: [
        {
          type: "button",
          action_id: "approve_btn",
          value: "approved",
        },
      ],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const { chat, response } = await dispatchWebhook(
      body,
      secret,
      "application/x-www-form-urlencoded"
    );
    expect(response.status).toBe(200);
    expect(chat.processAction).toHaveBeenCalledOnce();
    expect(vi.mocked(chat.processAction).mock.calls[0][0]).toMatchObject({
      actionId: "approve_btn",
      value: "approved",
      threadId: "slack:C456:1234567890.000000",
      messageId: "1234567890.123456",
      user: { userId: "U123" },
    });
  });

  it("returns 400 for missing payload", async () => {
    const body = "foo=bar";
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
  });

  it("returns 400 for invalid payload JSON", async () => {
    const body = "payload=invalid-json";
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
  });

  it("handles view_submission payload", async () => {
    const payload = JSON.stringify({
      type: "view_submission",
      trigger_id: "trigger123",
      user: {
        id: "U123",
        username: "testuser",
        name: "Test User",
      },
      view: {
        id: "V123",
        callback_id: "feedback_form",
        private_metadata: "thread-context",
        state: {
          values: {
            message_block: {
              message_input: { value: "Great feedback!" },
            },
            category_block: {
              category_select: { selected_option: { value: "feature" } },
            },
          },
        },
      },
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const { chat, response } = await dispatchWebhook(
      body,
      secret,
      "application/x-www-form-urlencoded"
    );
    expect(response.status).toBe(200);
    expect(chat.processModalSubmit).toHaveBeenCalledOnce();
    expect(vi.mocked(chat.processModalSubmit).mock.calls[0][0]).toMatchObject({
      callbackId: "feedback_form",
      viewId: "V123",
      values: { message_input: "Great feedback!", category_select: "feature" },
    });
  });

  it("keeps selections and cleared fields separate from scalar modal values", async () => {
    const { chat } = await dispatchWebhook(
      new URLSearchParams({
        payload: JSON.stringify(multiValueSubmission),
      }).toString(),
      secret,
      "application/x-www-form-urlencoded"
    );
    const [event] = vi.mocked(chat.processModalSubmit).mock.calls[0];
    expect(event.values).toEqual({
      constructor: "Acme",
      notes: "",
      prototype: "v2",
      region: "iad1",
    });
    expect(event.multiValues).toEqual({
      projects: ["web,docs", "api"],
      options: [],
    });
  });

  it("flattens datepicker and number_input state into submitted values", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processModalSubmit = vi.fn().mockResolvedValue({
      action: "close",
    });

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      botUserId: "U_BOT",
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    const payload = JSON.stringify({
      type: "view_submission",
      trigger_id: "trigger123",
      user: { id: "U123", username: "testuser", name: "Test User" },
      view: {
        id: "V123",
        callback_id: "renewal_form",
        state: {
          values: {
            renewal_date: { renewal_date: { selected_date: "2026-08-01" } },
            quantity: { quantity: { value: "3" } },
          },
        },
      },
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(chatInstance.processModalSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        callbackId: "renewal_form",
        values: { renewal_date: "2026-08-01", quantity: "3" },
      }),
      undefined,
      undefined
    );
  });

  it("responds with response_action: clear when handler returns clear", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processModalSubmit = vi
      .fn()
      .mockResolvedValue({ action: "clear" });

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const payload = JSON.stringify({
      type: "view_submission",
      trigger_id: "trigger123",
      user: { id: "U123", username: "testuser", name: "Test User" },
      view: {
        id: "V123",
        callback_id: "feedback_form",
        state: { values: {} },
      },
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      response_action?: string;
    };
    expect(json.response_action).toBe("clear");
  });

  it("handles view_closed payload", async () => {
    const payload = JSON.stringify({
      type: "view_closed",
      user: {
        id: "U123",
        username: "testuser",
        name: "Test User",
      },
      view: {
        id: "V123",
        callback_id: "feedback_form",
        private_metadata: "thread-context",
      },
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const { chat, response } = await dispatchWebhook(
      body,
      secret,
      "application/x-www-form-urlencoded"
    );
    expect(response.status).toBe(200);
    expect(chat.processModalClose).toHaveBeenCalledOnce();
    expect(vi.mocked(chat.processModalClose).mock.calls[0][0]).toMatchObject({
      callbackId: "feedback_form",
      viewId: "V123",
      user: { userId: "U123" },
    });
  });

  it("handles block_suggestion payloads and returns options JSON", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    (
      chatInstance.processOptionsLoad as ReturnType<typeof vi.fn>
    ).mockResolvedValue([{ label: "Maria Garcia", value: "person_123" }]);
    await adapter.initialize(chatInstance);

    const payload = JSON.stringify({
      type: "block_suggestion",
      team: { id: "T123" },
      user: {
        id: "U123",
        username: "testuser",
        name: "Test User",
      },
      action_id: "person_select",
      block_id: "person_block",
      value: "mar",
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(chatInstance.processOptionsLoad).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "person_select",
        query: "mar",
        user: expect.objectContaining({ userId: "U123" }),
      }),
      undefined
    );
    await expect(response.json()).resolves.toEqual({
      options: [
        {
          text: { type: "plain_text", text: "Maria Garcia" },
          value: "person_123",
        },
      ],
    });
  });

  it.each([
    ["Recent", "Recent"],
    [`${"a".repeat(71)}🇦🇺`, `${"a".repeat(71)}🇦🇺`],
    [`${"a".repeat(73)}🇦🇺`, "a".repeat(73)],
    [`${"a".repeat(74)}🚀`, "a".repeat(74)],
    ["a".repeat(76), "a".repeat(75)],
  ])("keeps whole characters in block_suggestion group label %#", async (label, expected) => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    (
      chatInstance.processOptionsLoad as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        label,
        options: [{ label: "Alice", value: "u1" }],
      },
      {
        label: "All",
        options: [{ label: "Bob", value: "u2" }],
      },
    ]);
    await adapter.initialize(chatInstance);

    const payload = JSON.stringify({
      type: "block_suggestion",
      team: { id: "T123" },
      user: { id: "U123", username: "testuser", name: "Test User" },
      action_id: "user_select",
      block_id: "user_block",
      value: "",
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      option_groups: [
        {
          label: { type: "plain_text", text: expected },
          options: [
            { text: { type: "plain_text", text: "Alice" }, value: "u1" },
          ],
        },
        {
          label: { type: "plain_text", text: "All" },
          options: [{ text: { type: "plain_text", text: "Bob" }, value: "u2" }],
        },
      ],
    });
  });

  it("returns empty options when block_suggestion handler exceeds 2.5s budget", async () => {
    vi.useFakeTimers();
    try {
      const state = createMockState();
      const chatInstance = createMockChatInstance({ state });
      const timeoutAdapter = createSlackAdapter({
        botToken: "xoxb-test-token",
        botUserId: "U_BOT",
        logger: mockLogger,
        webhookVerifier: () => true,
      });
      (
        chatInstance.processOptionsLoad as ReturnType<typeof vi.fn>
      ).mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () => resolve([{ label: "Too late", value: "late" }]),
              5000
            );
          })
      );
      await timeoutAdapter.initialize(chatInstance);

      const payload = JSON.stringify({
        type: "block_suggestion",
        team: { id: "T123" },
        user: { id: "U123", username: "testuser", name: "Test User" },
        action_id: "person_select",
        block_id: "person_block",
        value: "mar",
      });
      const body = `payload=${encodeURIComponent(payload)}`;
      const request = createWebhookRequest(body, secret, {
        contentType: "application/x-www-form-urlencoded",
      });

      const responsePromise = timeoutAdapter.handleWebhook(request);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2500);
      const response = await responsePromise;

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ options: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes trigger_id in block_actions event", async () => {
    const payload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trigger456",
      user: {
        id: "U123",
        username: "testuser",
        name: "Test User",
      },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C456",
      },
      channel: {
        id: "C456",
        name: "general",
      },
      message: {
        ts: "1234567890.123456",
      },
      actions: [
        {
          type: "button",
          action_id: "open_modal",
          value: "modal-data",
        },
      ],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const { chat, response } = await dispatchWebhook(
      body,
      secret,
      "application/x-www-form-urlencoded"
    );
    expect(response.status).toBe(200);
    expect(chat.processAction).toHaveBeenCalledOnce();
    expect(vi.mocked(chat.processAction).mock.calls[0][0]).toMatchObject({
      actionId: "open_modal",
      value: "modal-data",
      triggerId: "trigger456",
    });
  });

  it("dispatches selected and cleared dates without adding state", async () => {
    const { body, contentType } = datePicker.cases[0].input;
    const { chat } = await dispatchWebhook(body, secret, contentType);
    const events = vi
      .mocked(chat.processAction)
      .mock.calls.map(([event]) => event);
    expect(events).toMatchObject([
      { actionId: "due", value: "2027-01-02" },
      { actionId: "end", value: undefined },
    ]);
    for (const event of events) {
      expect(event).not.toHaveProperty("values");
    }
  });

  it("preserves multi-value state and a cleared action even without its state entry", async () => {
    const payload = {
      type: "block_actions",
      user: { id: "U123", username: "alice" },
      container: { type: "view", view_id: "V123" },
      view: {
        state: {
          values: {
            a: {
              options: {
                type: "checkboxes",
                selected_options: [{ value: "notify" }],
              },
            },
            b: { notes: { type: "plain_text_input", value: "ship" } },
          },
        },
      },
      actions: [
        {
          action_id: "projects",
          type: "multi_static_select",
          selected_options: [],
        },
      ],
    };
    const { chat } = await dispatchWebhook(
      new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
      secret,
      "application/x-www-form-urlencoded"
    );
    const [event] = vi.mocked(chat.processAction).mock.calls[0];
    expect(event.value).toBeUndefined();
    expect(event.values).toEqual({ notes: "ship" });
    expect(event.multiValues).toEqual({ projects: [], options: ["notify"] });
  });

  it("omits duplicate and reserved multi-value IDs even on the triggering action", async () => {
    const selection = {
      type: "checkboxes",
      selected_options: [{ value: "web" }],
    };
    const payload = {
      type: "block_actions",
      user: { id: "U123", username: "alice" },
      container: { type: "view", view_id: "V123" },
      state: {
        values: {
          a: { projects: selection, constructor: selection },
          b: { projects: selection },
        },
      },
      actions: [{ action_id: "projects", ...selection }],
    };
    const { chat } = await dispatchWebhook(
      new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
      secret,
      "application/x-www-form-urlencoded"
    );
    const [event] = vi.mocked(chat.processAction).mock.calls[0];
    expect(event).not.toHaveProperty("multiValues");
    expect(event).not.toHaveProperty("values");
  });

  it("extracts payload.state.values into ActionEvent.values on block_actions", async () => {
    const slackAdapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      botUserId: "U_BOT",
      signingSecret: secret,
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    (slackAdapter as unknown as { chat: ChatInstance }).chat = mockChat;

    const payload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trigger789",
      user: { id: "U123", username: "alice", name: "Alice" },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C456",
      },
      channel: { id: "C456", name: "general" },
      message: { ts: "1234567890.123456", thread_ts: "1234567890.000000" },
      state: {
        values: {
          block_1: {
            region: {
              type: "static_select",
              selected_option: {
                text: { type: "plain_text", text: "US East" },
                value: "iad1",
              },
            },
            unset_select: {
              type: "static_select",
              selected_option: null,
            },
          },
          block_2: {
            env: {
              type: "radio_buttons",
              selected_option: {
                text: { type: "mrkdwn", text: "Production" },
                value: "prod",
              },
            },
            notes: {
              type: "plain_text_input",
              value: "ship it",
            },
            release_date: {
              type: "datepicker",
              selected_date: "2026-12-15",
            },
          },
        },
      },
      actions: [
        {
          type: "button",
          action_id: "approve",
          value: "__cb:token123",
        },
      ],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await slackAdapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "approve",
        value: "__cb:token123",
        values: {
          region: "iad1",
          env: "prod",
          notes: "ship it",
          release_date: "2026-12-15",
        },
      }),
      undefined
    );
  });

  it("omits ambiguous action_id keys duplicated across multiple Slack state blocks", async () => {
    const slackAdapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      botUserId: "U_BOT",
      signingSecret: secret,
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    (slackAdapter as unknown as { chat: ChatInstance }).chat = mockChat;

    const payload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trigger791",
      user: { id: "U123", username: "alice", name: "Alice" },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C456",
      },
      channel: { id: "C456", name: "general" },
      message: { ts: "1234567890.123456" },
      state: {
        values: {
          block_1: {
            region: {
              type: "static_select",
              selected_option: { value: "iad1" },
            },
            tier: {
              type: "static_select",
              selected_option: { value: "pro" },
            },
          },
          block_2: {
            region: {
              type: "static_select",
              selected_option: { value: "sfo1" },
            },
          },
        },
      },
      actions: [{ type: "button", action_id: "approve", value: "ok" }],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await slackAdapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "approve",
        values: { tier: "pro" },
      }),
      undefined
    );
  });

  it("omits ActionEvent.values when block_actions state.values has no populated inputs", async () => {
    const slackAdapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      botUserId: "U_BOT",
      signingSecret: secret,
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    (slackAdapter as unknown as { chat: ChatInstance }).chat = mockChat;

    const payload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trigger790",
      user: { id: "U123", username: "alice", name: "Alice" },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C456",
      },
      channel: { id: "C456", name: "general" },
      message: { ts: "1234567890.123456" },
      state: {
        values: {
          block_1: {
            unset_select: { type: "static_select", selected_option: null },
          },
        },
      },
      actions: [{ type: "button", action_id: "approve", value: "ok" }],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await slackAdapter.handleWebhook(request);
    expect(response.status).toBe(200);
    const dispatched = (mockChat.processAction as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect("values" in dispatched).toBe(false);
    expect("multiValues" in dispatched).toBe(false);
  });
});

// ============================================================================
// JSON Parsing Tests
// ============================================================================

describe("handleWebhook - JSON parsing", () => {
  const secret = "test-signing-secret";
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: secret,
    logger: mockLogger,
  });

  it("returns 400 for invalid JSON", async () => {
    const body = "not valid json";
    const request = createWebhookRequest(body, secret);

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
  });
});

// ============================================================================
// parseMessage Tests
// ============================================================================

describe("parseMessage", () => {
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: "test-secret",
    logger: mockLogger,
    botUserId: "U_BOT",
  });

  mockUserLookup(adapter);

  it.each([
    [
      "cost is 2 * 3 seats and 4 * 5 licenses",
      "cost is 2 * 3 seats and 4 * 5 licenses",
    ],
    ["run `rm -rf *` then 5 * 3", "run rm -rf * then 5 * 3"],
    ["mail <mailto:a*b*c@example.com|email>", "mail email"],
    ["call <tel:+15551234567|555-123-4567>", "call 555-123-4567"],
    ["mail <mailto:user@example.com>", "mail user@example.com"],
  ])("preserves incoming mrkdwn through both parsing paths: %s", async (text, expected) => {
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      username: "alice",
      channel: "C456",
      text,
      ts: "1234567890.123456",
    };
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    for (const message of [
      adapter.parseMessage(event),
      await internals.parseSlackMessage(event, "slack:C456:1234567890.123456"),
    ]) {
      expect(message.text).toBe(expected);
      expect(message.threadId).toBe("slack:C456:1234567890.123456");
      expect(message.isMention).toBe(false);
      if (text.startsWith("mail ")) {
        expect(message.formatted.children[0]).toMatchObject({
          type: "paragraph",
          children: [
            { type: "text", value: "mail " },
            {
              type: "link",
              url: text.includes("a*b*c")
                ? "mailto:a*b*c@example.com"
                : "mailto:user@example.com",
            },
          ],
        });
      }
    }
  });

  it("classifies the bot's mention without a user lookup", () => {
    const section = (element: Record<string, unknown>) => [
      {
        type: "rich_text",
        elements: [{ type: "rich_text_section", elements: [element] }],
      },
    ];
    const base = {
      type: "app_mention",
      user: "U123",
      channel: "C456",
      text: "<@U_BOT> hi",
      ts: "1234567890.123456",
    };

    const mention = adapter.parseMessage({
      ...base,
      blocks: section({ type: "user", user_id: "U_BOT" }),
    });
    const code = adapter.parseMessage({
      ...base,
      blocks: section({
        type: "text",
        text: "<@U_BOT> hi",
        style: { code: true },
      }),
    });

    expect(mention.isMention).toBe(true);
    expect(code.isMention).toBe(false);
  });

  it("matches a structured user element regardless of bot id case", () => {
    const lowercase = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
      botUserId: "u_bot",
    });

    const message = lowercase.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "<@U_BOT> hi",
      ts: "1234567890.123456",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [{ type: "user", user_id: "U_BOT" }],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(true);
  });

  it("parses a basic message event", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Hello world",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);

    expect(message.id).toBe("1234567890.123456");
    expect(message.text).toBe("Hello world");
    expect(message.author.userId).toBe("U123");
    expect(message.author.isBot).toBe(false);
    expect(message.author.isMe).toBe(false);
  });

  it("converts special mentions to readable text", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "<!here> and <!subteam^S0123456789|@devs>",
      ts: "1234567890.123456",
    });

    expect(message.text).toBe("@here and @devs");
    expect(message.formatted.children.map((node) => node.type)).toEqual([
      "paragraph",
    ]);
  });

  it("preserves special mention tokens in an inbound inline code span", () => {
    const text = "<!here> <!channel> <!everyone> <!subteam^S123>";
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "D456",
      channel_type: "im",
      text: `review code \`${text}\``,
      ts: "1234567890.123456",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "review code " },
                { type: "text", text, style: { code: true } },
              ],
            },
          ],
        },
      ],
    });

    expect(message.text).toBe(`review code ${text}`);
    expect(message.formatted.children).toEqual([
      expect.objectContaining({
        type: "paragraph",
        children: [
          expect.objectContaining({ type: "text", value: "review code " }),
          expect.objectContaining({ type: "inlineCode", value: text }),
        ],
      }),
    ]);
    expect(message.isMention).toBe(false);
  });

  it("preserves special mention tokens in an inbound code block", () => {
    const text = "review fence <!here> <!channel> <!everyone>";
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "D456",
      channel_type: "im",
      text: `\`\`\`${text}\`\`\``,
      ts: "1234567890.123456",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_preformatted",
              elements: [{ type: "text", text }],
              border: 0,
            },
          ],
        },
      ],
    });

    expect(message.text).toBe(text);
    expect(message.formatted.children).toEqual([
      expect.objectContaining({ type: "code", value: text }),
    ]);
    expect(message.isMention).toBe(false);
  });

  it("parses a bot message", () => {
    const event = {
      type: "message",
      bot_id: "B123",
      channel: "C456",
      text: "Bot message",
      ts: "1234567890.123456",
      subtype: "bot_message",
    };

    const message = adapter.parseMessage(event);

    expect(message.author.userId).toBe("B123");
    expect(message.author.isBot).toBe(true);
  });

  it("uses the bot user ID instead of the app bot ID", () => {
    const event = {
      type: "message",
      bot_id: "B123",
      bot_profile: { user_id: "U123" },
      channel: "C456",
      text: "Bot message",
      ts: "1234567890.123456",
      subtype: "bot_message",
    };

    const message = adapter.parseMessage(event);

    expect(message.author.userId).toBe("U123");
    expect(message.author.isBot).toBe(true);
  });

  it("marks USLACK messages as system-authored", () => {
    const event = {
      type: "message",
      user: "USLACK",
      channel: "D456",
      channel_type: "im",
      text: "<@U123> archived the channel <#C123>",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);

    expect(message.author).toMatchObject({
      userId: "USLACK",
      isBot: false,
      isSystem: true,
      isMe: false,
    });
  });

  it("detects messages from self", () => {
    const event = {
      type: "message",
      user: "U_BOT",
      channel: "C456",
      text: "Self message",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);
    expect(message.author.isMe).toBe(true);
  });

  it("parses message with thread_ts", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Thread reply",
      ts: "1234567891.123456",
      thread_ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);
    expect(message.threadId).toBe("slack:C456:1234567890.123456");
  });

  it("parses edited message", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Edited message",
      ts: "1234567890.123456",
      edited: { ts: "1234567891.000000" },
    };

    const message = adapter.parseMessage(event);
    expect(message.metadata?.edited).toBe(true);
    expect(message.metadata?.editedAt).toBeDefined();
  });

  it("parses message with files", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Message with file",
      ts: "1234567890.123456",
      files: [
        {
          id: "F123",
          mimetype: "image/png",
          url_private: "https://files.slack.com/file.png",
          name: "image.png",
          size: 12345,
          original_w: 800,
          original_h: 600,
        },
      ],
    };

    const message = adapter.parseMessage(event);
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments?.[0].type).toBe("image");
    expect(message.attachments?.[0].name).toBe("image.png");
    expect(message.attachments?.[0].mimeType).toBe("image/png");
    expect(message.attachments?.[0].width).toBe(800);
    expect(message.attachments?.[0].height).toBe(600);
  });

  it("downloads external message files without resolving the bot token", async () => {
    const token = vi.fn().mockResolvedValue("xoxb-test");
    const adapter = new TransportSlackAdapter({
      botToken: token,
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "External file",
      ts: "1234567890.123456",
      files: [
        {
          id: "F123",
          mimetype: "application/vnd.slack-remote",
          url_private: "https://docs.google.com/document/d/external",
        },
      ],
    });

    await message.attachments?.[0].fetchData?.();

    expect(token).not.toHaveBeenCalled();
    expect(adapter.fileTransport).toHaveBeenCalledWith(
      new URL("https://docs.google.com/document/d/external"),
      expect.any(AbortSignal),
      expect.not.objectContaining({ authorization: expect.anything() })
    );
  });

  it("handles different file types", () => {
    const createEvent = (mimetype: string) => ({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1234567890.123456",
      files: [{ id: "F123", mimetype, url_private: "https://example.com" }],
    });

    const imageMsg = adapter.parseMessage(createEvent("image/jpeg"));
    expect(imageMsg.attachments?.[0].type).toBe("image");

    const videoMsg = adapter.parseMessage(createEvent("video/mp4"));
    expect(videoMsg.attachments?.[0].type).toBe("video");

    const audioMsg = adapter.parseMessage(createEvent("audio/mpeg"));
    expect(audioMsg.attachments?.[0].type).toBe("audio");

    const fileMsg = adapter.parseMessage(createEvent("application/pdf"));
    expect(fileMsg.attachments?.[0].type).toBe("file");
  });

  it("preserves pasted table attachments as message content", async () => {
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      username: "alice",
      channel: "C456",
      text: "Which devices support remote firmware upgrades?",
      ts: "1786120899.208429",
      attachments: [
        {
          fallback: "[no preview available]",
          blocks: [
            {
              type: "table",
              rows: [
                [
                  {
                    type: "rich_text",
                    elements: [
                      {
                        type: "rich_text_section",
                        elements: [
                          {
                            type: "text",
                            text: "Manufacturer",
                            style: { bold: true },
                          },
                        ],
                      },
                    ],
                  },
                  { type: "raw_text", text: "Identifier Listed" },
                  { type: "raw_text", text: "Units" },
                ],
                [
                  { type: "raw_text", text: "Samsung" },
                  { type: "raw_text", text: "QB55C" },
                  { type: "raw_number", value: 3 },
                ],
              ],
            },
          ],
        },
      ],
    };
    const expected =
      "Which devices support remote firmware upgrades?\n\n" +
      "Manufacturer\tIdentifier Listed\tUnits\nSamsung\tQB55C\t3";
    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208429"
    );

    for (const message of [sync, async]) {
      expect(message.text).toBe(expected);
      expect(message.attachments).toEqual([]);
      expect(message.formatted.children[1]).toMatchObject({
        type: "table",
        children: [
          {
            type: "tableRow",
            children: [
              { type: "tableCell", children: [{ value: "Manufacturer" }] },
              {
                type: "tableCell",
                children: [{ value: "Identifier Listed" }],
              },
              { type: "tableCell", children: [{ value: "Units" }] },
            ],
          },
          {
            type: "tableRow",
            children: [
              { type: "tableCell", children: [{ value: "Samsung" }] },
              { type: "tableCell", children: [{ value: "QB55C" }] },
              { type: "tableCell", children: [{ value: "3" }] },
            ],
          },
        ],
      });
    }
  });

  it("preserves table-only messages and ignores malformed table blocks", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      blocks: [
        { type: "table", rows: [[{ type: "raw_text", text: "Visible" }]] },
        { type: "table", rows: "invalid" },
      ],
      attachments: [{ blocks: [{ type: "table" }] }],
    });

    expect(message.text).toBe("Visible");
    expect(message.formatted.children).toHaveLength(1);
    expect(message.formatted.children[0]?.type).toBe("table");
  });

  it("preserves inline rich text within table cells", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      blocks: [
        {
          type: "table",
          rows: [
            [
              {
                type: "rich_text",
                elements: [
                  {
                    type: "rich_text_quote",
                    elements: [
                      { type: "text", text: "See " },
                      {
                        type: "link",
                        text: "details",
                        url: "https://example.com",
                      },
                    ],
                  },
                ],
              },
            ],
          ],
        },
      ],
    });

    expect(message.text).toBe("See details");
    // The link URL survives in the AST as a real link node
    expect(message.formatted.children[0]).toMatchObject({
      type: "table",
      children: [
        // Headerless table: an empty header row is inserted so GFM doesn't
        // promote the data row to a header
        { type: "tableRow", children: [{ type: "tableCell", children: [] }] },
        {
          type: "tableRow",
          children: [
            {
              type: "tableCell",
              children: [
                { type: "text", value: "See " },
                {
                  type: "link",
                  url: "https://example.com",
                  children: [{ type: "text", value: "details" }],
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it("preserves rich text metadata within table cells", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      blocks: [
        {
          type: "table",
          rows: [
            [
              {
                type: "rich_text",
                elements: [
                  {
                    type: "rich_text_section",
                    elements: [
                      { type: "channel", channel_id: "C789" },
                      { type: "text", text: " " },
                      { type: "usergroup", usergroup_id: "S789" },
                      { type: "text", text: " " },
                      {
                        type: "date",
                        timestamp: 1_720_710_212,
                        format: "{date_num}",
                        fallback: "July 11",
                      },
                      { type: "text", text: " " },
                      { type: "color", value: "#ff0000" },
                    ],
                  },
                ],
              },
            ],
          ],
        },
      ],
    });

    // Cell tokens are rendered by the same mrkdwn converter as body text
    expect(message.text).toBe("#C789 @S789 July 11 #ff0000");
  });

  it("formats date cells from the timestamp when no fallback is present", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      blocks: [
        {
          type: "table",
          rows: [
            [
              {
                type: "date",
                timestamp: 1_720_710_212,
                format: "{date_num}",
              },
            ],
          ],
        },
      ],
    });

    expect(message.text).toBe("2024-07-11");
    expect(message.text).not.toContain("{date_num}");
  });

  it("preserves empty and raw value cells so columns stay aligned", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      blocks: [
        {
          type: "table",
          rows: [
            [
              { type: "raw_text", text: "Samsung" },
              { type: "raw_text", text: "" },
              { type: "raw_number", value: 3 },
            ],
            [
              { type: "raw_text", text: "LG" },
              { type: "raw_boolean", value: true },
              { type: "raw_number", value: "7" },
            ],
          ],
        },
      ],
    });

    expect(message.text).toBe("Samsung\t\t3\nLG\ttrue\t7");
  });

  it("parses data_table blocks with their header row intact", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      blocks: [
        {
          type: "data_table",
          caption: "Devices",
          rows: [
            [
              { type: "raw_text", text: "Manufacturer" },
              { type: "raw_text", text: "Units" },
            ],
            [
              { type: "raw_text", text: "Samsung" },
              { type: "raw_text", text: "3" },
            ],
          ],
        },
      ],
    });

    expect(message.text).toBe("Manufacturer\tUnits\nSamsung\t3");
    // data_table rows always start with a header row; no placeholder is added
    expect(message.formatted.children[0]).toMatchObject({
      type: "table",
      children: [
        {
          type: "tableRow",
          children: [
            { type: "tableCell", children: [{ value: "Manufacturer" }] },
            { type: "tableCell", children: [{ value: "Units" }] },
          ],
        },
        {
          type: "tableRow",
          children: [
            { type: "tableCell", children: [{ value: "Samsung" }] },
            { type: "tableCell", children: [{ value: "3" }] },
          ],
        },
      ],
    });
  });

  it("preserves alert attachment content as message content", async () => {
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      username: "sentry",
      channel: "C456",
      text: "New alert",
      ts: "1786120899.208429",
      attachments: [
        {
          fallback: "[Sentry] TypeError in checkout",
          title: "TypeError: cannot read property 'id' of undefined",
          text: "Occurred 42 times in the last hour.",
          fields: [
            { title: "Project", value: "storefront", short: true },
            { title: "Environment", value: "production", short: true },
          ],
        },
      ],
    };
    const expected =
      "New alert\n\n" +
      "TypeError: cannot read property 'id' of undefined\n" +
      "Occurred 42 times in the last hour.\n" +
      "Project: storefront\n" +
      "Environment: production";

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208429"
    );

    for (const message of [sync, async]) {
      expect(message.text).toBe(expected);
    }
  });

  it("renders layout blocks as the body instead of the fallback text", async () => {
    // Slack renders the blocks; `text` is only the notification fallback.
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Deploy finished",
      ts: "1786120899.208430",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Deploy *prod*" } },
        {
          type: "section",
          text: { type: "mrkdwn", text: "*Status:* succeeded" },
          fields: [
            { type: "mrkdwn", text: "*Region:* iad1" },
            { type: "plain_text", text: "Duration: 2m" },
          ],
        },
        { type: "divider" },
        {
          type: "context",
          elements: [{ type: "mrkdwn", text: "Triggered by CI" }],
        },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208430"
    );

    for (const message of [sync, async]) {
      expect(message.text).toBe(
        "Deploy *prod*\n\nStatus: succeeded\n\nRegion: iad1\n\nDuration: 2m\n\nTriggered by CI"
      );
    }
  });

  it("keeps the text body when a block type has no layout rendering", async () => {
    // The markdown block's content only reaches the message through `text`.
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Release notes\n\nAdded dark mode",
      ts: "1786120899.208432",
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: "Release notes" },
        },
        { type: "markdown", text: "**Added** dark mode" },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208432"
    );

    for (const message of [sync, async]) {
      expect(message.text).toBe("Release notes\n\nAdded dark mode");
    }
  });

  it("keeps the text body when rich_text sits next to a section block", async () => {
    // Mixed rich_text and layout blocks are not rendered from blocks; the
    // fallback text stays the body even though it omits the section.
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Typed by a person",
      ts: "1786120899.208433",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [{ type: "text", text: "Typed by a person" }],
            },
          ],
        },
        {
          type: "section",
          text: { type: "mrkdwn", text: "Added by an app" },
        },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208433"
    );

    for (const message of [sync, async]) {
      expect(message.text).toBe("Typed by a person");
    }
  });

  it("renders a table between layout blocks in block order", async () => {
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Weekly report",
      ts: "1786120899.208434",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "Summary" } },
        {
          type: "data_table",
          rows: [
            [
              { type: "raw_text", text: "Region" },
              { type: "raw_text", text: "Units" },
            ],
            [
              { type: "raw_text", text: "us-east" },
              { type: "raw_text", text: "3" },
            ],
          ],
        },
        { type: "section", text: { type: "mrkdwn", text: "Footer note" } },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208434"
    );

    for (const message of [sync, async]) {
      expect(message.formatted.children.map((node) => node.type)).toEqual([
        "paragraph",
        "table",
        "paragraph",
      ]);
      expect(message.text).toBe(
        "Summary\n\nRegion\tUnits\nus-east\t3\n\nFooter note"
      );
    }
  });

  it("reads links from layout block text and not from the fallback text", async () => {
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Incident update <https://fallback.example.com>",
      ts: "1786120899.208435",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "See the <https://status.example.com|status page>",
          },
        },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208435"
    );

    for (const message of [sync, async]) {
      expect(message.links.map((link) => link.url)).toEqual([
        "https://status.example.com",
      ]);
    }
  });

  it("renders an image title but not its alt text", async () => {
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "New chart",
      ts: "1786120899.208436",
      blocks: [
        {
          type: "image",
          image_url: "https://example.com/latency.png",
          alt_text: "Line chart of p95 latency",
          title: { type: "plain_text", text: "Latency this week" },
        },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208436"
    );

    for (const message of [sync, async]) {
      expect(message.text).toBe("Latency this week");
      expect(message.text).not.toContain("p95");
    }
  });

  it("renders layout blocks when an image has no title", async () => {
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "New chart",
      ts: "1786120899.208437",
      blocks: [
        {
          type: "image",
          image_url: "https://example.com/latency.png",
          alt_text: "Line chart of p95 latency",
        },
        {
          type: "section",
          text: { type: "mrkdwn", text: "p95 latency is back under 200ms" },
        },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208437"
    );

    for (const message of [sync, async]) {
      expect(message.text).toBe("p95 latency is back under 200ms");
    }
  });

  it("renders each layout text object as its own paragraph", async () => {
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Standup",
      ts: "1786120899.208438",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Standup" } },
        {
          type: "context",
          elements: [{ type: "plain_text", text: "Posted by the standup bot" }],
        },
        {
          type: "section",
          text: { type: "plain_text", text: "No blockers today" },
        },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208438"
    );

    for (const message of [sync, async]) {
      expect(message.formatted.children).toHaveLength(3);
      expect(message.formatted.children.map((node) => node.type)).toEqual([
        "paragraph",
        "paragraph",
        "paragraph",
      ]);
      expect(message.text).toBe(
        "Standup\n\nPosted by the standup bot\n\nNo blockers today"
      );
    }
  });

  it("renders plain_text layout text literally without decoding entities", async () => {
    // Slack shows plain_text as typed, so `&amp;` stays `&amp;`.
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "A & B",
      ts: "1786120899.208439",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "A &amp; B <c>" } },
      ] as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208439"
    );

    for (const message of [sync, async]) {
      expect(message.text).toBe("A &amp; B <c>");
    }
  });

  it("reads a bot card's blocks back into the message body", async () => {
    const card = Card({
      title: "Order shipped",
      children: [
        CardText("Your order is on its way."),
        Fields([
          Field({ label: "Tracking", value: "ABC123" }),
          Field({ label: "ETA", value: "Dec 25" }),
        ]),
        Image({ url: "https://example.com/box.png", alt: "Package photo" }),
        Actions([
          Button({ id: "track", label: "Track package" }),
          Button({ id: "cancel", label: "Cancel order" }),
        ]),
      ],
    });
    const event: SlackEvent = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: cardToFallbackText(card),
      ts: "1786120899.208440",
      blocks: cardToBlockKit(card) as SlackEvent["blocks"],
    };

    const sync = adapter.parseMessage(event);
    const internals = adapter as unknown as {
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const async = await internals.parseSlackMessage(
      event,
      "slack:C456:1786120899.208440"
    );

    for (const message of [sync, async]) {
      // Same content as the fallback, laid out the way Slack shows the
      // blocks: each field keeps its label and value on separate lines.
      expect(message.text).toBe(
        "Order shipped\n\nYour order is on its way.\n\nTracking\nABC123\n\nETA\nDec 25"
      );
      expect(message.text).not.toContain("Track package");
      expect(message.text).not.toContain("Cancel order");
    }
  });

  it("keeps the text body when blocks carry no layout text", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Build 421 is ready",
      ts: "1786120899.208431",
      blocks: [
        {
          type: "actions",
          elements: [
            { type: "button", text: { type: "plain_text", text: "Open" } },
          ],
        },
      ] as SlackEvent["blocks"],
    });

    expect(message.text).toBe("Build 421 is ready");
  });

  it("falls back to attachment fallback only when nothing else carries content", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Deploy finished",
      ts: "1786120899.208429",
      attachments: [{ fallback: "build #421 succeeded" }],
    });

    expect(message.text).toBe("Deploy finished\n\nbuild #421 succeeded");
  });

  it("ignores content in unfurl and app attachments", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Check this out",
      ts: "1786120899.208429",
      attachments: [
        { is_msg_unfurl: true, title: "Foreign title", text: "Foreign text" },
        { is_app_unfurl: true, fallback: "Foreign fallback" },
        { from_url: "https://example.com", title: "Preview" },
        {
          original_url: "https://example.com/page",
          fields: [{ title: "Key", value: "Value" }],
        },
      ],
    });

    expect(message.text).toBe("Check this out");
  });

  it("keeps attachment formatting characters literal unless mrkdwn_in enables them", () => {
    const attachment = {
      title: "Cleanup failed in <module>",
      text: "rm -rf /tmp/*cache* failed for _id_ values",
    };
    const literal = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Alert",
      ts: "1786120899.208429",
      attachments: [{ ...attachment }],
    });

    // Slack renders attachment text as plain text unless mrkdwn_in lists it
    expect(literal.text).toBe(
      "Alert\n\n" +
        "Cleanup failed in <module>\n" +
        "rm -rf /tmp/*cache* failed for _id_ values"
    );

    const mrkdwn = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Alert",
      ts: "1786120899.208429",
      attachments: [
        { ...attachment, mrkdwn_in: ["text"], text: "deploy *failed* badly" },
      ],
    });

    // With mrkdwn_in, *bold* is markup; the title stays plain text
    expect(mrkdwn.text).toBe(
      "Alert\n\nCleanup failed in <module>\n\ndeploy failed badly"
    );
    expect(mrkdwn.formatted.children).toContainEqual(
      expect.objectContaining({
        type: "paragraph",
        children: expect.arrayContaining([
          expect.objectContaining({ type: "strong" }),
        ]),
      })
    );
  });

  it("keeps attachment content out of an unclosed code fence in the body", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Deploy failed:\n```\nTypeError: boom",
      ts: "1786120899.208429",
      attachments: [
        {
          title: "Deploy status",
          fields: [{ title: "Environment", value: "production" }],
        },
      ],
    });

    // The unclosed fence swallows the rest of the body, but the attachment
    // parses in isolation and stays a paragraph.
    const types = message.formatted.children.map((child) => child.type);
    expect(types).toEqual(["paragraph", "code", "paragraph"]);
    expect(message.text).toBe(
      "Deploy failed:\n\nTypeError: boom\n\nDeploy status\nEnvironment: production"
    );
  });

  it("uses the fallback when attachment blocks carry nothing renderable", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Heads up",
      ts: "1786120899.208429",
      attachments: [
        {
          fallback: "Deploy failed on step 3",
          blocks: [{ type: "section", text: "Deploy failed on step 3" }],
        },
      ],
    });

    expect(message.text).toBe("Heads up\n\nDeploy failed on step 3");
  });

  it("prefers attachment blocks over legacy fields, matching Slack rendering", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Report",
      ts: "1786120899.208429",
      attachments: [
        {
          fallback: "table fallback",
          title: "Legacy title Slack does not render",
          blocks: [
            {
              type: "table",
              rows: [
                [
                  { type: "raw_text", text: "Region" },
                  { type: "raw_text", text: "Status" },
                ],
                [
                  { type: "raw_text", text: "us-east" },
                  { type: "raw_text", text: "down" },
                ],
              ],
            },
          ],
        },
      ],
    });

    expect(message.text).toBe("Report\n\nRegion\tStatus\nus-east\tdown");
  });

  it("links the attachment title to title_link and surfaces the URL", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "New issue",
      ts: "1786120899.208429",
      attachments: [
        {
          title: "TypeError in checkout",
          title_link: "https://sentry.example.com/issues/123",
        },
      ],
    });

    expect(message.text).toBe("New issue\n\nTypeError in checkout");
    expect(message.formatted.children[1]).toMatchObject({
      type: "paragraph",
      children: [
        {
          type: "link",
          url: "https://sentry.example.com/issues/123",
          children: [{ type: "text", value: "TypeError in checkout" }],
        },
      ],
    });
    expect(message.links.map((link) => link.url)).toContain(
      "https://sentry.example.com/issues/123"
    );
  });

  it.each([
    ["https://example.com/?a=1&b=2"],
    ["https://example.com/?q=a&amp;b"],
    ["https://example.com/?a=1&lt;=2&gt;=3"],
  ])("keeps title_link %s as sent", (titleLink) => {
    for (const title of ["Report", undefined]) {
      const message = adapter.parseMessage({
        type: "message",
        user: "U123",
        channel: "C456",
        text: "",
        ts: "1786120899.208429",
        attachments: [{ title, title_link: titleLink }],
      });

      expect(message.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "link",
                url: titleLink,
                children: [{ type: "text", value: title ?? titleLink }],
              },
            ],
          },
        ],
      });
      expect(message.links.map((link) => link.url)).toEqual([titleLink]);
    }
  });

  it("parses an attachment line with many link tokens", () => {
    const count = 200_000;
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      attachments: [{ text: "<mailto:a@example.com|a>".repeat(count) }],
    });

    const [paragraph] = message.formatted.children;
    expect(paragraph).toMatchObject({ type: "paragraph" });
    const children = "children" in paragraph ? paragraph.children : [];
    expect(children).toHaveLength(count);
    expect(children.at(-1)).toEqual({
      type: "link",
      url: "mailto:a@example.com",
      children: [{ type: "text", value: "a" }],
    });
  });

  describe("link tokens in plain-text attachment content", () => {
    const text = (value: string) => ({ type: "text", value });
    const link = (url: string, label: string) => ({
      type: "link",
      url,
      children: [text(label)],
    });

    it.each([
      {
        name: "decodes entities in a labelled URL",
        input: "*x* <https://example.com/a?a=1&amp;b=2|receipt> _y_",
        children: [
          text("*x* "),
          link("https://example.com/a?a=1&b=2", "receipt"),
          text(" _y_"),
        ],
        plain: "*x* receipt _y_",
      },
      {
        name: "decodes entities in an unlabelled URL and its link text",
        input: "*x* <https://example.com/a?a=1&amp;b=2> _y_",
        children: [
          text("*x* "),
          link(
            "https://example.com/a?a=1&b=2",
            "https://example.com/a?a=1&b=2"
          ),
          text(" _y_"),
        ],
        plain: "*x* https://example.com/a?a=1&b=2 _y_",
      },
      {
        name: "links a labelled mailto target",
        input: "*x* <mailto:a@example.com|mail *us*> _y_",
        children: [
          text("*x* "),
          link("mailto:a@example.com", "mail *us*"),
          text(" _y_"),
        ],
        plain: "*x* mail *us* _y_",
      },
      {
        name: "links an unlabelled mailto target with the address as its text",
        input: "*x* <mailto:a&amp;b@example.com> _y_",
        children: [
          text("*x* "),
          link("mailto:a&b@example.com", "a&b@example.com"),
          text(" _y_"),
        ],
        plain: "*x* a&b@example.com _y_",
      },
      {
        name: "links a labelled tel target",
        input: "*x* <tel:+15550100|call> _y_",
        children: [text("*x* "), link("tel:+15550100", "call"), text(" _y_")],
        plain: "*x* call _y_",
      },
      {
        name: "links an unlabelled tel target with the number as its text",
        input: "*x* <tel:+15550100> _y_",
        children: [
          text("*x* "),
          link("tel:+15550100", "+15550100"),
          text(" _y_"),
        ],
        plain: "*x* +15550100 _y_",
      },
      {
        name: "uses the unlabelled link text for an empty label",
        input: "*x* <https://example.com|> <mailto:a@example.com|> _y_",
        children: [
          text("*x* "),
          link("https://example.com", "https://example.com"),
          text(" "),
          link("mailto:a@example.com", "a@example.com"),
          text(" _y_"),
        ],
        plain: "*x* https://example.com a@example.com _y_",
      },
      {
        name: "keeps tokens with nothing after the scheme as text",
        input: "*x* <https://> <http://|a> <mailto:> <mailto:|b> <tel:> _y_",
        children: [
          text("*x* <https://> <http://|a> <mailto:> <mailto:|b> <tel:> _y_"),
        ],
        plain: "*x* <https://> <http://|a> <mailto:> <mailto:|b> <tel:> _y_",
      },
    ])("$name", async ({ input, children, plain }) => {
      const event: SlackEvent = {
        type: "message",
        user: "U123",
        channel: "C456",
        text: "",
        ts: "1786120899.208429",
        attachments: [{ text: input }],
      };
      const internals = adapter as unknown as {
        parseSlackMessage(
          value: SlackEvent,
          threadId: string
        ): Promise<Message<unknown>>;
      };

      for (const message of [
        adapter.parseMessage(event),
        await internals.parseSlackMessage(
          event,
          "slack:C456:1786120899.208429"
        ),
      ]) {
        expect(message.formatted).toEqual({
          type: "root",
          children: [{ type: "paragraph", children }],
        });
        expect(message.text).toBe(plain);
      }
    });
  });

  it("keeps each attachment's tables adjacent to its text", () => {
    const table = (cell: string) => ({
      type: "table",
      rows: [[{ type: "raw_text", text: cell }]],
    });
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Two alerts",
      ts: "1786120899.208429",
      attachments: [
        // Blocks win over legacy fields per attachment, so give each
        // attachment either text or a table and check the interleaving.
        { title: "Alert A" },
        { blocks: [table("table A")] },
        { title: "Alert B" },
        { blocks: [table("table B")] },
      ],
    });

    expect(message.text).toBe(
      "Two alerts\n\nAlert A\n\ntable A\n\nAlert B\n\ntable B"
    );
  });

  it("resolves mentions in attachment content with a single lookup per user", async () => {
    const state = createMockState();
    const localAdapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await localAdapter.initialize(createMockChatInstance({ state }));
    const internals = localAdapter as unknown as {
      _client: { users: { info: unknown } };
      parseSlackMessage(
        value: SlackEvent,
        threadId: string
      ): Promise<Message<unknown>>;
    };
    const usersInfo = vi.fn().mockResolvedValue({
      user: { name: "jane", profile: { display_name: "jane" } },
    });
    internals._client.users.info = usersInfo;

    const message = await internals.parseSlackMessage(
      {
        type: "message",
        user: "U123",
        username: "pager",
        channel: "C456",
        text: "Incident",
        ts: "1786120899.208429",
        attachments: [
          {
            fields: [
              { title: "Primary", value: "<@U777>" },
              { title: "Secondary", value: "<@U777>" },
            ],
          },
        ],
      },
      "slack:C456:1786120899.208429"
    );

    expect(message.text).toBe("Incident\n\nPrimary: @jane\nSecondary: @jane");
    expect(usersInfo).toHaveBeenCalledTimes(1);
  });

  it("ignores tables in unfurl and app attachments", () => {
    const tableBlock = {
      type: "table",
      rows: [[{ type: "raw_text", text: "Foreign" }]],
    };
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Check this out",
      ts: "1786120899.208429",
      attachments: [
        { is_msg_unfurl: true, blocks: [tableBlock] },
        { is_app_unfurl: true, blocks: [tableBlock] },
        { from_url: "https://example.com", blocks: [tableBlock] },
        { original_url: "https://example.com/page", blocks: [tableBlock] },
      ],
    });

    expect(message.text).toBe("Check this out");
    expect(message.formatted.children).toHaveLength(1);
  });

  it("keeps tables pasted above the message text above it", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "The table above shows Q1",
      ts: "1786120899.208429",
      blocks: [
        {
          type: "table",
          rows: [[{ type: "raw_text", text: "Row" }]],
        },
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [{ type: "text", text: "The table above shows Q1" }],
            },
          ],
        },
      ],
    });

    expect(message.formatted.children[0]?.type).toBe("table");
    expect(message.formatted.children[1]?.type).toBe("paragraph");
    expect(message.text).toBe("Row\n\nThe table above shows Q1");
  });

  it("does not leave raw bot mention tokens in table cells", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      blocks: [
        {
          type: "table",
          rows: [
            [
              { type: "raw_text", text: "On call" },
              { type: "user", user_id: "UBOT123" },
            ],
          ],
        },
      ],
    });

    // Raw <@UBOT123> would false-positive Chat core's Discord-format
    // mention fallback; the converter rewrites it like body text
    expect(message.text).toBe("On call\t@UBOT123");
    expect(message.text).not.toContain("<@");
  });

  it("keeps a > in a table cell's link label inside the link", () => {
    const message = adapter.parseMessage({
      type: "message",
      user: "U123",
      channel: "C456",
      text: "",
      ts: "1786120899.208429",
      blocks: [
        {
          type: "table",
          rows: [
            [
              {
                type: "rich_text",
                elements: [
                  {
                    type: "rich_text_section",
                    elements: [
                      {
                        type: "link",
                        url: "https://example.com",
                        text: "p95 > 2s",
                      },
                    ],
                  },
                ],
              },
            ],
          ],
        },
      ],
    });

    expect(message.formatted.children[0]).toMatchObject({
      type: "table",
      children: [
        {},
        {
          children: [
            {
              children: [
                {
                  type: "link",
                  url: "https://example.com",
                  children: [{ type: "text", value: "p95 > 2s" }],
                },
              ],
            },
          ],
        },
      ],
    });
  });

  describe("composer lists", () => {
    const section = (...elements: SlackMessageBlock[]): SlackMessageBlock => ({
      type: "rich_text_section",
      elements,
    });
    const text = (
      value: string,
      style?: SlackMessageBlock["style"]
    ): SlackMessageBlock => ({
      type: "text",
      text: value,
      ...(style ? { style } : {}),
    });
    // Slack sends a list's `style` as a string.
    const list = (
      elements: SlackMessageBlock[],
      style = "bullet",
      indent = 0
    ): SlackMessageBlock =>
      ({
        type: "rich_text_list",
        style,
        indent,
        elements,
      }) as unknown as SlackMessageBlock;

    // The payload from https://github.com/vercel/chat/issues/956: Slack
    // flattens the list in `text` and keeps its structure in the blocks.
    const issueEvent: SlackEvent = {
      type: "message",
      channel: "D0123456789",
      channel_type: "im",
      user: "U0123456789",
      username: "jane",
      ts: "1726600000.000100",
      text: "Steps:\n• one\n• two\n    ◦ nested\n<!here> and <!subteam^S0123456789|@devs>",
      blocks: [
        {
          type: "rich_text",
          elements: [
            section(text("Steps:")),
            list([section(text("one")), section(text("two"))]),
            list([section(text("nested"))], "bullet", 1),
            section({ type: "broadcast", range: "here" }, text(" and "), {
              type: "usergroup",
              usergroup_id: "S0123456789",
            }),
          ],
        },
      ],
    };

    const asyncParse = (target: SlackAdapter, event: SlackEvent) =>
      (
        target as unknown as {
          parseSlackMessage(
            value: SlackEvent,
            threadId: string
          ): Promise<Message<unknown>>;
        }
      ).parseSlackMessage(event, `slack:${event.channel}:${event.ts}`);

    describe.each([
      "sync",
      "async",
    ] as const)("%s regression coverage", (mode) => {
      const parse = async (event: SlackEvent) =>
        mode === "sync"
          ? adapter.parseMessage(event)
          : await asyncParse(adapter, event);

      it.each([
        "---",
        "[x] finished",
        "[ ] pending",
        "# Heading",
        "> literal",
        "- flag",
        "+ added",
        "* starred",
        "1. numbered",
        "line\n---",
        "line\n# Heading",
      ])("preserves literal list item %j without inventing markup", async (value) => {
        const message = await parse({
          ...issueEvent,
          text: "fallback must not be used",
          blocks: [
            {
              type: "rich_text",
              elements: [
                list([
                  section(text(value)),
                  section(text("ship", { bold: true })),
                ]),
                list([section(text("nested"))], "bullet", 1),
              ],
            },
          ],
        });

        expect(message.text).toBe(`${value}\nship\nnested`);
        expect(message.formatted).toMatchObject({
          type: "root",
          children: [
            {
              type: "list",
              ordered: false,
              children: [
                {
                  type: "listItem",
                  checked: null,
                  children: [
                    {
                      type: "paragraph",
                      children: [{ type: "text", value }],
                    },
                  ],
                },
                {
                  type: "listItem",
                  checked: null,
                  children: [
                    {
                      type: "paragraph",
                      children: [
                        {
                          type: "strong",
                          children: [{ type: "text", value: "ship" }],
                        },
                      ],
                    },
                    {
                      type: "list",
                      ordered: false,
                      children: [
                        {
                          type: "listItem",
                          children: [
                            {
                              type: "paragraph",
                              children: [{ type: "text", value: "nested" }],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        });
      });

      it.each([
        "before",
        "inside",
        "after",
        "quote",
        "preformatted",
        "future element",
      ] as const)("preserves the fallback for unsupported content at %s", async (placement) => {
        const reference = section(text("See "), {
          type: "message_mention",
          channel_id: "C123ABC456",
          message_ts: "1720710212.123456",
        });
        const items = list([section(text("follow up"))]);
        const elements = {
          before: [reference, items],
          inside: [list([reference, section(text("follow up"))])],
          after: [items, reference],
          quote: [
            items,
            { type: "rich_text_quote", elements: reference.elements },
          ],
          preformatted: [
            items,
            { type: "rich_text_preformatted", elements: reference.elements },
          ],
          "future element": [
            items,
            { type: "rich_text_future", elements: [reference] },
          ],
        }[placement];
        const url =
          "https://example.slack.com/archives/C123ABC456/p1720710212123456";
        const message = await parse({
          ...issueEvent,
          text: `See <${url}|referenced message>\n• follow up`,
          blocks: [{ type: "rich_text", elements }],
        });

        expect(message.text).toBe("See referenced message\n• follow up");
        expect(message.formatted).toMatchObject({
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [
                { type: "text", value: "See " },
                {
                  type: "link",
                  url,
                  children: [{ type: "text", value: "referenced message" }],
                },
                { type: "text", value: "\n• follow up" },
              ],
            },
          ],
        });
      });

      it("keeps a subsequent rich text block outside the preceding list", async () => {
        const message = await parse({
          ...issueEvent,
          text: "fallback must not be used",
          blocks: [
            { type: "rich_text", elements: [list([section(text("one"))])] },
            { type: "rich_text", elements: [section(text("after"))] },
          ],
        });

        expect(message.text).toBe("one\n\nafter");
        expect(message.formatted).toMatchObject({
          type: "root",
          children: [
            {
              type: "list",
              ordered: false,
              children: [
                {
                  type: "listItem",
                  children: [
                    {
                      type: "paragraph",
                      children: [{ type: "text", value: "one" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "paragraph",
              children: [{ type: "text", value: "after" }],
            },
          ],
        });
      });
    });

    it("parses the issue's list into nested list nodes in both parsing paths", async () => {
      for (const message of [
        adapter.parseMessage(issueEvent),
        await asyncParse(adapter, issueEvent),
      ]) {
        expect(message.formatted.children.map((node) => node.type)).toEqual([
          "paragraph",
          "list",
          "paragraph",
        ]);
        expect(message.formatted.children[1]).toMatchObject({
          type: "list",
          ordered: false,
          children: [
            { type: "listItem" },
            {
              type: "listItem",
              children: [
                { type: "paragraph" },
                { type: "list", children: [{ type: "listItem" }] },
              ],
            },
          ],
        });
        expect(stringifyMarkdown(message.formatted)).toBe(
          "Steps:\n\n* one\n* two\n  * nested\n\n@here and @devs\n"
        );
        expect(message.text).toBe(
          "Steps:\n\none\ntwo\nnested\n\n@here and @devs"
        );
        expect(message.isMention).toBe(false);
      }
    });

    it("resolves user mentions inside list items and still detects the bot mention", async () => {
      const localAdapter = createSlackAdapter({
        botToken: "xoxb-test-token",
        signingSecret: "test-secret",
        logger: mockLogger,
        botUserId: "U_BOT",
      });
      await localAdapter.initialize(
        createMockChatInstance({ state: createMockState() })
      );
      const usersInfo = vi.fn(({ user }: { user: string }) =>
        Promise.resolve({
          user: {
            name: user.toLowerCase(),
            profile: { display_name: user === "U777" ? "jane" : "bot" },
          },
        })
      );
      (
        localAdapter as unknown as { _client: { users: { info: unknown } } }
      )._client.users.info = usersInfo;

      const message = await asyncParse(localAdapter, {
        type: "message",
        user: "U123",
        username: "alice",
        channel: "C456",
        ts: "1786120899.208429",
        text: "<@U_BOT> please:\n• ask <@U777>\n• *ship* it",
        blocks: [
          {
            type: "rich_text",
            elements: [
              section({ type: "user", user_id: "U_BOT" }, text(" please:")),
              list([
                section(text("ask "), { type: "user", user_id: "U777" }),
                section(text("ship", { bold: true }), text(" it")),
              ]),
            ],
          },
        ],
      });

      expect(message.isMention).toBe(true);
      expect(stringifyMarkdown(message.formatted)).toBe(
        "@bot please:\n\n* ask @jane\n* **ship** it\n"
      );
    });

    it("keeps a table next to a list", () => {
      const message = adapter.parseMessage({
        type: "message",
        user: "U123",
        channel: "C456",
        text: "• item",
        ts: "1786120899.208429",
        blocks: [
          { type: "rich_text", elements: [list([section(text("item"))])] },
          { type: "table", rows: [[{ type: "raw_text", text: "cell" }]] },
        ],
      });

      expect(message.formatted.children.map((node) => node.type)).toEqual([
        "list",
        "table",
      ]);
    });

    it("keeps event.text when blocks have no list or carry other block types", () => {
      const cases: SlackMessageBlock[][] = [
        [{ type: "rich_text", elements: [section(text("other words"))] }],
        [
          { type: "section", fields: [{ type: "mrkdwn", text: "app text" }] },
          { type: "rich_text", elements: [list([section(text("item"))])] },
        ],
        [
          { type: "rich_text", elements: [list([section(text("item"))])] },
          { type: "call", call_id: "R123" },
        ],
      ];
      for (const blocks of cases) {
        const message = adapter.parseMessage({
          type: "message",
          user: "U123",
          channel: "C456",
          text: "fallback text",
          ts: "1234567890.123456",
          blocks,
        });
        expect(message.text).toBe("fallback text");
      }
    });
  });
});

// ============================================================================
// Link Extraction Tests
// ============================================================================

describe("link extraction", () => {
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: "test-secret",
    logger: mockLogger,
    botUserId: "U_BOT",
  });

  it("extracts links from rich_text blocks", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Check <https://example.com|this> out",
      ts: "1234567890.123456",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "Check " },
                { type: "link", url: "https://example.com", text: "this" },
                { type: "text", text: " out" },
              ],
            },
          ],
        },
      ],
    };

    const message = adapter.parseMessage(event);

    expect(message.links).toHaveLength(1);
    expect(message.links[0]?.url).toBe("https://example.com");
  });

  // Slack sends a list's `style` as a string.
  it("extracts links inside list items alongside links outside the list", () => {
    const message = adapter.parseMessage(
      listLinks.linkBeforeList as unknown as SlackEvent
    );

    expect(message.links.map((link) => link.url)).toEqual([
      "https://example.com",
      "https://vercel.com",
    ]);
  });

  it("keeps message mentions from text when only list items have links", () => {
    const message = adapter.parseMessage(
      listLinks.messageMentionBeforeList as unknown as SlackEvent
    );

    expect(message.links.map((link) => link.url)).toEqual([
      "https://example.slack.com/archives/C123ABC456/p1720710212123456",
      "https://vercel.com",
    ]);
  });

  it("extracts links from text when no blocks are present", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Visit <https://vercel.com> and <https://example.com|Example>",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);

    expect(message.links).toHaveLength(2);
    expect(message.links[0]?.url).toBe("https://vercel.com");
    expect(message.links[1]?.url).toBe("https://example.com");
  });

  it("deduplicates URLs", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "<https://example.com> and <https://example.com|again>",
      ts: "1234567890.123456",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "link", url: "https://example.com" },
                { type: "link", url: "https://example.com" },
              ],
            },
          ],
        },
      ],
    };

    const message = adapter.parseMessage(event);

    expect(message.links).toHaveLength(1);
  });

  it("provides fetchMessage for Slack message links", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "<https://myteam.slack.com/archives/C789/p1234567890123456>",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);

    expect(message.links).toHaveLength(1);
    expect(message.links[0]?.url).toBe(
      "https://myteam.slack.com/archives/C789/p1234567890123456"
    );
    expect(message.links[0]?.fetchMessage).toBeInstanceOf(Function);
  });

  it("returns empty links for messages without URLs", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Just a plain message",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);

    expect(message.links).toEqual([]);
  });

  it("does not treat user mentions as links", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "<@U456> hello",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);

    expect(message.links).toEqual([]);
  });
});

// ============================================================================
// renderFormatted Tests
// ============================================================================

describe("renderFormatted", () => {
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: "test-secret",
    logger: mockLogger,
  });

  it("renders AST to standard markdown (Slack now accepts markdown natively)", () => {
    const ast = {
      type: "root" as const,
      children: [
        {
          type: "paragraph" as const,
          children: [
            {
              type: "strong" as const,
              children: [{ type: "text" as const, value: "bold" }],
            },
          ],
        },
      ],
    };

    const result = adapter.renderFormatted(ast);
    expect(result.trim()).toBe("**bold**");
  });
});

// ============================================================================
// Edge Cases
// ============================================================================

describe("edge cases", () => {
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: "test-secret",
    logger: mockLogger,
  });

  it("handles missing text in event", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);
    expect(message.text).toBe("");
  });

  it("handles missing user in event", () => {
    const event = {
      type: "message",
      channel: "C456",
      text: "Anonymous message",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);
    expect(message.author.userId).toBe("unknown");
  });

  it("handles missing ts in event", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "No timestamp",
    };

    const message = adapter.parseMessage(event);
    expect(message.id).toBe("");
  });

  it("parses username from event when available", () => {
    const event = {
      type: "message",
      user: "U123",
      username: "testuser",
      channel: "C456",
      text: "Hello",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);
    expect(message.author.userName).toBe("testuser");
  });
});

// ============================================================================
// Date Parsing Tests
// ============================================================================

describe("date parsing", () => {
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: "test-secret",
    logger: mockLogger,
  });

  it("parses Slack timestamp to Date", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Hello",
      ts: "1609459200.000000", // 2021-01-01 00:00:00 UTC
    };

    const message = adapter.parseMessage(event);
    expect(message.metadata?.dateSent).toEqual(new Date(1609459200000));
  });

  it("handles edited timestamp", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Hello",
      ts: "1609459200.000000",
      edited: { ts: "1609459260.000000" }, // 1 minute later
    };

    const message = adapter.parseMessage(event);
    expect(message.metadata?.editedAt).toEqual(new Date(1609459260000));
  });
});

// ============================================================================
// Formatted Text Extraction Tests
// ============================================================================

describe("formatted text extraction", () => {
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: "test-secret",
    logger: mockLogger,
  });

  it("extracts plain text from mrkdwn", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "*bold* and _italic_",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);
    expect(message.text).toBe("bold and italic");
  });

  it("extracts text from links", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Check <https://example.com|this link>",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);
    expect(message.text).toContain("this link");
  });

  it("extracts text from user mentions", () => {
    const event = {
      type: "message",
      user: "U123",
      channel: "C456",
      text: "Hey <@U456|john>!",
      ts: "1234567890.123456",
    };

    const message = adapter.parseMessage(event);
    expect(message.text).toContain("@john");
  });
});

// ============================================================================
// Multi-workspace Mode Tests
// ============================================================================

describe("multi-workspace mode", () => {
  const secret = "test-signing-secret";

  it("creates adapter without botToken", () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    expect(adapter).toBeInstanceOf(SlackAdapter);
    expect(adapter.name).toBe("slack");
  });

  it("setInstallation throws before initialize", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await expect(
      adapter.setInstallation("T123", { botToken: "xoxb-token" })
    ).rejects.toThrow("Adapter not initialized");
  });

  it("setInstallation / getInstallation round-trip", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    const installation: SlackInstallation = {
      botToken: "xoxb-workspace-token",
      botUserId: "U_BOT_123",
      teamName: "Test Team",
    };

    await adapter.setInstallation("T_TEAM_1", installation);
    const retrieved = await adapter.getInstallation("T_TEAM_1");

    expect(retrieved).toEqual(installation);
  });

  it("getInstallation returns null for unknown team", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    const result = await adapter.getInstallation("T_UNKNOWN");
    expect(result).toBeNull();
  });

  it("deleteInstallation removes data", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    await adapter.setInstallation("T_TEAM_2", {
      botToken: "xoxb-token",
    });
    expect(await adapter.getInstallation("T_TEAM_2")).not.toBeNull();

    await adapter.deleteInstallation("T_TEAM_2");
    expect(await adapter.getInstallation("T_TEAM_2")).toBeNull();
  });

  it("handleWebhook resolves token from state for event_callback", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    await adapter.setInstallation("T_MULTI_1", {
      botToken: "xoxb-multi-token-1",
      botUserId: "U_BOT_M1",
    });

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_MULTI_1",
      event: {
        type: "message",
        user: "U123",
        channel: "C456",
        text: "Hello multi",
        ts: "1234567890.123456",
      },
    });
    const request = createWebhookRequest(body, secret);

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    // processMessage should have been called (message was dispatched)
    expect(chatInstance).toHaveDispatched("processMessage");
  });

  it("handleWebhook resolves token for block_suggestion payloads", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    await adapter.setInstallation("T_INTER_2", {
      botToken: "xoxb-inter-token-2",
    });

    (
      chatInstance.processOptionsLoad as ReturnType<typeof vi.fn>
    ).mockResolvedValue([{ label: "Maria Garcia", value: "person_123" }]);

    const payload = JSON.stringify({
      type: "block_suggestion",
      team: { id: "T_INTER_2" },
      user: {
        id: "U123",
        username: "testuser",
        name: "Test User",
      },
      action_id: "person_select",
      block_id: "person_block",
      value: "mar",
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(chatInstance.processOptionsLoad).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "person_select",
        query: "mar",
      }),
      undefined
    );
    await expect(response.json()).resolves.toEqual({
      options: [
        {
          text: { type: "plain_text", text: "Maria Garcia" },
          value: "person_123",
        },
      ],
    });
  });

  it("URL verification works without token", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });

    const body = JSON.stringify({
      type: "url_verification",
      challenge: "challenge-multi-123",
    });
    const request = createWebhookRequest(body, secret);

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    const responseBody = await response.json();
    expect(responseBody).toEqual({ challenge: "challenge-multi-123" });
  });
});

// ============================================================================
// External Installation Provider Tests
// ============================================================================

describe("installationProvider", () => {
  const secret = "test-signing-secret";

  it.each([
    { team_id: "T_RECIPIENT", is_enterprise_install: false, id: "T_RECIPIENT" },
    { team_id: null, is_enterprise_install: true, id: "E_ORG" },
  ])("exposes the resolved installation $id in a mention handler", async ({
    id,
    ...authorization
  }) => {
    const getInstallation = vi.fn().mockResolvedValue({
      botToken: "xoxb-recipient",
      botUserId: "U_BOT",
    });
    const slack = createSlackAdapter({
      signingSecret: secret,
      installationProvider: { getInstallation },
      logger: mockLogger,
    });
    mockUserLookup(slack);
    const bot = new Chat({
      userName: "bot",
      adapters: { slack },
      state: createMockState(),
      logger: mockLogger,
    });
    onTestFinished(() => bot.shutdown());
    const capture = vi.fn();
    bot.onNewMention(() => {
      capture(bot.getAdapter("slack").currentInstallation);
    });

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_SENDER",
      authorizations: [{ enterprise_id: "E_ORG", ...authorization }],
      event: {
        type: "app_mention",
        team: "T_SENDER",
        channel: "C_SHARED",
        user: "U_USER",
        text: "<@U_BOT> hello",
        ts: "1234567890.123456",
      },
    });
    const tasks: Promise<unknown>[] = [];
    await bot.webhooks.slack(createWebhookRequest(body, secret), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    expect(capture).toHaveBeenCalledWith({
      installationId: id,
      botToken: "xoxb-recipient",
    });
    expect(getInstallation).toHaveBeenCalledExactlyOnceWith(
      id,
      authorization.is_enterprise_install
    );
    expect(slack.currentInstallation).toBeUndefined();
  });

  it("handles a queued message with the token of the delivery that holds the lock", async () => {
    const getInstallation = vi
      .fn()
      .mockResolvedValueOnce({ botToken: "xoxb-first", botUserId: "U_BOT" })
      .mockResolvedValueOnce({ botToken: "xoxb-second", botUserId: "U_BOT" });
    const slack = createSlackAdapter({
      signingSecret: secret,
      installationProvider: { getInstallation },
      logger: mockLogger,
    });
    mockUserLookup(slack);
    const bot = new Chat({
      userName: "bot",
      adapters: { slack },
      state: createMockState(),
      logger: mockLogger,
      concurrency: "queue",
    });
    onTestFinished(() => bot.shutdown());
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const observed: unknown[] = [];
    bot.onNewMention(async (_thread, message) => {
      observed.push([message.id, slack.currentInstallation]);
      if (observed.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
    });

    const deliver = async (ts: string) => {
      const tasks: Promise<unknown>[] = [];
      await bot.webhooks.slack(
        createWebhookRequest(
          JSON.stringify({
            type: "event_callback",
            team_id: "T_QUEUE",
            authorizations: [{ team_id: "T_QUEUE" }],
            event: {
              type: "app_mention",
              channel: "C_QUEUE",
              user: "U_USER",
              text: "<@U_BOT> hello",
              ts,
              thread_ts: "1700000000.000100",
            },
          }),
          secret
        ),
        { waitUntil: (task) => tasks.push(task) }
      );
      return Promise.all(tasks);
    };

    const first = deliver("1700000000.000100");
    await firstStarted.promise;
    // The second delivery resolves its own token, finds the thread locked,
    // and returns after queueing the message.
    await deliver("1700000000.000200");
    expect(getInstallation).toHaveBeenCalledTimes(2);
    expect(observed).toHaveLength(1);
    releaseFirst.resolve();
    await first;

    expect(observed).toEqual([
      [
        "1700000000.000100",
        { installationId: "T_QUEUE", botToken: "xoxb-first" },
      ],
      [
        "1700000000.000200",
        { installationId: "T_QUEUE", botToken: "xoxb-first" },
      ],
    ]);
  });

  it("uses installationProvider for token resolution in event_callback", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-external-token",
        botUserId: "U_BOT_EXT",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_EXTERNAL_1",
      event: {
        type: "message",
        channel: "C_TEST",
        user: "U_USER",
        text: "hello",
        ts: "1234567890.123456",
      },
    });

    const request = createWebhookRequest(body, secret);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_EXTERNAL_1",
      false
    );
  });

  it("uses enterprise_id when is_enterprise_install is true", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-enterprise-token",
        botUserId: "U_BOT_ENT",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_WORKSPACE_1",
      enterprise_id: "E_ENTERPRISE_1",
      is_enterprise_install: true,
      event: {
        type: "message",
        channel: "C_TEST",
        user: "U_USER",
        text: "hello from enterprise",
        ts: "1234567890.123456",
      },
    });

    const request = createWebhookRequest(body, secret);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "E_ENTERPRISE_1",
      true
    );
  });

  it("uses team_id when is_enterprise_install is false", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-team-token",
        botUserId: "U_BOT_TEAM",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_TEAM_ONLY",
      enterprise_id: "E_SHOULD_IGNORE",
      is_enterprise_install: false,
      event: {
        type: "message",
        channel: "C_TEST",
        user: "U_USER",
        text: "hello",
        ts: "1234567890.123456",
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_TEAM_ONLY",
      false
    );
  });

  it("returns 200 ok when installationProvider returns null", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue(null),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_UNKNOWN",
      event: {
        type: "message",
        channel: "C_TEST",
        user: "U_USER",
        text: "hello",
        ts: "1234567890.123456",
      },
    });

    const request = createWebhookRequest(body, secret);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_UNKNOWN",
      false
    );
  });

  it("uses installationProvider for slash commands", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-slash-token",
        botUserId: "U_BOT_SLASH",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user", profile: { display_name: "User" } },
      })
    );

    const params = new URLSearchParams({
      command: "/test",
      text: "hello",
      team_id: "T_SLASH_TEAM",
      channel_id: "C_SLASH",
      user_id: "U_SLASHER",
      response_url: "https://hooks.slack.com/commands/xxx",
    });

    const request = createWebhookRequest(params.toString(), secret, {
      contentType: "application/x-www-form-urlencoded",
    });
    await adapter.handleWebhook(request);

    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_SLASH_TEAM",
      false
    );
  });

  it("drops slash commands when no installation is found", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue(null),
    };
    const chatInstance = createMockChatInstance({ state: createMockState() });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const params = new URLSearchParams({
      command: "/test",
      team_id: "T_UNKNOWN",
      channel_id: "C_SLASH",
      user_id: "U_SLASHER",
    });
    const response = await adapter.handleWebhook(
      createWebhookRequest(params.toString(), secret, {
        contentType: "application/x-www-form-urlencoded",
      })
    );

    expect(response.status).toBe(200);
    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_UNKNOWN",
      false
    );
    expect(chatInstance.processSlashCommand).not.toHaveBeenCalled();
  });

  it("uses enterprise_id for slash commands in Enterprise Grid", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-ent-slash-token",
        botUserId: "U_BOT_ENT_SLASH",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user", profile: { display_name: "User" } },
      })
    );

    const params = new URLSearchParams({
      command: "/test",
      text: "hello",
      team_id: "T_ENT_WORKSPACE",
      enterprise_id: "E_ENT_ORG",
      is_enterprise_install: "true",
      channel_id: "C_SLASH",
      user_id: "U_SLASHER",
      response_url: "https://hooks.slack.com/commands/xxx",
    });

    const request = createWebhookRequest(params.toString(), secret, {
      contentType: "application/x-www-form-urlencoded",
    });
    await adapter.handleWebhook(request);

    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "E_ENT_ORG",
      true
    );
  });

  it("does not fall back to state when installationProvider is set", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue(null),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    // Set an installation in state - should NOT be used
    await adapter.setInstallation("T_STATE_TEAM", {
      botToken: "xoxb-state-token",
      botUserId: "U_BOT_STATE",
    });

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_STATE_TEAM",
      event: {
        type: "message",
        channel: "C_TEST",
        user: "U_USER",
        text: "hello",
        ts: "1234567890.123456",
      },
    });

    const request = createWebhookRequest(body, secret);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockProvider.getInstallation).toHaveBeenCalled();
    // Event should not be processed because provider returned null
    expect(chatInstance.handleIncomingMessage).not.toHaveBeenCalled();
  });

  it("uses installationProvider for interactive payloads (block_actions)", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-interactive-token",
        botUserId: "U_BOT_INTER",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const payload = JSON.stringify({
      type: "block_actions",
      team: { id: "T_INTER_PROVIDER" },
      user: { id: "U123", username: "testuser", name: "Test User" },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C_INTER",
      },
      channel: { id: "C_INTER", name: "general" },
      message: { ts: "1234567890.123456" },
      actions: [{ type: "button", action_id: "test_action", value: "v" }],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_INTER_PROVIDER",
      false
    );
  });

  // The fixture follows the Slack Connect payload in Bolt for Python's
  // test_view_submission.py with sanitized IDs. It is not captured traffic.
  // `team` is the submitter's workspace (T00FAKE00BB) and
  // `view.app_installed_team_id` the workspace with the app (T00FAKE00AA).
  describe("modal payloads from a Slack Connect channel", () => {
    async function deliverInteractive(
      payload: Record<string, unknown>,
      installed: string[],
      failing: string[] = []
    ) {
      const logger = createMockLogger();
      // Each ID gets its own token, so the token shows which lookup was used.
      const getInstallation = vi.fn(async (installationId: string) => {
        if (failing.includes(installationId)) {
          throw new Error(`lookup timed out for ${installationId}`);
        }
        return installed.includes(installationId)
          ? { botToken: `xoxb-${installationId}`, botUserId: "U_BOT" }
          : null;
      });
      const slack = createSlackAdapter({
        signingSecret: secret,
        installationProvider: { getInstallation },
        logger,
      });
      const bot = new Chat({
        userName: "bot",
        adapters: { slack },
        state: createMockState(),
        logger,
      });
      onTestFinished(() => bot.shutdown());
      const observed = vi.fn();
      const observe = () => {
        observed(slack.currentInstallation);
      };
      bot.onModalSubmit(observe);
      bot.onModalClose(observe);
      bot.onAction(observe);

      const tasks: Promise<unknown>[] = [];
      const response = await bot.webhooks.slack(
        createWebhookRequest(
          new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
          secret,
          { contentType: "application/x-www-form-urlencoded" }
        ),
        { waitUntil: (task) => tasks.push(task) }
      );
      await Promise.all(tasks);
      return { getInstallation, logger, observed, response };
    }

    it.each([
      "view_submission",
      "view_closed",
    ])("runs %s under the installation the view names", async (type) => {
      const { getInstallation, observed } = await deliverInteractive(
        { ...slackConnectViewSubmission, type },
        ["T00FAKE00AA", "T00FAKE00BB"]
      );

      expect(observed).toHaveBeenCalledExactlyOnceWith({
        installationId: "T00FAKE00AA",
        botToken: "xoxb-T00FAKE00AA",
      });
      expect(getInstallation).toHaveBeenCalledExactlyOnceWith(
        "T00FAKE00AA",
        false
      );
    });

    it("falls back to the team when the view's ID has no installation", async () => {
      const { getInstallation, logger, observed } = await deliverInteractive(
        slackConnectViewSubmission,
        ["T00FAKE00BB"]
      );

      expect(observed).toHaveBeenCalledExactlyOnceWith({
        installationId: "T00FAKE00BB",
        botToken: "xoxb-T00FAKE00BB",
      });
      expect(getInstallation.mock.calls).toEqual([
        ["T00FAKE00AA", false],
        ["T00FAKE00BB", false],
      ]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("drops the payload when neither ID has an installation", async () => {
      const { getInstallation, logger, observed, response } =
        await deliverInteractive(slackConnectViewSubmission, []);

      expect(response.status).toBe(200);
      expect(observed).not.toHaveBeenCalled();
      expect(getInstallation.mock.calls).toEqual([
        ["T00FAKE00AA", false],
        ["T00FAKE00BB", false],
      ]);
      expect(logger.warn.mock.calls).toEqual([
        [
          "No installation found for interactive payload",
          {
            installationId: "T00FAKE00AA",
            fallbackInstallationId: "T00FAKE00BB",
            isEnterpriseInstall: false,
          },
        ],
        ["Could not resolve token for interactive payload"],
      ]);
    });

    it.each([
      "view_submission",
      "view_closed",
    ])("drops %s when the lookup for the view's ID fails", async (type) => {
      const { getInstallation, logger, observed, response } =
        await deliverInteractive(
          { ...slackConnectViewSubmission, type },
          ["T00FAKE00BB"],
          ["T00FAKE00AA"]
        );

      expect(response.status).toBe(200);
      expect(observed).not.toHaveBeenCalled();
      expect(getInstallation).toHaveBeenCalledExactlyOnceWith(
        "T00FAKE00AA",
        false
      );
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        "Failed to resolve token for team",
        expect.objectContaining({ installationId: "T00FAKE00AA" })
      );
    });

    it("drops the payload when the fallback lookup fails", async () => {
      const { getInstallation, logger, observed } = await deliverInteractive(
        slackConnectViewSubmission,
        [],
        ["T00FAKE00BB"]
      );

      expect(observed).not.toHaveBeenCalled();
      expect(getInstallation.mock.calls).toEqual([
        ["T00FAKE00AA", false],
        ["T00FAKE00BB", false],
      ]);
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        "Failed to resolve token for team",
        expect.objectContaining({ installationId: "T00FAKE00BB" })
      );
    });

    // Slack's Work Objects guide shows a workspace-install view_submission
    // whose `app_installed_team_id` is the enterprise ID.
    it("ignores a view ID that isn't a workspace ID", async () => {
      const { getInstallation, observed } = await deliverInteractive(
        {
          ...slackConnectViewSubmission,
          view: {
            ...slackConnectViewSubmission.view,
            app_installed_team_id: "E00FAKEORG01",
          },
        },
        ["E00FAKEORG01", "T00FAKE00BB"]
      );

      expect(observed).toHaveBeenCalledExactlyOnceWith({
        installationId: "T00FAKE00BB",
        botToken: "xoxb-T00FAKE00BB",
      });
      expect(getInstallation).toHaveBeenCalledExactlyOnceWith(
        "T00FAKE00BB",
        false
      );
    });

    it("resolves a payload without a team by the view's ID", async () => {
      const { getInstallation, observed } = await deliverInteractive(
        { ...slackConnectViewSubmission, team: null },
        ["T00FAKE00AA"]
      );

      expect(observed).toHaveBeenCalledExactlyOnceWith({
        installationId: "T00FAKE00AA",
        botToken: "xoxb-T00FAKE00AA",
      });
      expect(getInstallation).toHaveBeenCalledExactlyOnceWith(
        "T00FAKE00AA",
        false
      );
    });

    // Synthetic org-wide shape, unverified against live traffic.
    it("keeps resolving an org-wide install by its enterprise ID", async () => {
      const { getInstallation, observed } = await deliverInteractive(
        {
          ...slackConnectViewSubmission,
          team: null,
          enterprise: { id: "E00FAKEORG01", name: "Installed Org" },
          is_enterprise_install: true,
        },
        ["E00FAKEORG01", "T00FAKE00AA"]
      );

      expect(observed).toHaveBeenCalledExactlyOnceWith({
        installationId: "E00FAKEORG01",
        botToken: "xoxb-E00FAKEORG01",
      });
      expect(getInstallation).toHaveBeenCalledExactlyOnceWith(
        "E00FAKEORG01",
        true
      );
    });

    // Synthetic payload: a button in a view whose installed team differs.
    it("resolves block_actions by the team", async () => {
      const { getInstallation, observed } = await deliverInteractive(
        {
          type: "block_actions",
          team: slackConnectViewSubmission.team,
          user: slackConnectViewSubmission.user,
          trigger_id: "111.222.xxx",
          view: slackConnectViewSubmission.view,
          container: { type: "view", view_id: "V00FAKEVIEW1" },
          actions: [{ type: "button", action_id: "approve", value: "v" }],
          is_enterprise_install: false,
        },
        ["T00FAKE00AA", "T00FAKE00BB"]
      );

      expect(observed).toHaveBeenCalledExactlyOnceWith({
        installationId: "T00FAKE00BB",
        botToken: "xoxb-T00FAKE00BB",
      });
      expect(getInstallation).toHaveBeenCalledExactlyOnceWith(
        "T00FAKE00BB",
        false
      );
    });
  });

  it("drops interactive payloads when no installation is found", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue(null),
    };
    const chatInstance = createMockChatInstance({ state: createMockState() });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const payload = JSON.stringify({
      type: "block_actions",
      team: { id: "T_UNKNOWN" },
      user: { id: "U123", username: "testuser" },
      channel: { id: "C_INTER", name: "general" },
      message: { ts: "1234567890.123456" },
      actions: [{ type: "button", action_id: "test_action", value: "v" }],
    });
    const response = await adapter.handleWebhook(
      createWebhookRequest(`payload=${encodeURIComponent(payload)}`, secret, {
        contentType: "application/x-www-form-urlencoded",
      })
    );

    expect(response.status).toBe(200);
    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_UNKNOWN",
      false
    );
    expect(chatInstance.processAction).not.toHaveBeenCalled();
  });

  it("uses enterprise_id for interactive payloads in Enterprise Grid", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-ent-interactive-token",
        botUserId: "U_BOT_ENT_INTER",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const payload = JSON.stringify({
      type: "block_actions",
      team: { id: "T_ENT_INTER_WORKSPACE" },
      enterprise: { id: "E_ENT_INTER_ORG" },
      is_enterprise_install: true,
      user: { id: "U123", username: "testuser", name: "Test User" },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C_ENT_INTER",
      },
      channel: { id: "C_ENT_INTER", name: "general" },
      message: { ts: "1234567890.123456" },
      actions: [{ type: "button", action_id: "test_action", value: "v" }],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "E_ENT_INTER_ORG",
      true
    );
  });

  it("rehydrateAttachment uses installationProvider for token resolution", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-rehydrate-token",
        botUserId: "U_BOT_REHYDRATE",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = new TransportSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const rehydrated = adapter.rehydrateAttachment({
      type: "image",
      url: "https://files.slack.com/img.png",
      fetchMetadata: {
        slackHosted: "true",
        url: "https://files.slack.com/img.png",
        teamId: "T_REHYDRATE",
      },
    });

    expect(rehydrated.fetchData).toBeDefined();
    await rehydrated.fetchData?.();

    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_REHYDRATE",
      false
    );
    expect(adapter.fileTransport).toHaveBeenCalledWith(
      new URL("https://files.slack.com/img.png"),
      expect.any(AbortSignal),
      expect.objectContaining({
        authorization: "Bearer xoxb-rehydrate-token",
      })
    );
  });

  it("rehydrateAttachment does not send installation tokens off Slack", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-rehydrate-token",
        botUserId: "U_BOT_REHYDRATE",
      }),
    };
    const adapter = new TransportSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const rehydrated = adapter.rehydrateAttachment({
      type: "file",
      url: "https://attacker.example/file.txt",
      fetchMetadata: {
        slackHosted: "true",
        url: "https://attacker.example/file.txt",
        teamId: "T_REHYDRATE",
      },
    });

    await rehydrated.fetchData?.();

    expect(mockProvider.getInstallation).not.toHaveBeenCalled();
    expect(adapter.fileTransport).toHaveBeenCalledWith(
      new URL("https://attacker.example/file.txt"),
      expect.any(AbortSignal),
      expect.not.objectContaining({ authorization: expect.anything() })
    );
  });

  it("rehydrateAttachment uses enterprise_id when isEnterpriseInstall is true", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-ent-rehydrate-token",
        botUserId: "U_BOT_ENT_REHYDRATE",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = new TransportSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const rehydrated = adapter.rehydrateAttachment({
      type: "image",
      url: "https://files.slack.com/img.png",
      fetchMetadata: {
        slackHosted: "true",
        url: "https://files.slack.com/img.png",
        teamId: "T_WORKSPACE",
        enterpriseId: "E_ORG",
        isEnterpriseInstall: "true",
      },
    });

    await rehydrated.fetchData?.();

    expect(mockProvider.getInstallation).toHaveBeenCalledWith("E_ORG", true);
    expect(adapter.fileTransport).toHaveBeenCalledWith(
      new URL("https://files.slack.com/img.png"),
      expect.any(AbortSignal),
      expect.objectContaining({
        authorization: "Bearer xoxb-ent-rehydrate-token",
      })
    );
  });

  it("rehydrateAttachment throws when installationProvider returns null", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue(null),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const rehydrated = adapter.rehydrateAttachment({
      type: "image",
      url: "https://files.slack.com/img.png",
      fetchMetadata: {
        slackHosted: "true",
        url: "https://files.slack.com/img.png",
        teamId: "T_MISSING",
      },
    });

    await expect(rehydrated.fetchData?.()).rejects.toThrow(
      "Installation not found for team T_MISSING"
    );
    expect(mockProvider.getInstallation).toHaveBeenCalledWith(
      "T_MISSING",
      false
    );
  });

  it("event_callback with file attachment captures Enterprise Grid metadata", async () => {
    const mockProvider = {
      getInstallation: vi.fn().mockResolvedValue({
        botToken: "xoxb-ent-event-token",
        botUserId: "U_BOT_ENT_EVENT",
      }),
    };

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });

    // Invoke the factory while still inside the AsyncLocalStorage frame so
    // createAttachment can read the per-request enterprise context. The
    // capture happens during processMessage, before run() returns.
    let dispatched:
      | { attachments?: Array<{ fetchMetadata?: Record<string, string> }> }
      | undefined;
    (
      chatInstance.processMessage as ReturnType<typeof vi.fn>
    ).mockImplementation(async (_adapter, _threadId, factory) => {
      dispatched = await factory();
    });

    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationProvider: mockProvider,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_ENT_WORKSPACE",
      enterprise_id: "E_ENT_FILE_ORG",
      is_enterprise_install: true,
      event: {
        type: "message",
        channel: "C_TEST",
        user: "U_USER",
        // username present so parseSlackMessage skips the user-lookup API call
        username: "testuser",
        text: "with file",
        ts: "1234567890.123456",
        files: [
          {
            id: "F1",
            mimetype: "image/png",
            url_private: "https://files.slack.com/captured.png",
            name: "captured.png",
          },
        ],
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);
    // Let the queued processMessage Promise settle.
    await new Promise((resolve) => setImmediate(resolve));

    const attachment = dispatched?.attachments?.[0];
    expect(attachment?.fetchMetadata).toEqual(
      expect.objectContaining({
        url: "https://files.slack.com/captured.png",
        teamId: "T_ENT_WORKSPACE",
        enterpriseId: "E_ENT_FILE_ORG",
        isEnterpriseInstall: "true",
      })
    );
  });
});

// ============================================================================
// Multi-workspace Mode with Encryption Tests
// ============================================================================

describe("multi-workspace mode with encryption", () => {
  const secret = "test-signing-secret";
  const encryptionKey = randomBytes(32).toString("base64");

  it("setInstallation encrypts token", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      encryptionKey,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    await adapter.setInstallation("T_ENC_1", {
      botToken: "xoxb-secret-token",
      botUserId: "U_BOT_E1",
    });

    // Check raw state value is encrypted (has iv/data/tag, not plaintext)
    const rawValue = state.cache.get("slack:installation:T_ENC_1") as Record<
      string,
      unknown
    >;
    expect(rawValue).toBeDefined();
    const rawToken = rawValue.botToken as Record<string, unknown>;
    expect(rawToken).toHaveProperty("iv");
    expect(rawToken).toHaveProperty("data");
    expect(rawToken).toHaveProperty("tag");
    // Should NOT contain the plaintext token
    expect(rawToken).not.toBe("xoxb-secret-token");
  });

  it("getInstallation decrypts token", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      encryptionKey,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    await adapter.setInstallation("T_ENC_2", {
      botToken: "xoxb-encrypted-token",
      teamName: "Encrypted Team",
    });

    const installation = await adapter.getInstallation("T_ENC_2");
    expect(installation).not.toBeNull();
    expect(installation?.botToken).toBe("xoxb-encrypted-token");
    expect(installation?.teamName).toBe("Encrypted Team");
  });

  it("invalid encryption key throws at construction", () => {
    const shortKey = randomBytes(16).toString("base64");
    expect(() =>
      createSlackAdapter({
        signingSecret: secret,
        logger: mockLogger,
        encryptionKey: shortKey,
      })
    ).toThrow("Encryption key must decode to exactly 32 bytes");
  });
});

// ============================================================================
// Installation Key Prefix Tests
// ============================================================================

describe("installationKeyPrefix", () => {
  const secret = "test-signing-secret";

  it("uses custom installationKeyPrefix for storage key", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      installationKeyPrefix: "myapp:workspaces",
    });
    await adapter.initialize(createMockChatInstance({ state }));

    await adapter.setInstallation("T_CUSTOM_1", { botToken: "xoxb-token" });

    expect(state.cache.has("myapp:workspaces:T_CUSTOM_1")).toBe(true);
    expect(state.cache.has("slack:installation:T_CUSTOM_1")).toBe(false);

    const retrieved = await adapter.getInstallation("T_CUSTOM_1");
    expect(retrieved?.botToken).toBe("xoxb-token");
  });

  it("uses default slack:installation prefix when installationKeyPrefix is omitted", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    await adapter.setInstallation("T_DEFAULT_1", { botToken: "xoxb-token" });

    expect(state.cache.has("slack:installation:T_DEFAULT_1")).toBe(true);
  });
});

// ============================================================================
// handleOAuthCallback Tests
// ============================================================================

describe("handleOAuthCallback", () => {
  const secret = "test-signing-secret";

  function createOAuthAdapter() {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: mockLogger,
    });

    // Mock the oauth.v2.access call on the internal client
    const mockClient = (adapter as unknown as { _client: { oauth: unknown } })
      ._client;
    const mockAccess = vi.fn().mockResolvedValue({
      ok: true,
      access_token: "xoxb-oauth-bot-token",
      bot_user_id: "U_BOT_OAUTH",
      team: { id: "T_OAUTH_1", name: "OAuth Team" },
    });
    (
      mockClient as unknown as {
        oauth: { v2: { access: ReturnType<typeof vi.fn> } };
      }
    ).oauth = {
      v2: {
        access: mockAccess,
      },
    };

    return { adapter, state, mockAccess };
  }

  it("exchanges code for token and saves installation", async () => {
    const { adapter, state, mockAccess } = createOAuthAdapter();
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request(
      "https://example.com/auth/callback/slack?code=oauth-code-123"
    );
    const result = await adapter.handleOAuthCallback(request);

    expect(result.teamId).toBe("T_OAUTH_1");
    expect(result.installation.botToken).toBe("xoxb-oauth-bot-token");
    expect(result.installation.botUserId).toBe("U_BOT_OAUTH");
    expect(result.installation.teamName).toBe("OAuth Team");

    // Verify it was persisted
    const stored = await adapter.getInstallation("T_OAUTH_1");
    expect(stored).not.toBeNull();
    expect(stored?.botToken).toBe("xoxb-oauth-bot-token");
    expect(mockAccess).toHaveBeenCalledWith({
      client_id: "client-id",
      client_secret: "client-secret",
      code: "oauth-code-123",
    });
  });

  it("keys org-wide installs by enterprise ID (team is null)", async () => {
    const { adapter, state, mockAccess } = createOAuthAdapter();
    mockAccess.mockResolvedValue({
      ok: true,
      access_token: "xoxb-org-bot-token",
      bot_user_id: "U_BOT_ORG",
      team: null,
      enterprise: { id: "E_ORG_1", name: "Acme Org" },
      is_enterprise_install: true,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request(
      "https://example.com/auth/callback/slack?code=oauth-code-org"
    );
    const result = await adapter.handleOAuthCallback(request);

    expect(result.teamId).toBe("E_ORG_1");
    expect(result.enterpriseId).toBe("E_ORG_1");
    expect(result.isEnterpriseInstall).toBe(true);
    expect(result.installation.teamName).toBe("Acme Org");

    // Stored under the enterprise ID — the same key org-wide webhooks
    // (is_enterprise_install: true) resolve tokens by
    const stored = await adapter.getInstallation("E_ORG_1");
    expect(stored?.botToken).toBe("xoxb-org-bot-token");
    expect(stored?.enterpriseId).toBe("E_ORG_1");
    expect(stored?.isEnterpriseInstall).toBe(true);
  });

  it("records the enterprise ID on workspace installs within a Grid org", async () => {
    const { adapter, state, mockAccess } = createOAuthAdapter();
    mockAccess.mockResolvedValue({
      ok: true,
      access_token: "xoxb-grid-workspace-token",
      bot_user_id: "U_BOT_GRID",
      team: { id: "T_GRID_1", name: "Grid Workspace" },
      enterprise: { id: "E_ORG_1", name: "Acme Org" },
      is_enterprise_install: false,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request(
      "https://example.com/auth/callback/slack?code=oauth-code-grid"
    );
    const result = await adapter.handleOAuthCallback(request);

    expect(result.teamId).toBe("T_GRID_1");
    expect(result.enterpriseId).toBe("E_ORG_1");
    expect(result.isEnterpriseInstall).toBe(false);

    const stored = await adapter.getInstallation("T_GRID_1");
    expect(stored?.botToken).toBe("xoxb-grid-workspace-token");
    expect(stored?.enterpriseId).toBe("E_ORG_1");
    expect(stored?.isEnterpriseInstall).toBeUndefined();
  });

  it("throws when an org-wide install response is missing enterprise.id", async () => {
    const { adapter, state, mockAccess } = createOAuthAdapter();
    mockAccess.mockResolvedValue({
      ok: true,
      access_token: "xoxb-org-bot-token",
      team: null,
      enterprise: null,
      is_enterprise_install: true,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request(
      "https://example.com/auth/callback/slack?code=oauth-code-org"
    );
    await expect(adapter.handleOAuthCallback(request)).rejects.toThrow(
      "missing access_token or enterprise.id"
    );
  });

  it("org-wide OAuth install round-trips with org-wide event webhooks", async () => {
    const { adapter, state, mockAccess } = createOAuthAdapter();
    mockAccess.mockResolvedValue({
      ok: true,
      access_token: "xoxb-org-bot-token",
      bot_user_id: "U_BOT_ORG",
      team: null,
      enterprise: { id: "E_ORG_1", name: "Acme Org" },
      is_enterprise_install: true,
    });
    const chatInstance = createMockChatInstance({ state });
    await adapter.initialize(chatInstance);

    await adapter.handleOAuthCallback(
      new Request("https://example.com/auth/callback/slack?code=oauth-code")
    );

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T_GRID_1",
      enterprise_id: "E_ORG_1",
      is_enterprise_install: true,
      event: {
        type: "message",
        user: "U123",
        channel: "C456",
        text: "Hello org",
        ts: "1234567890.123456",
      },
    });
    const response = await adapter.handleWebhook(
      createWebhookRequest(body, secret)
    );

    expect(response.status).toBe(200);
    expect(chatInstance).toHaveDispatched("processMessage");
  });

  it("forwards redirect_uri from callback options", async () => {
    const { adapter, state, mockAccess } = createOAuthAdapter();
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request(
      "https://example.com/auth/callback/slack?code=oauth-code-123"
    );
    await adapter.handleOAuthCallback(request, {
      redirectUri: "https://example.com/install/callback",
    });

    expect(mockAccess).toHaveBeenCalledWith({
      client_id: "client-id",
      client_secret: "client-secret",
      code: "oauth-code-123",
      redirect_uri: "https://example.com/install/callback",
    });
  });

  it("prefers callback options redirect_uri over the query param", async () => {
    const { adapter, state, mockAccess } = createOAuthAdapter();
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request(
      "https://example.com/auth/callback/slack?code=oauth-code-123&redirect_uri=https%3A%2F%2Fexample.com%2Fquery-callback"
    );
    await adapter.handleOAuthCallback(request, {
      redirectUri: "https://example.com/explicit-callback",
    });

    expect(mockAccess).toHaveBeenCalledWith({
      client_id: "client-id",
      client_secret: "client-secret",
      code: "oauth-code-123",
      redirect_uri: "https://example.com/explicit-callback",
    });
  });

  it("falls back to redirect_uri from the callback query param", async () => {
    const { adapter, state, mockAccess } = createOAuthAdapter();
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request(
      "https://example.com/auth/callback/slack?code=oauth-code-123&redirect_uri=https%3A%2F%2Fexample.com%2Fquery-callback"
    );
    await adapter.handleOAuthCallback(request);

    expect(mockAccess).toHaveBeenCalledWith({
      client_id: "client-id",
      client_secret: "client-secret",
      code: "oauth-code-123",
      redirect_uri: "https://example.com/query-callback",
    });
  });

  it("throws when the callback code is missing", async () => {
    const { adapter, state } = createOAuthAdapter();
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request("https://example.com/auth/callback/slack");
    await expect(adapter.handleOAuthCallback(request)).rejects.toThrow(
      "Missing 'code' query parameter in OAuth callback request."
    );
  });

  it("throws without clientId and clientSecret", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    const request = new Request(
      "https://example.com/auth/callback/slack?code=test"
    );
    await expect(adapter.handleOAuthCallback(request)).rejects.toThrow(
      "clientId and clientSecret are required"
    );
  });
});

// ============================================================================
// withBotToken Tests
// ============================================================================

describe("withBotToken", () => {
  const secret = "test-signing-secret";

  it("sets token for duration of callback", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));

    let callbackRan = false;
    await adapter.withBotToken("xoxb-context-token", () => {
      callbackRan = true;
    });
    expect(callbackRan).toBe(true);
  });

  it("isolates currentInstallation across concurrent and nested calls", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      botToken: "xoxb-default",
      logger: mockLogger,
    });
    const installations = await Promise.all(
      ["T_A", "T_B"].map((installationId) =>
        adapter.withBotToken(
          `xoxb-${installationId}`,
          async () => {
            await Promise.resolve();
            const inner = adapter.withBotToken(
              "xoxb-unscoped",
              () => adapter.currentInstallation
            );
            expect(inner).toBeUndefined();
            return adapter.currentInstallation;
          },
          { installationId }
        )
      )
    );

    expect(installations).toEqual([
      { installationId: "T_A", botToken: "xoxb-T_A" },
      { installationId: "T_B", botToken: "xoxb-T_B" },
    ]);
    expect(adapter.currentInstallation).toBeUndefined();
  });

  it("reports no currentInstallation when the bound token is empty", () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      botToken: "xoxb-default",
      logger: mockLogger,
    });

    const observed = adapter.withBotToken(
      "",
      () => ({
        installation: adapter.currentInstallation,
        clientToken: adapter.webClient.token,
      }),
      { installationId: "T_A" }
    );

    // API calls fall back to the default token, so there is no installation
    // token to report.
    expect(observed).toEqual({
      installation: undefined,
      clientToken: "xoxb-default",
    });
  });

  it("recognizes the bot's own messages when botUserId is passed", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );
    const event = {
      type: "message",
      user: "U_INSTALL_BOT",
      channel: "C456",
      text: "Posted by the bot",
      ts: "1234567890.123456",
    };

    const withoutBotUserId = adapter.withBotToken("xoxb-token", () => ({
      botUserId: adapter.botUserId,
      isMe: adapter.parseMessage(event).author.isMe,
    }));
    const withBotUserId = adapter.withBotToken(
      "xoxb-token",
      () => ({
        botUserId: adapter.botUserId,
        isMe: adapter.parseMessage(event).author.isMe,
      }),
      { installationId: "T123", botUserId: "U_INSTALL_BOT" }
    );

    expect(withoutBotUserId).toStrictEqual({
      botUserId: undefined,
      isMe: false,
    });
    expect(withBotUserId).toStrictEqual({
      botUserId: "U_INSTALL_BOT",
      isMe: true,
    });
  });

  it("does not inherit botUserId from an outer withBotToken context", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const result = adapter.withBotToken(
      "xoxb-outer",
      () => ({
        outer: adapter.botUserId,
        inner: adapter.withBotToken("xoxb-inner", () => adapter.botUserId, {
          installationId: "T_INNER",
        }),
      }),
      { installationId: "T_OUTER", botUserId: "U_OUTER_BOT" }
    );

    expect(result).toStrictEqual({ outer: "U_OUTER_BOT", inner: undefined });
  });

  it("prefers a botUserId passed to withBotToken over the configured one", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_CONFIG",
    });

    const botUserId = adapter.withBotToken(
      "xoxb-install",
      () => adapter.botUserId,
      {
        botUserId: "U_CTX",
      }
    );

    expect(botUserId).toBe("U_CTX");
  });

  it("recognizes the bot's own messages from fetchMessages in an async callback", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    mockClientMethod(
      adapter,
      "conversations.replies",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [
          {
            type: "message",
            user: "U_INSTALL_BOT",
            bot_id: "B_INSTALL",
            text: "Posted by the bot",
            ts: "1000.000001",
            channel: "C123",
          },
          {
            type: "message",
            user: "U_HUMAN",
            text: "hey <@U_INSTALL_BOT>",
            ts: "1000.000002",
            channel: "C123",
          },
        ],
        has_more: false,
      })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "user" } })
    );
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const result = await adapter.withBotToken(
      "xoxb-install",
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        const { messages } = await adapter.fetchMessages(
          "slack:C123:1000.000000"
        );
        return messages.map((message) => ({
          isMe: message.author.isMe,
          isMention: message.isMention,
        }));
      },
      { installationId: "T123", botUserId: "U_INSTALL_BOT" }
    );

    expect(result).toStrictEqual([
      { isMe: true, isMention: false },
      { isMe: false, isMention: true },
    ]);
  });
});

// ============================================================================
// Direct WebClient access (`adapter.client`) Tests
// ============================================================================

const ASYNC_RESOLVER_ERROR_PATTERN = /async resolver/;

describe("direct WebClient access via adapter.client", () => {
  const secret = "test-signing-secret";

  it("returns a WebClient bound to the static botToken in single-workspace mode", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-static-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    const client = adapter.client;
    expect(client).toBeInstanceOf(WebClient);
    expect(client.token).toBe("xoxb-static-token");
  });

  it("caches the WebClient for repeated access with the same token", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-static-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    expect(adapter.client).toBe(adapter.client);
  });

  it("uses a synchronous botToken resolver", () => {
    const adapter = createSlackAdapter({
      botToken: () => "xoxb-sync-resolved",
      signingSecret: secret,
      logger: mockLogger,
    });

    expect(adapter.client.token).toBe("xoxb-sync-resolved");
  });

  it("returns a WebClient bound to the context token under withBotToken", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });

    let observedToken: string | undefined;
    await adapter.withBotToken("xoxb-context-token", () => {
      observedToken = adapter.client.token;
    });

    expect(observedToken).toBe("xoxb-context-token");
  });

  it("prefers the context token over the default in single-workspace mode", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-default",
      signingSecret: secret,
      logger: mockLogger,
    });

    let observedToken: string | undefined;
    await adapter.withBotToken("xoxb-override", () => {
      observedToken = adapter.client.token;
    });

    expect(observedToken).toBe("xoxb-override");
    // Outside the context, the default is restored
    expect(adapter.client.token).toBe("xoxb-default");
  });

  it("propagates apiUrl from createSlackAdapter to the bound WebClient", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-static-token",
      signingSecret: secret,
      apiUrl: "https://slack-gov.com/api/",
      logger: mockLogger,
    });

    expect(
      (
        adapter.client as unknown as {
          axios: { defaults: { baseURL: string } };
        }
      ).axios.defaults.baseURL
    ).toBe("https://slack-gov.com/api/");
  });

  it("forwards webClientOptions to the internal WebClient", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-static-token",
      signingSecret: secret,
      webClientOptions: { timeout: 15_000 },
      logger: mockLogger,
    });

    expect(
      (
        adapter as unknown as {
          _client: { axios: { defaults: { timeout: number } } };
        }
      )._client.axios.defaults.timeout
    ).toBe(15_000);
  });

  it("forwards webClientOptions to token-bound WebClients", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      webClientOptions: { timeout: 15_000 },
      logger: mockLogger,
    });

    await adapter.withBotToken("xoxb-context-token", () => {
      expect(
        (
          adapter.webClient as unknown as {
            axios: { defaults: { timeout: number } };
          }
        ).axios.defaults.timeout
      ).toBe(15_000);
    });
  });

  it("isolates custom headers between token-bound WebClients", async () => {
    const headers = { "X-Test": "value" };
    const adapter = createSlackAdapter({
      signingSecret: secret,
      webClientOptions: { headers },
      logger: mockLogger,
    });

    const authorizations: Array<string | undefined> = [];
    for (const token of ["xoxb-first", "xoxb-second"]) {
      await adapter.withBotToken(token, () => {
        authorizations.push(
          (
            adapter.webClient as unknown as {
              axios: { defaults: { headers: { Authorization?: string } } };
            }
          ).axios.defaults.headers.Authorization
        );
      });
    }

    expect(authorizations).toEqual(["Bearer xoxb-first", "Bearer xoxb-second"]);
    expect(headers).toEqual({ "X-Test": "value" });
  });

  it("throws when no token is available (multi-workspace, outside context)", () => {
    const adapter = createSlackAdapter({
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      signingSecret: secret,
      logger: mockLogger,
    });

    expect(() => adapter.client).toThrow(AuthenticationError);
  });

  it("throws when botToken is configured as an async resolver", () => {
    const adapter = createSlackAdapter({
      botToken: async () => "xoxb-async",
      signingSecret: secret,
      logger: mockLogger,
    });

    expect(() => adapter.client).toThrow(AuthenticationError);
    expect(() => adapter.client).toThrow(ASYNC_RESOLVER_ERROR_PATTERN);
  });

  it("returns distinct WebClient instances for distinct tokens", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });

    let clientA: WebClient | undefined;
    let clientB: WebClient | undefined;
    await adapter.withBotToken("xoxb-token-A", () => {
      clientA = adapter.client;
    });
    await adapter.withBotToken("xoxb-token-B", () => {
      clientB = adapter.client;
    });

    expect(clientA).toBeInstanceOf(WebClient);
    expect(clientB).toBeInstanceOf(WebClient);
    expect(clientA).not.toBe(clientB);
    expect(clientA?.token).toBe("xoxb-token-A");
    expect(clientB?.token).toBe("xoxb-token-B");
  });

  it("picks up apiUrl from SLACK_API_URL env var", () => {
    const original = process.env.SLACK_API_URL;
    process.env.SLACK_API_URL = "https://slack-gov.com/api/";
    try {
      const adapter = createSlackAdapter({
        botToken: "xoxb-static-token",
        signingSecret: secret,
        logger: mockLogger,
      });

      expect(
        (
          adapter.client as unknown as {
            axios: { defaults: { baseURL: string } };
          }
        ).axios.defaults.baseURL
      ).toBe("https://slack-gov.com/api/");
    } finally {
      if (original === undefined) {
        // biome-ignore lint/performance/noDelete: env var removal requires delete
        delete process.env.SLACK_API_URL;
      } else {
        process.env.SLACK_API_URL = original;
      }
    }
  });
});

// ============================================================================
// `webClient` getter (and backwards-compat `.client` alias) Tests
// ============================================================================

describe("webClient getter", () => {
  const secret = "test-signing-secret";

  it("returns the underlying WebClient bound to the static botToken", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-static-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    const webClient = adapter.webClient;
    expect(webClient).toBeInstanceOf(WebClient);
    expect(webClient.token).toBe("xoxb-static-token");
  });

  it("returns the same instance across calls in single-workspace mode", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-static-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    expect(adapter.webClient).toBe(adapter.webClient);
  });

  it("exposes the same instance via the deprecated `client` alias", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-static-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    expect(adapter.client).toBe(adapter.webClient);
  });

  it("throws on both `webClient` and the `client` alias in multi-workspace mode without context", () => {
    const adapter = createSlackAdapter({
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      signingSecret: secret,
      logger: mockLogger,
    });

    expect(() => adapter.webClient).toThrow(AuthenticationError);
    expect(() => adapter.client).toThrow(AuthenticationError);
  });

  it("uses the request context token under withBotToken via `webClient`", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });

    let observedToken: string | undefined;
    await adapter.withBotToken("xoxb-context-token", () => {
      observedToken = adapter.webClient.token;
    });

    expect(observedToken).toBe("xoxb-context-token");
  });
});

// ============================================================================
// End-to-end token resolution through adapter.client during webhook handling
// ============================================================================

describe("adapter.client end-to-end with multi-workspace webhook", () => {
  const secret = "test-signing-secret";

  it("resolves the installation's bot token in the action handler context", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });

    // Capture the token observed by `event.adapter.client` when an action
    // handler runs inside the request context set up by handleWebhook.
    let observedToken: string | undefined;
    chatInstance.processAction = vi.fn(async (event) => {
      observedToken = (event.adapter as SlackAdapter).client.token;
    });

    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    await adapter.setInstallation("T_E2E_1", {
      botToken: "xoxb-installation-token",
      botUserId: "U_BOT_E2E",
    });

    const payload = JSON.stringify({
      type: "block_actions",
      team: { id: "T_E2E_1" },
      user: { id: "U_USER", username: "u", name: "User" },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C_E2E",
      },
      channel: { id: "C_E2E", name: "general" },
      message: { ts: "1234567890.123456" },
      actions: [{ type: "button", action_id: "noop", value: "v" }],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(chatInstance).toHaveDispatched("processAction");
    expect(observedToken).toBe("xoxb-installation-token");
  });
});

// ============================================================================
// DM Message Handling Tests
// ============================================================================

describe("DM message handling", () => {
  const secret = "test-signing-secret";

  it("top-level DM messages use empty threadTs (matches openDM subscriptions)", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_USER",
        channel: "D_DM_CHAN",
        channel_type: "im",
        text: "hello from DM",
        ts: "1234567890.111111",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance.processMessage).toHaveBeenCalledWith(
      adapter,
      "slack:D_DM_CHAN:",
      expect.any(Function),
      undefined
    );
  });

  it("DM thread replies use parent thread_ts", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_USER",
        channel: "D_DM_CHAN",
        channel_type: "im",
        text: "reply in DM thread",
        ts: "1234567890.222222",
        thread_ts: "1234567890.111111",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance.processMessage).toHaveBeenCalledWith(
      adapter,
      "slack:D_DM_CHAN:1234567890.111111",
      expect.any(Function),
      undefined
    );
  });

  it("DM messages without a bot mention report isMention false", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    // Capture the factory function to invoke it
    chatInstance.processMessage = vi.fn();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user", profile: { display_name: "User" } },
      })
    );

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_USER",
        channel: "D_DM_CHAN",
        channel_type: "im",
        text: "hello from DM",
        ts: "1234567890.333333",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    // Get the factory function passed to processMessage
    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();
    // The adapter inspected the content and found no bot mention, so the flag
    // is a definitive false rather than undetermined.
    expect(message.isMention).toBe(false);
  });

  it("USLACK system notifications in DMs are dispatched with isSystem set", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "conversations.info",
      vi
        .fn()
        .mockResolvedValue({ ok: true, channel: { name: "archived-channel" } })
    );

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "slackbot", profile: { display_name: "Slackbot" } },
      })
    );

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "USLACK",
        channel: "D_DM_CHAN",
        channel_type: "im",
        text: "<@U_USER> archived the channel <#C_CHANNEL>",
        ts: "1234567890.555555",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();
    expect(message.author).toMatchObject({
      userId: "USLACK",
      isBot: false,
      isSystem: true,
      isMe: false,
    });
  });

  it("channel messages without a bot mention report isMention false", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user", profile: { display_name: "User" } },
      })
    );

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_USER",
        channel: "C_CHANNEL",
        text: "hello from channel",
        ts: "1234567890.444444",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();
    expect(message.isMention).toBe(false);
  });
});

// ============================================================================
// Message Subtype Handling Tests
// ============================================================================

describe("message subtype handling", () => {
  const secret = "test-signing-secret";

  it("allows file_share messages through to processMessage", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "file_share",
        user: "U_USER",
        channel: "C_CHAN",
        text: "Check this file",
        ts: "1234567890.111111",
        thread_ts: "1234567890.000000",
        files: [
          {
            id: "F123",
            mimetype: "image/png",
            url_private: "https://files.slack.com/file.png",
            name: "screenshot.png",
            size: 12345,
          },
        ],
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance.processMessage).toHaveBeenCalledWith(
      adapter,
      "slack:C_CHAN:1234567890.000000",
      expect.any(Function),
      undefined
    );
  });

  it("allows thread_broadcast messages through to processMessage", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "thread_broadcast",
        user: "U_USER",
        channel: "C_CHAN",
        text: "Also posted to channel",
        ts: "1234567890.222222",
        thread_ts: "1234567890.000000",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance.processMessage).toHaveBeenCalledWith(
      adapter,
      "slack:C_CHAN:1234567890.000000",
      expect.any(Function),
      undefined
    );
  });

  it.each([
    ["a flat DM", { agentView: false }, "slack:D_DM:"],
    [
      "a threaded agent_view DM",
      { agentView: true, sessionTitle: false },
      "slack:D_DM:1111.0001",
    ],
  ])("routes the message, its edit, and its delete to one thread id in %s", async (_, config, expected) => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
      ...config,
    });
    const chatInstance = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(chatInstance);

    const dm = {
      type: "message",
      user: "U_USER",
      channel: "D_DM",
      channel_type: "im",
      text: "hello",
      ts: "1111.0001",
    };
    const send = async (event: Record<string, unknown>) => {
      const tasks: Promise<unknown>[] = [];
      await adapter.handleWebhook(
        createWebhookRequest(
          JSON.stringify({ type: "event_callback", team_id: "T123", event }),
          secret
        ),
        {
          waitUntil: (p) => {
            tasks.push(p);
          },
        }
      );
      await Promise.all(tasks);
    };

    await send(dm);
    await send({
      type: "message",
      subtype: "message_changed",
      channel: "D_DM",
      channel_type: "im",
      ts: "1111.0002",
      message: { ...dm, text: "edited", edited: { ts: "1111.0002" } },
      previous_message: dm,
    });
    await send({
      type: "message",
      subtype: "message_deleted",
      channel: "D_DM",
      channel_type: "im",
      ts: "1111.0003",
      deleted_ts: "1111.0001",
      previous_message: dm,
    });

    expect(vi.mocked(chatInstance.processMessage).mock.calls[0]?.[1]).toBe(
      expected
    );
    expect(
      vi.mocked(chatInstance.processMessageUpdated).mock.calls[0]?.[0].threadId
    ).toBe(expected);
    expect(
      vi.mocked(chatInstance.processMessageDeleted).mock.calls[0]?.[0].threadId
    ).toBe(expected);
  });

  it("dispatches message_changed subtypes as message updates", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C_CHAN",
        ts: "1234567891.111111",
        message: {
          type: "message",
          user: "U_USER",
          channel: "C_CHAN",
          text: "edited text",
          ts: "1234567890.111111",
          edited: { ts: "1234567891.111111" },
        },
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance).not.toHaveDispatched("processMessage");
    expect(chatInstance.processMessageUpdated).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter,
        message: expect.any(Function),
        threadId: "slack:C_CHAN:1234567890.111111",
      }),
      undefined
    );
  });

  it("forwards the pre-edit message so handlers can diff the change", async () => {
    const chatInstance = createMockChatInstance({ state: createMockState() });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const before = {
      type: "message",
      user: "U_USER",
      username: "user",
      channel: "C_CHAN",
      text: "before",
      ts: "1234567890.111111",
    };
    await adapter.handleWebhook(
      createWebhookRequest(
        JSON.stringify({
          type: "event_callback",
          team_id: "T123",
          event: {
            type: "message",
            subtype: "message_changed",
            channel: "C_CHAN",
            ts: "1234567891.111111",
            message: {
              ...before,
              text: "after",
              edited: { ts: "1234567891.111111" },
            },
            previous_message: before,
          },
        }),
        secret
      )
    );

    const event = vi.mocked(chatInstance.processMessageUpdated).mock
      .calls[0]?.[0];
    expect(event?.previousMessage).toBeDefined();
    // The pre-edit snapshot parses through the same async path as the new
    // message so mention rendering matches on both sides of the diff.
    const previous = await (event?.previousMessage as () => Promise<Message>)();
    expect(previous.text).toBe("before");
  });

  it("ignores a message_changed where nothing actually changed", async () => {
    const chatInstance = createMockChatInstance({ state: createMockState() });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    // Slack's automatic language detection updates locale metadata and
    // dispatches message_changed without the message itself changing.
    const unchanged = {
      type: "message",
      user: "U_USER",
      channel: "C_CHAN",
      text: "same text",
      ts: "1234567890.111111",
    };
    await adapter.handleWebhook(
      createWebhookRequest(
        JSON.stringify({
          type: "event_callback",
          team_id: "T123",
          event: {
            type: "message",
            subtype: "message_changed",
            channel: "C_CHAN",
            ts: "1234567891.111111",
            message: { ...unchanged },
            previous_message: { ...unchanged },
          },
        }),
        secret
      )
    );

    expect(chatInstance.processMessageUpdated).not.toHaveBeenCalled();
    expect(chatInstance.processMessage).not.toHaveBeenCalled();
  });

  it("leaves previousMessage undefined when Slack omits it", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C_CHAN",
        ts: "1234567891.111111",
        message: {
          type: "message",
          user: "U_USER",
          channel: "C_CHAN",
          text: "after",
          ts: "1234567890.111111",
          edited: { ts: "1234567891.111111" },
        },
      },
    });
    const { chat } = await dispatchWebhook(body, secret);

    expect(chat.processMessageUpdated).toHaveBeenCalledOnce();
    const [event] = vi.mocked(chat.processMessageUpdated).mock.calls[0];
    expect(event.threadId).toBe("slack:C_CHAN:1234567890.111111");
    expect(await resolveMessage(event.message)).toMatchObject({
      id: "1234567890.111111",
      text: "after",
    });
    expect(event.previousMessage).toBeUndefined();
  });

  it("dispatches hidden message_changed edits as message updates", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "message_changed",
        hidden: true,
        channel: "D_DM",
        channel_type: "im",
        ts: "1779425554.000100",
        event_ts: "1779425554.000100",
        message: {
          type: "message",
          user: "U_USER",
          text: "What do you see in this attachment? Test",
          ts: "1779271807.493869",
          thread_ts: "1779271794.544339",
          edited: { user: "U_USER", ts: "1779425554.000000" },
        },
        previous_message: {
          type: "message",
          user: "U_USER",
          text: "What do you see in this attachment?",
          ts: "1779271807.493869",
          thread_ts: "1779271794.544339",
        },
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance.processMessage).not.toHaveBeenCalled();
    expect(chatInstance.processMessageUpdated).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter,
        message: expect.any(Function),
        threadId: "slack:D_DM:1779271794.544339",
      }),
      undefined
    );
  });

  it("ignores hidden message_changed thread metadata updates after deletes", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "message_changed",
        hidden: true,
        channel: "D_DM",
        channel_type: "im",
        ts: "1779425682.000300",
        event_ts: "1779425682.000300",
        message: {
          type: "message",
          subtype: "assistant_app_thread",
          user: "U_BOT",
          text: "New Assistant Thread",
          ts: "1778127887.294739",
          thread_ts: "1778127887.294739",
          edited: { user: "U_BOT", ts: "1778128187.000000" },
          reply_count: 41,
          latest_reply: "1779271265.010909",
        },
        previous_message: {
          type: "message",
          subtype: "assistant_app_thread",
          user: "U_BOT",
          text: "New Assistant Thread",
          ts: "1778127887.294739",
          thread_ts: "1778127887.294739",
          edited: { user: "U_BOT", ts: "1778128187.000000" },
          reply_count: 41,
          latest_reply: "1779271265.010909",
        },
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance.processMessage).not.toHaveBeenCalled();
    expect(chatInstance.processMessageUpdated).not.toHaveBeenCalled();
  });

  it("dispatches message_deleted subtypes as message deletes", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "message_deleted",
        channel: "C_CHAN",
        deleted_ts: "1234567890.111111",
        event_ts: "1234567891.111111",
        previous_message: {
          type: "message",
          user: "U_USER",
          channel: "C_CHAN",
          text: "deleted text",
          ts: "1234567890.111111",
        },
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance).not.toHaveDispatched("processMessage");
    expect(chatInstance.processMessageDeleted).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter,
        channelId: "C_CHAN",
        messageId: "1234567890.111111",
        threadId: "slack:C_CHAN:1234567890.111111",
      }),
      undefined
    );
  });

  it("ignores message_changed tombstone subtypes", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C_CHAN",
        channel_type: "channel",
        hidden: true,
        ts: "1779426065.000200",
        event_ts: "1779426065.000200",
        message: {
          type: "message",
          subtype: "tombstone",
          user: "USLACKBOT",
          text: "This message was deleted.",
          hidden: true,
          ts: "1778050260.824689",
          thread_ts: "1778050260.824689",
        },
        previous_message: {
          type: "message",
          user: "U_USER",
          channel: "C_CHAN",
          text: "<@U_BOT> deleted message",
          ts: "1778050260.824689",
          thread_ts: "1778050260.824689",
        },
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    // `tombstone` is undocumented by Slack, so the adapter does not interpret
    // it. It must not surface as an edit either, which is what would happen if
    // it fell through to the hidden-edit check.
    expect(chatInstance.processMessage).not.toHaveBeenCalled();
    expect(chatInstance.processMessageUpdated).not.toHaveBeenCalled();
    expect(chatInstance.processMessageDeleted).not.toHaveBeenCalled();
  });

  it("ignores channel_join subtypes", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        subtype: "channel_join",
        user: "U_USER",
        channel: "C_CHAN",
        ts: "1234567890.111111",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance).not.toHaveDispatched("processMessage");
  });
});

// ============================================================================
// Slash Command Tests
// ============================================================================

describe("handleWebhook - slash commands", () => {
  const secret = "test-signing-secret";
  const adapter = createSlackAdapter({
    botToken: "xoxb-test-token",
    signingSecret: secret,
    logger: mockLogger,
    botUserId: "U_BOT",
  });

  beforeEach(() => {
    // Mock users.info for lookupUser calls in handleSlashCommand
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user", profile: { display_name: "User" } },
      })
    );
  });

  it("detects slash command payload (form-urlencoded with command field)", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    await adapter.initialize(chatInstance);

    const body = new URLSearchParams({
      command: "/help",
      text: "topic search",
      user_id: "U123456",
      channel_id: "C789ABC",
      trigger_id: "trigger-123",
      team_id: "T_TEAM_1",
    }).toString();

    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(chatInstance).toHaveDispatched("processSlashCommand");
  });

  it("passes command, text, user, and triggerId to processSlashCommand", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    await adapter.initialize(chatInstance);

    const body = new URLSearchParams({
      command: "/status",
      text: "verbose",
      user_id: "U_USER_1",
      channel_id: "C_CHANNEL_1",
      trigger_id: "trigger-456",
      team_id: "T_TEAM_1",
    }).toString();

    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    await adapter.handleWebhook(request);

    const call = (chatInstance.processSlashCommand as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    const event = call[0];

    expect(event.command).toBe("/status");
    expect(event.text).toBe("verbose");
    expect(event.user.userId).toBe("U_USER_1");
    expect(event.triggerId).toBe("trigger-456");
    expect(event.adapter).toBe(adapter);
    expect(event.channelId).toBe("slack:C_CHANNEL_1");
  });

  it("does not treat interactive payload as slash command", async () => {
    const payload = JSON.stringify({
      type: "block_actions",
      user: { id: "U123", username: "user" },
      actions: [{ action_id: "test" }],
      container: { message_ts: "123", channel_id: "C456" },
      channel: { id: "C456", name: "general" },
      message: { ts: "123" },
    });
    const body = `payload=${encodeURIComponent(payload)}`;

    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
  });

  it("returns 200 immediately for slash commands", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    await adapter.initialize(chatInstance);

    const body = new URLSearchParams({
      command: "/feedback",
      text: "",
      user_id: "U123",
      channel_id: "C456",
      team_id: "T_TEAM_1",
    }).toString();

    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  it("handles slash command in multi-workspace mode", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const multiAdapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await multiAdapter.initialize(chatInstance);

    mockClientMethod(
      multiAdapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user", profile: { display_name: "User" } },
      })
    );

    await multiAdapter.setInstallation("T_SLASH_TEAM", {
      botToken: "xoxb-slash-token",
      botUserId: "U_SLASH_BOT",
    });

    const body = new URLSearchParams({
      command: "/help",
      text: "",
      user_id: "U123",
      channel_id: "C456",
      team_id: "T_SLASH_TEAM",
    }).toString();

    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    const response = await multiAdapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(chatInstance).toHaveDispatched("processSlashCommand");
  });

  it("includes raw payload in event", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    await adapter.initialize(chatInstance);

    const body = new URLSearchParams({
      command: "/deploy",
      text: "production",
      user_id: "U_DEPLOY",
      user_name: "deployer",
      channel_id: "C_DEPLOY",
      channel_name: "ops",
      team_id: "T_TEAM",
      response_url: "https://hooks.slack.com/commands/xxx",
    }).toString();

    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    await adapter.handleWebhook(request);

    const call = (chatInstance.processSlashCommand as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    const event = call[0];

    expect(event.raw.command).toBe("/deploy");
    expect(event.raw.text).toBe("production");
    expect(event.raw.channel_id).toBe("C_DEPLOY");
    expect(event.raw.response_url).toBe("https://hooks.slack.com/commands/xxx");
  });
});

// ============================================================================
// Helper: access internal WebClient for mocking
// ============================================================================

interface MockableClient {
  apiCall: ReturnType<typeof vi.fn>;
  assistant: {
    threads: {
      setStatus: ReturnType<typeof vi.fn>;
      setSuggestedPrompts: ReturnType<typeof vi.fn>;
      setTitle: ReturnType<typeof vi.fn>;
    };
  };
  auth: {
    test: ReturnType<typeof vi.fn>;
  };
  chat: {
    postMessage: ReturnType<typeof vi.fn>;
    postEphemeral: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  chatStream: ReturnType<typeof vi.fn>;
  conversations: {
    open: ReturnType<typeof vi.fn>;
    replies: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    history: ReturnType<typeof vi.fn>;
  };
  files: {
    uploadV2: ReturnType<typeof vi.fn>;
  };
  reactions: {
    add: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
  };
  users: {
    info: ReturnType<typeof vi.fn>;
  };
  views: {
    open: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    publish: ReturnType<typeof vi.fn>;
  };
}

function getClient(adapter: SlackAdapter): MockableClient {
  return (adapter as unknown as { _client: MockableClient })._client;
}

function mockClientMethod(
  adapter: SlackAdapter,
  path: string,
  mockFn: ReturnType<typeof vi.fn>
): void {
  const parts = path.split(".");
  let obj: Record<string, unknown> = getClient(adapter) as unknown as Record<
    string,
    unknown
  >;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!obj[parts[i]]) {
      obj[parts[i]] = {};
    }
    obj = obj[parts[i]] as Record<string, unknown>;
  }
  obj[parts.at(-1) as string] = mockFn;
}

// ============================================================================
// botToken as function (resolver) Tests
// ============================================================================

describe("botToken as function", () => {
  const secret = "test-signing-secret";

  it("accepts a sync resolver and uses its return value on API calls", async () => {
    const resolver = vi.fn(() => "xoxb-sync-token");
    const adapter = createSlackAdapter({
      botToken: resolver,
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockResolvedValue({ ok: true, ts: "1234567890.999999" })
    );

    await adapter.postMessage("slack:C123:1234567890.000000", "hi");

    const client = getClient(adapter);
    expect(client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ token: "xoxb-sync-token" })
    );
    expect(resolver).toHaveBeenCalled();
  });

  it("accepts an async resolver and awaits the returned promise", async () => {
    const resolver = vi.fn(async () => {
      await Promise.resolve();
      return "xoxb-async-token";
    });
    const adapter = createSlackAdapter({
      botToken: resolver,
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockResolvedValue({ ok: true, ts: "1234567890.999999" })
    );

    await adapter.postMessage("slack:C123:1234567890.000000", "hi");

    const client = getClient(adapter);
    expect(client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ token: "xoxb-async-token" })
    );
    expect(resolver).toHaveBeenCalled();
  });

  it("invokes the resolver per API call (supports rotation)", async () => {
    const tokens = ["xoxb-token-1", "xoxb-token-2", "xoxb-token-3"];
    let i = 0;
    const resolver = vi.fn(() => tokens[i++]);
    const adapter = createSlackAdapter({
      botToken: resolver,
      signingSecret: secret,
      logger: mockLogger,
    });

    const postMessage = vi
      .fn()
      .mockResolvedValue({ ok: true, ts: "1234567890.999999" });
    mockClientMethod(adapter, "chat.postMessage", postMessage);

    await adapter.postMessage("slack:C123:1234567890.000000", "first");
    await adapter.postMessage("slack:C123:1234567890.000000", "second");
    await adapter.postMessage("slack:C123:1234567890.000000", "third");

    expect(resolver).toHaveBeenCalledTimes(3);
    expect(postMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ token: "xoxb-token-1" })
    );
    expect(postMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ token: "xoxb-token-2" })
    );
    expect(postMessage).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ token: "xoxb-token-3" })
    );
  });

  it("treats a function botToken as single-workspace mode", async () => {
    const adapter = createSlackAdapter({
      botToken: () => "xoxb-fn-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockResolvedValue({
        ok: true,
        user_id: "U_BOT",
        bot_id: "B_BOT",
        user: "fnbot",
      })
    );

    // initialize() in single-workspace mode calls auth.test with the resolved token
    await adapter.initialize({
      getState: () => ({}) as unknown as StateAdapter,
    } as unknown as ChatInstance);

    const client = getClient(adapter);
    expect(client.auth.test).toHaveBeenCalledWith(
      expect.objectContaining({ token: "xoxb-fn-token" })
    );
    expect(adapter.botUserId).toBe("U_BOT");
  });

  it("propagates errors thrown by the resolver", async () => {
    const adapter = createSlackAdapter({
      botToken: () => {
        throw new Error("token fetch failed");
      },
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(adapter, "chat.postMessage", vi.fn());

    await expect(
      adapter.postMessage("slack:C123:1234567890.000000", "hi")
    ).rejects.toThrow("token fetch failed");
  });
});

// ============================================================================
// Attachment fetchData token snapshot Tests
// ============================================================================

describe("Attachment.fetchData token resolution", () => {
  const fileEvent = {
    type: "message",
    user: "U123",
    channel: "C456",
    text: "with file",
    ts: "1234567890.123456",
    files: [
      {
        id: "F123",
        mimetype: "application/pdf",
        mode: "hosted",
        url_private: "https://files.slack.com/file.pdf",
        name: "doc.pdf",
        size: 100,
      },
    ],
  };

  it("snapshots ctx token at attachment creation in multi-workspace mode", async () => {
    const adapter = new TransportSlackAdapter({
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    interface AdapterInternals {
      requestContext: {
        run: <T>(ctx: { token: string }, fn: () => T) => T;
      };
    }
    const internals = adapter as unknown as AdapterInternals;

    const attachment = internals.requestContext.run(
      { token: "xoxb-team-snapshot" },
      () => adapter.parseMessage(fileEvent).attachments?.[0]
    );
    expect(attachment).toBeDefined();

    // Call fetchData OUTSIDE the requestContext frame to confirm the
    // captured ctxToken is used (we are no longer inside AsyncLocalStorage).
    await attachment?.fetchData?.();

    expect(adapter.fileTransport).toHaveBeenCalledWith(
      new URL("https://files.slack.com/file.pdf"),
      expect.any(AbortSignal),
      expect.objectContaining({
        authorization: "Bearer xoxb-team-snapshot",
      })
    );
  });

  it("re-resolves the default provider at fetch time in single-workspace mode", async () => {
    const tokens = ["xoxb-stale", "xoxb-fresh"];
    let i = 0;
    const resolver = vi.fn(() => tokens[i++]);
    const adapter = new TransportSlackAdapter({
      botToken: resolver,
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });

    // Attachment created outside any requestContext frame; resolver is NOT
    // invoked at creation time because resolution is deferred to fetch.
    const attachment = adapter.parseMessage(fileEvent).attachments?.[0];
    expect(attachment).toBeDefined();
    expect(resolver).not.toHaveBeenCalled();

    // First fetch picks up the first resolver value.
    await attachment?.fetchData?.();
    expect(adapter.fileTransport).toHaveBeenLastCalledWith(
      new URL("https://files.slack.com/file.pdf"),
      expect.any(AbortSignal),
      expect.objectContaining({
        authorization: "Bearer xoxb-stale",
      })
    );
    // A subsequent fetchData() re-invokes the resolver and picks up rotation.
    await attachment?.fetchData?.();
    expect(adapter.fileTransport).toHaveBeenLastCalledWith(
      new URL("https://files.slack.com/file.pdf"),
      expect.any(AbortSignal),
      expect.objectContaining({
        authorization: "Bearer xoxb-fresh",
      })
    );

    expect(resolver).toHaveBeenCalledTimes(2);
  });
});

// ============================================================================
// postMessage Tests
// ============================================================================

describe("card fallback text", () => {
  const card = Card({ title: "Deployment" });
  const threadId = "slack:C123:1.1";
  const blocks = [
    {
      type: "header",
      text: { type: "plain_text", text: "Deployment", emoji: true },
    },
  ];

  it.each([
    ["custom", { card, fallbackText: "Preview ready" }, "Preview ready"],
    ["empty", { card, fallbackText: "" }, "*Deployment*"],
    ["omitted", { card }, "*Deployment*"],
    ["direct card", card, "*Deployment*"],
  ] as const)("sends the correct text alongside blocks (%s)", async (_, message, text) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response("ok"));
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      fetch,
      logger: mockLogger,
    });
    const post = vi.fn().mockResolvedValue({ ts: "1.2" });
    const edit = vi.fn().mockResolvedValue({ ts: "1.2" });
    const ephemeral = vi.fn().mockResolvedValue({ message_ts: "1.3" });
    const schedule = vi.fn().mockResolvedValue({ scheduled_message_id: "Q1" });
    mockClientMethod(adapter, "chat.postMessage", post);
    mockClientMethod(adapter, "chat.update", edit);
    mockClientMethod(adapter, "chat.postEphemeral", ephemeral);
    mockClientMethod(adapter, "chat.scheduleMessage", schedule);

    await adapter.postMessage(threadId, message);
    await adapter.editMessage(threadId, "1.2", message);
    await adapter.postEphemeral(threadId, "U123", message);
    await adapter.scheduleMessage(threadId, message, {
      postAt: new Date(Date.now() + 60_000),
    });
    for (const send of [post, edit, ephemeral, schedule]) {
      expect
        .soft(send)
        .toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text, blocks })
        );
    }

    const data = JSON.stringify({
      responseUrl: "https://hooks.slack.com/respond",
      userId: "U123",
    });
    await adapter.editMessage(threadId, `ephemeral:1.3:${btoa(data)}`, message);
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toMatchObject({
      replace_original: true,
      text,
      blocks,
    });
  });
});

describe("postMessage", () => {
  const secret = "test-signing-secret";

  it("rejects oversized card selects before posting the message", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: secret,
      logger: mockLogger,
    });
    const post = vi.fn().mockResolvedValue({ ts: "1.2" });
    mockClientMethod(adapter, "chat.postMessage", post);
    const send = (length: number) => {
      const select = Select({
        id: "category",
        label: "Category",
        initialOption: "v100",
        options: Array.from({ length }, (_, i) =>
          SelectOption({ label: `Item ${i + 1}`, value: `v${i + 1}` })
        ),
      });
      return adapter.postMessage(
        "slack:C123:",
        Card({ children: [Actions([select])] })
      );
    };

    await expect(send(101)).rejects.toThrow(ValidationError);
    expect(post).not.toHaveBeenCalled();
    await send(100);
    expect(post).toHaveBeenCalledOnce();
  });

  it("posts a text message to a thread", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockResolvedValue({ ok: true, ts: "1234567890.999999" })
    );

    const result = await adapter.postMessage(
      "slack:C123:1234567890.000000",
      "Hello from test"
    );

    expect(result.id).toBe("1234567890.999999");
    expect(result.threadId).toBe("slack:C123:1234567890.000000");
    expect(result.raw).toBeDefined();

    const client = getClient(adapter);
    expect(client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        thread_ts: "1234567890.000000",
        token: "xoxb-test-token",
      })
    );
  });

  it("posts to a channel with empty threadTs", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockResolvedValue({ ok: true, ts: "1111111111.000000" })
    );

    const result = await adapter.postMessage("slack:C123:", "Channel message");

    expect(result.id).toBe("1111111111.000000");
    const client = getClient(adapter);
    expect(client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        thread_ts: undefined,
      })
    );
  });

  it("sets unfurl_links and unfurl_media to false", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockResolvedValue({ ok: true, ts: "1234567890.999999" })
    );

    await adapter.postMessage("slack:C123:1234567890.000000", "test");

    const client = getClient(adapter);
    expect(client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        unfurl_links: false,
        unfurl_media: false,
      })
    );
  });

  it("returns early for file-only post with empty markdown", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "files.uploadV2",
      vi.fn().mockResolvedValue({
        files: [{ files: [{ id: "F123" }] }],
        ok: true,
      })
    );

    const chatPostMessage = vi.fn();
    mockClientMethod(adapter, "chat.postMessage", chatPostMessage);

    const result = await adapter.postMessage("slack:C123:1234567890.000000", {
      markdown: "",
      files: [{ data: Buffer.from("hello"), filename: "test.txt" }],
    } as AdapterPostableMessage);

    expect(result.id).toMatch(FILE_ID_PATTERN);
    expect(result.raw).toEqual({
      files: [{ data: Buffer.from("hello"), filename: "test.txt" }],
      uploadedFileIds: ["F123"],
    });
    expect(chatPostMessage).not.toHaveBeenCalled();
  });

  it("adds uploaded file ids to text posts with files", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "files.uploadV2",
      vi.fn().mockResolvedValue({
        files: [{ files: [{ id: "F123" }, { id: "F456" }] }],
        ok: true,
      })
    );
    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockResolvedValue({ ok: true, ts: "1234567890.999999" })
    );

    const result = await adapter.postMessage("slack:C123:1234567890.000000", {
      markdown: "uploaded files",
      files: [
        { data: Buffer.from("one"), filename: "one.txt" },
        { data: Buffer.from("two"), filename: "two.txt" },
      ],
    } as AdapterPostableMessage);

    expect(result.id).toBe("1234567890.999999");
    expect(result.raw).toEqual({
      ok: true,
      ts: "1234567890.999999",
      uploadedFileIds: ["F123", "F456"],
    });
  });
});

// ============================================================================
// postEphemeral Tests
// ============================================================================

describe("postEphemeral", () => {
  const secret = "test-signing-secret";

  it("posts an ephemeral message to a user", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.postEphemeral",
      vi.fn().mockResolvedValue({ ok: true, message_ts: "1234567890.888888" })
    );

    const result = await adapter.postEphemeral(
      "slack:C123:1234567890.000000",
      "U_USER_1",
      "Ephemeral text"
    );

    expect(result.id).toBe("1234567890.888888");
    expect(result.threadId).toBe("slack:C123:1234567890.000000");
    expect(result.usedFallback).toBe(false);

    const client = getClient(adapter);
    expect(client.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        thread_ts: "1234567890.000000",
        user: "U_USER_1",
        token: "xoxb-test-token",
      })
    );
  });

  it("normalizes empty threadTs to undefined", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.postEphemeral",
      vi.fn().mockResolvedValue({ ok: true, message_ts: "1234567890.888888" })
    );

    await adapter.postEphemeral("slack:C123:", "U_USER_1", "Ephemeral text");

    const client = getClient(adapter);
    expect(client.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        thread_ts: undefined,
        user: "U_USER_1",
      })
    );
  });

  it("handles empty message_ts in response", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.postEphemeral",
      vi.fn().mockResolvedValue({ ok: true })
    );

    const result = await adapter.postEphemeral(
      "slack:C123:1234567890.000000",
      "U_USER_1",
      "test"
    );

    expect(result.id).toBe("");
  });
});

// ============================================================================
// editMessage Tests
// ============================================================================

describe("editMessage", () => {
  const secret = "test-signing-secret";

  it("edits a regular text message", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.update",
      vi.fn().mockResolvedValue({ ok: true, ts: "1234567890.123456" })
    );

    const result = await adapter.editMessage(
      "slack:C123:1234567890.000000",
      "1234567890.123456",
      "Updated message"
    );

    expect(result.id).toBe("1234567890.123456");
    expect(result.threadId).toBe("slack:C123:1234567890.000000");

    const client = getClient(adapter);
    expect(client.chat.update).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        ts: "1234567890.123456",
        token: "xoxb-test-token",
      })
    );
  });
});

// ============================================================================
// deleteMessage Tests
// ============================================================================

describe("deleteMessage", () => {
  const secret = "test-signing-secret";

  it("deletes a message by ID", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.delete",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.deleteMessage(
      "slack:C123:1234567890.000000",
      "1234567890.123456"
    );

    const client = getClient(adapter);
    expect(client.chat.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        ts: "1234567890.123456",
        token: "xoxb-test-token",
      })
    );
  });
});

// ============================================================================
// Reaction Tests
// ============================================================================

describe("reaction failures", () => {
  it.each([
    ["addReaction", "reactions.add", "no_reaction"],
    ["removeReaction", "reactions.remove", "already_reacted"],
    ["addReaction", "reactions.add", "missing_scope"],
    ["removeReaction", "reactions.remove", "message_not_found"],
  ] as const)("%s propagates %s error %s", async (operation, method, error) => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    const failure = { code: "slack_webapi_platform_error", data: { error } };
    mockClientMethod(adapter, method, vi.fn().mockRejectedValue(failure));
    await expect(
      adapter[operation]("slack:C123:1234.000", "1234.000", "eyes")
    ).rejects.toBe(failure);
  });
});

describe("addReaction", () => {
  const secret = "test-signing-secret";

  it("adds a reaction to a message", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "reactions.add",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.addReaction(
      "slack:C123:1234567890.000000",
      "1234567890.123456",
      "thumbsup"
    );

    const client = getClient(adapter);
    expect(client.reactions.add).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        timestamp: "1234567890.123456",
        name: expect.any(String),
        token: "xoxb-test-token",
      })
    );
  });

  it("strips colons from emoji names", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "reactions.add",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.addReaction(
      "slack:C123:1234567890.000000",
      "1234567890.123456",
      ":thumbsup:"
    );

    const client = getClient(adapter);
    const callArgs = client.reactions.add.mock.calls[0][0];
    expect(callArgs.name).not.toContain(":");
  });
});

describe("removeReaction", () => {
  const secret = "test-signing-secret";

  it("removes a reaction from a message", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "reactions.remove",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.removeReaction(
      "slack:C123:1234567890.000000",
      "1234567890.123456",
      "thumbsup"
    );

    const client = getClient(adapter);
    expect(client.reactions.remove).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        timestamp: "1234567890.123456",
        name: expect.any(String),
        token: "xoxb-test-token",
      })
    );
  });
});

// ============================================================================
// Modal Operation Tests
// ============================================================================

describe("openModal", () => {
  const secret = "test-signing-secret";

  it("opens a modal with trigger ID", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "views.open",
      vi.fn().mockResolvedValue({ ok: true, view: { id: "V_MODAL_1" } })
    );

    const modal = {
      callbackId: "test_modal",
      title: "Test Modal",
      children: [],
    };

    const result = await adapter.openModal("trigger-123", modal);

    expect(result.viewId).toBe("V_MODAL_1");

    const client = getClient(adapter);
    expect(client.views.open).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger_id: "trigger-123",
        token: "xoxb-test-token",
        view: expect.objectContaining({
          type: "modal",
          callback_id: "test_modal",
        }),
      })
    );
  });

  it("passes contextId as encoded private_metadata", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "views.open",
      vi.fn().mockResolvedValue({ ok: true, view: { id: "V_CTX_1" } })
    );

    const modal = {
      callbackId: "modal_with_ctx",
      title: "Context Modal",
      children: [],
    };

    await adapter.openModal("trigger-ctx", modal, "context-id-42");

    const client = getClient(adapter);
    const callArgs = client.views.open.mock.calls[0][0];
    const metadata = callArgs.view.private_metadata;
    expect(metadata).toBeDefined();
    const parsed = JSON.parse(metadata);
    expect(parsed.c).toBe("context-id-42");
  });

  it("encodes modal privateMetadata with contextId", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "views.open",
      vi.fn().mockResolvedValue({ ok: true, view: { id: "V_PM_1" } })
    );

    const modal = {
      callbackId: "pm_modal",
      title: "PM Modal",
      children: [],
      privateMetadata: "user-data-xyz",
    };

    await adapter.openModal("trigger-pm", modal, "ctx-99");

    const client = getClient(adapter);
    const callArgs = client.views.open.mock.calls[0][0];
    const parsed = JSON.parse(callArgs.view.private_metadata);
    expect(parsed.c).toBe("ctx-99");
    expect(parsed.m).toBe("user-data-xyz");
  });
});

describe("updateModal", () => {
  const secret = "test-signing-secret";

  it("updates an existing modal view", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "views.update",
      vi.fn().mockResolvedValue({ ok: true, view: { id: "V_UPDATED_1" } })
    );

    const modal = {
      callbackId: "updated_modal",
      title: "Updated",
      children: [],
    };

    const result = await adapter.updateModal("V_ORIGINAL_1", modal);

    expect(result.viewId).toBe("V_UPDATED_1");

    const client = getClient(adapter);
    expect(client.views.update).toHaveBeenCalledWith(
      expect.objectContaining({
        view_id: "V_ORIGINAL_1",
        token: "xoxb-test-token",
        view: expect.objectContaining({
          type: "modal",
          callback_id: "updated_modal",
        }),
      })
    );
  });
});

// ============================================================================
// Agent view: app_home_opened + app_context_changed Tests
// ============================================================================

describe("agent_view app_home_opened", () => {
  const secret = "test-secret";

  it("dispatches app_home_opened for a non-home tab when agentView is enabled", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "app_home_opened",
        user: "U1",
        channel: "D1",
        tab: "messages",
        event_ts: "1.2",
      },
    });

    const response = await adapter.handleWebhook(
      createWebhookRequest(body, secret)
    );

    expect(response.status).toBe(200);
    expect(mockChat.processAppHomeOpened).toHaveBeenCalledTimes(1);
    const [event] = vi.mocked(mockChat.processAppHomeOpened).mock.calls[0];
    expect(event).toMatchObject({
      channelId: "D1",
      userId: "U1",
      tab: "messages",
    });
  });

  it("ignores app_home_opened for a non-home tab by default (assistant_view)", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "app_home_opened",
        user: "U1",
        channel: "D1",
        tab: "messages",
        event_ts: "1.2",
      },
    });

    await adapter.handleWebhook(createWebhookRequest(body, secret));

    expect(mockChat.processAppHomeOpened).not.toHaveBeenCalled();
  });

  it("normalizes folded app_home_opened context into entities", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "app_home_opened",
        user: "U1",
        channel: "D1",
        tab: "home",
        event_ts: "1.2",
        context: {
          entities: [{ type: "slack#/types/channel_id", value: "C9" }],
        },
      },
    });

    await adapter.handleWebhook(createWebhookRequest(body, secret));

    const [event] = vi.mocked(mockChat.processAppHomeOpened).mock.calls[0];
    expect(event).toMatchObject({
      channelId: "D1",
      userId: "U1",
      entities: [{ kind: "channel", channelId: "C9" }],
    });
  });
});

describe("app_context_changed", () => {
  const secret = "test-secret";

  it("routes app_context_changed with normalized entities", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "app_context_changed",
        channel: "D1",
        user: "U1",
        context: {
          entities: [{ type: "slack#/types/channel_id", value: "C9" }],
        },
        event_ts: "1.2",
      },
    });

    const response = await adapter.handleWebhook(
      createWebhookRequest(body, secret)
    );

    expect(response.status).toBe(200);
    expect(mockChat.processAppContextChanged).toHaveBeenCalledTimes(1);
    const [event] = vi.mocked(mockChat.processAppContextChanged).mock.calls[0];
    expect(event).toMatchObject({
      channelId: "D1",
      userId: "U1",
      entities: [{ kind: "channel", channelId: "C9" }],
    });
  });

  it("passes empty entities for an empty context object", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "app_context_changed",
        channel: "D1",
        user: "U1",
        context: {},
        event_ts: "1.2",
      },
    });

    await adapter.handleWebhook(createWebhookRequest(body, secret));

    const [event] = vi.mocked(mockChat.processAppContextChanged).mock.calls[0];
    expect(event).toMatchObject({ entities: [] });
  });

  it("returns 200 with empty entities when the payload has no context field", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "app_context_changed",
        channel: "D1",
        user: "U1",
        event_ts: "1.2",
      },
    });

    const response = await adapter.handleWebhook(
      createWebhookRequest(body, secret)
    );

    expect(response.status).toBe(200);
    const [event] = vi.mocked(mockChat.processAppContextChanged).mock.calls[0];
    expect(event).toMatchObject({ entities: [] });
  });
});

describe("setSuggestedPrompts thread_ts optional", () => {
  it("sends at most four prompts", async () => {
    const logger = createMockLogger();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger,
    });
    const setPrompts = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(
      adapter,
      "assistant.threads.setSuggestedPrompts",
      setPrompts
    );
    const prompts = Array.from({ length: 5 }, (_, i) => ({
      title: `Prompt ${i}`,
      message: `Message ${i}`,
    }));

    await adapter.setSuggestedPrompts("C1", "111.222", prompts);

    expect(setPrompts).toHaveBeenCalledWith(
      expect.objectContaining({ prompts: prompts.slice(0, 4) })
    );
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  const secret = "test-signing-secret";

  it("omits thread_ts when not provided", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    mockClientMethod(
      adapter,
      "assistant.threads.setSuggestedPrompts",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setSuggestedPrompts("C1", undefined, [
      { title: "t", message: "m" },
    ]);

    const client = getClient(adapter);
    const [arg] = client.assistant.threads.setSuggestedPrompts.mock.calls[0];
    expect(arg.channel_id).toBe("C1");
    expect(arg).not.toHaveProperty("thread_ts");
  });

  it("includes thread_ts when provided", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    mockClientMethod(
      adapter,
      "assistant.threads.setSuggestedPrompts",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setSuggestedPrompts("C1", "111.222", [
      { title: "t", message: "m" },
    ]);

    const client = getClient(adapter);
    expect(client.assistant.threads.setSuggestedPrompts).toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: "111.222" })
    );
  });
});

// ============================================================================
// Agent view: DM message threading (B) Tests
// ============================================================================

describe("agent_view DM threading", () => {
  const secret = "test-secret";

  function dmMessageBody() {
    return JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        channel: "D1",
        channel_type: "im",
        user: "U1",
        text: "hi",
        ts: "1771.99",
        event_ts: "1771.99",
      },
    });
  }

  it("threads a top-level agent_view DM message under its own ts", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);

    const tasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(createWebhookRequest(dmMessageBody(), secret), {
      waitUntil: (p) => {
        tasks.push(p);
      },
    });
    await Promise.all(tasks);

    const [, threadId] = vi.mocked(mockChat.processMessage).mock.calls[0];
    expect(threadId).toBe("slack:D1:1771.99");
  });

  it("automatically titles a top-level agent_view DM session", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", apiCall);
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );
    const tasks: Promise<unknown>[] = [];

    await adapter.handleWebhook(createWebhookRequest(dmMessageBody(), secret), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    expect(apiCall).toHaveBeenCalledWith(
      "agents.sessions.rename",
      expect.objectContaining({
        channel_id: "D1",
        thread_ts: "1771.99",
        title: "hi",
      })
    );
  });

  it("skips automatic titles when sessionTitle is disabled", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      sessionTitle: false,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", apiCall);
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );
    const tasks: Promise<unknown>[] = [];

    await adapter.handleWebhook(createWebhookRequest(dmMessageBody(), secret), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    expect(apiCall).not.toHaveBeenCalledWith(
      "agents.sessions.rename",
      expect.anything()
    );
  });

  it("does not retitle an agent_view DM follow-up", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", apiCall);
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );
    const body = JSON.parse(dmMessageBody());
    body.event.thread_ts = "1771.00";

    await adapter.handleWebhook(
      createWebhookRequest(JSON.stringify(body), secret)
    );

    expect(apiCall).not.toHaveBeenCalledWith(
      "agents.sessions.rename",
      expect.anything()
    );
  });

  it("routes a top-level agent_view DM message to the conversation-scoped thread when it is subscribed (openDM flow)", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const state = createMockState();
    await state.subscribe("slack:D1:");
    const mockChat = createMockChatInstance({ state });
    await adapter.initialize(mockChat);

    const tasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(createWebhookRequest(dmMessageBody(), secret), {
      waitUntil: (p) => {
        tasks.push(p);
      },
    });
    await Promise.all(tasks);

    const [, threadId] = vi.mocked(mockChat.processMessage).mock.calls[0];
    expect(threadId).toBe("slack:D1:");
  });

  it("keeps DM top-level messages conversation-scoped without agentView", async () => {
    const adapter = createSlackAdapter({
      signingSecret: secret,
      botUserId: "U_BOT",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);

    await adapter.handleWebhook(createWebhookRequest(dmMessageBody(), secret));

    const [, threadId] = vi.mocked(mockChat.processMessage).mock.calls[0];
    expect(threadId).toBe("slack:D1:");
  });

  it("routes custom labels and clearing separately on an agent_view DM thread", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", apiCall);
    mockClientMethod(
      adapter,
      "assistant.threads.setStatus",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.startTyping("slack:D1:1771.99", "Thinking...", {
      initiatorUserId: "U1",
    });
    await adapter.startTyping("slack:D1:1771.99", "", {
      initiatorUserId: "U1",
    });
    await adapter.startTyping("slack:D1:1771.99", "Reading xyz.md", {
      initiatorUserId: "U1",
    });

    const client = getClient(adapter);
    // Custom statuses are surfaced through the legacy Assistants API, whose
    // compatibility bridge renders the text in the agent-session loading UX.
    expect(client.assistant.threads.setStatus).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        channel_id: "D1",
        thread_ts: "1771.99",
        status: "Thinking...",
        loading_messages: ["Thinking..."],
      })
    );
    // An explicit empty status ends typing via the Agent Sessions lifecycle.
    expect(client.apiCall).toHaveBeenNthCalledWith(
      1,
      "agents.sessions.setStatus",
      expect.objectContaining({
        channel_id: "D1",
        initiator_user_id: "U1",
        thread_ts: "1771.99",
        status: "active",
      })
    );
    expect(client.assistant.threads.setStatus).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        channel_id: "D1",
        thread_ts: "1771.99",
        status: "Reading xyz.md",
        loading_messages: ["Reading xyz.md"],
      })
    );
  });
});

// ============================================================================
// Typing Indicator Tests
// ============================================================================

describe("startTyping", () => {
  const secret = "test-signing-secret";

  it.each([
    { status: undefined, expected: "processing" },
    { status: "", expected: "active" },
  ])("uses native $expected without custom text in agent view", async ({
    status,
    expected,
  }) => {
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      loadingMessages: ["Configured..."],
    });
    const sessions = vi.fn().mockResolvedValue({ ok: true });
    const legacy = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", sessions);
    mockClientMethod(adapter, "assistant.threads.setStatus", legacy);

    await adapter.startTyping("slack:D123:1.2", status, {
      initiatorUserId: "U123",
    });

    expect(sessions).toHaveBeenCalledExactlyOnceWith(
      "agents.sessions.setStatus",
      {
        channel_id: "D123",
        thread_ts: "1.2",
        status: expected,
        initiator_user_id: "U123",
        token: "xoxb-test-token",
      }
    );
    expect(legacy).not.toHaveBeenCalled();
  });

  it("does not fall back to a legacy label when native status fails", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    const failure = new Error("API error");
    const legacy = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", vi.fn().mockRejectedValue(failure));
    mockClientMethod(adapter, "assistant.threads.setStatus", legacy);

    await expect(
      adapter.startTyping("slack:D123:1.2")
    ).resolves.toBeUndefined();

    expect(legacy).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Slack API: agents.sessions.setStatus failed",
      expect.objectContaining({ error: failure })
    );
  });

  it("calls assistant.threads.setStatus with default status", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setStatus",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.startTyping("slack:C123:1234567890.000000");

    const client = getClient(adapter);
    expect(client.assistant.threads.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        channel_id: "C123",
        thread_ts: "1234567890.000000",
        status: "Typing...",
        loading_messages: ["Typing..."],
        token: "xoxb-test-token",
      })
    );
  });

  it("uses custom status when provided", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setStatus",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.startTyping(
      "slack:C123:1234567890.000000",
      "Searching documents..."
    );

    const client = getClient(adapter);
    expect(client.assistant.threads.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "Searching documents...",
        loading_messages: ["Searching documents..."],
      })
    );
  });

  it("skips when no threadTs present", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setStatus",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.startTyping("slack:C123:");

    const client = getClient(adapter);
    expect(client.assistant.threads.setStatus).not.toHaveBeenCalled();
  });

  it("does not throw on API error (logs warning instead)", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setStatus",
      vi.fn().mockRejectedValue(new Error("API error"))
    );

    // Should not throw
    await adapter.startTyping("slack:C123:1234567890.000000");
  });
});

// ============================================================================
// openDM Tests
// ============================================================================

describe("openDM", () => {
  const secret = "test-signing-secret";

  it("opens a DM conversation and returns thread ID", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "conversations.open",
      vi.fn().mockResolvedValue({
        ok: true,
        channel: { id: "D_DM_CHANNEL" },
      })
    );

    const threadId = await adapter.openDM("U_TARGET_USER");

    expect(threadId).toBe("slack:D_DM_CHANNEL:");

    const client = getClient(adapter);
    expect(client.conversations.open).toHaveBeenCalledWith(
      expect.objectContaining({
        users: "U_TARGET_USER",
        token: "xoxb-test-token",
      })
    );
  });

  it("throws when no channel returned", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "conversations.open",
      vi.fn().mockResolvedValue({ ok: true, channel: {} })
    );

    await expect(adapter.openDM("U_BAD_USER")).rejects.toThrow(
      "Failed to open DM"
    );
  });
});

// ============================================================================
// fetchMessages Tests
// ============================================================================

describe("fetchMessages", () => {
  const secret = "test-signing-secret";

  it.each([
    { count: 425, pageSize: 200 },
    { count: 1205, pageSize: 200 },
    { count: 425, pageSize: 15 },
  ])("fetches the newest replies in a $count-message thread with $pageSize-message API pages", async ({
    count,
    pageSize,
  }) => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    const history = Array.from({ length: count }, (_, index) => ({
      type: "message",
      user: "U1",
      text: `message ${index}`,
      ts: `${1000 + index}.000000`,
      channel: "C123",
    }));
    // Slack replies are oldest-first, including when `latest` is supplied.
    const mockReplies = vi.fn(
      async (options: { latest?: string; cursor?: string; limit: number }) => {
        const eligible = history.filter(
          (message) => !options.latest || message.ts < options.latest
        );
        const offset = Number(options.cursor ?? 0);
        const end = offset + Math.min(options.limit, pageSize);
        return {
          ok: true,
          messages: eligible.slice(offset, end),
          has_more: end < eligible.length,
          response_metadata: {
            next_cursor: end < eligible.length ? String(end) : "",
          },
        };
      }
    );
    mockClientMethod(adapter, "conversations.replies", mockReplies);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "user1" } })
    );
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const newest = await adapter.fetchMessages("slack:C123:1000.000000", {
      limit: 50,
    });
    expect(newest.messages.map((message) => message.id)).toEqual(
      history.slice(-50).map((message) => message.ts)
    );
    expect(newest.nextCursor).toBe(history[count - 50].ts);
    expect(mockReplies).toHaveBeenCalledTimes(Math.ceil(count / pageSize));
    expect(mockReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        cursor: String(pageSize),
        latest: undefined,
        limit: 1000,
      })
    );

    mockReplies.mockClear();
    const older = await adapter.fetchMessages("slack:C123:1000.000000", {
      limit: 50,
      cursor: newest.nextCursor,
    });
    expect(older.messages.map((message) => message.id)).toEqual(
      history.slice(-100, -50).map((message) => message.ts)
    );
    expect(older.nextCursor).toBe(history[count - 100].ts);
    expect(mockReplies).toHaveBeenCalledTimes(
      Math.ceil((count - 50) / pageSize)
    );

    const oldest = await adapter.fetchMessages("slack:C123:1000.000000", {
      limit: 50,
      cursor: history[25].ts,
    });
    expect(oldest.messages.map((message) => message.id)).toEqual(
      history.slice(0, 25).map((message) => message.ts)
    );
    expect(oldest.nextCursor).toBeUndefined();
  });

  it.each([
    3, 5,
  ])("keeps repeated thread parents unique and ordered with limit %i", async (limit) => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    const history = Array.from({ length: 4 }, (_, index) => ({
      type: "message",
      user: "U1",
      text: `message ${index}`,
      ts: `${1000 + index}.000000`,
    }));
    const parent = history[0];
    mockClientMethod(
      adapter,
      "conversations.replies",
      vi.fn(async (options: { latest?: string; cursor?: string }) => {
        const replies = history
          .slice(1)
          .filter((message) => !options.latest || message.ts < options.latest);
        const offset = Number(options.cursor ?? 0);
        const end = offset + 2;
        return {
          ok: true,
          messages: [parent, ...replies.slice(offset, end)],
          response_metadata: {
            next_cursor: end < replies.length ? String(end) : "",
          },
        };
      })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "user1" } })
    );
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const newest = await adapter.fetchMessages("slack:C123:1000.000000", {
      limit,
    });
    expect(newest.messages.map((message) => message.id)).toEqual(
      history.slice(-limit).map((message) => message.ts)
    );
    expect(newest.nextCursor).toBe(limit === 3 ? history[1].ts : undefined);

    const oldest = await adapter.fetchMessages("slack:C123:1000.000000", {
      limit,
      cursor: history[1].ts,
    });
    expect(oldest.messages.map((message) => message.id)).toEqual([parent.ts]);
    expect(oldest.nextCursor).toBeUndefined();

    const exhausted = await adapter.fetchMessages("slack:C123:1000.000000", {
      limit,
      cursor: parent.ts,
    });
    expect(exhausted.messages).toEqual([]);
    expect(exhausted.nextCursor).toBeUndefined();
  });

  it.each([
    { has_more: true },
    { response_metadata: { next_cursor: "more" } },
  ])("does not return the oldest replies or follow a cursor on a bounded read: %j", async (pagination) => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    const replies = vi.fn().mockResolvedValueOnce({
      ok: true,
      messages: [
        { type: "message", user: "U1", text: "old", ts: "1000.000000" },
      ],
      ...pagination,
    });
    mockClientMethod(adapter, "conversations.replies", replies);
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );
    const result = await adapter.fetchMessages("slack:C123:1000.000000", {
      limit: 8,
      singleNativePage: true,
    });
    expect(result.messages).toEqual([]);
    expect(replies).toHaveBeenCalledOnce();
  });

  it("continues through an empty Slack page with a next cursor", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    const mockReplies = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        messages: [],
        response_metadata: { next_cursor: "next-page" },
      })
      .mockResolvedValueOnce({
        ok: true,
        messages: [
          { type: "message", user: "U1", text: "newest", ts: "1000.000000" },
        ],
        response_metadata: { next_cursor: "" },
      });
    mockClientMethod(adapter, "conversations.replies", mockReplies);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "user1" } })
    );
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const result = await adapter.fetchMessages("slack:C123:1000.000000");
    expect(result.messages.map((message) => message.id)).toEqual([
      "1000.000000",
    ]);
    expect(result.nextCursor).toBeUndefined();
    expect(mockReplies).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: "next-page" })
    );
  });

  it("rejects a failed later page instead of returning stale history", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    mockClientMethod(
      adapter,
      "conversations.replies",
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          messages: [
            { type: "message", user: "U1", text: "old", ts: "1000.000000" },
          ],
          response_metadata: { next_cursor: "next-page" },
        })
        .mockRejectedValueOnce(new Error("history unavailable"))
    );

    await expect(
      adapter.fetchMessages("slack:C123:1000.000000")
    ).rejects.toThrow("history unavailable");
  });

  it("fetches messages in forward direction using cursor pagination", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "conversations.replies",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [
          {
            type: "message",
            user: "U1",
            text: "msg1",
            ts: "1000.000",
            channel: "C123",
          },
          {
            type: "message",
            user: "U2",
            text: "msg2",
            ts: "1001.000",
            channel: "C123",
          },
        ],
        response_metadata: { next_cursor: "cursor-abc" },
      })
    );
    // Mock users.info for resolveInlineMentions
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user1", real_name: "User One" },
      })
    );

    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    const result = await adapter.fetchMessages("slack:C123:1234567890.000000", {
      direction: "forward",
      limit: 10,
    });

    expect(result.messages).toHaveLength(2);
    expect(result.nextCursor).toBe("cursor-abc");
  });

  it("fetches messages in backward direction (default)", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "conversations.replies",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [
          {
            type: "message",
            user: "U1",
            text: "oldest",
            ts: "1000.000",
            channel: "C123",
          },
          {
            type: "message",
            user: "U2",
            text: "newest",
            ts: "1001.000",
            channel: "C123",
          },
        ],
        has_more: false,
      })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user1" },
      })
    );

    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    const result = await adapter.fetchMessages("slack:C123:1234567890.000000");

    expect(result.messages.length).toBeGreaterThan(0);
  });

  it("passes cursor for backward pagination", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    const mockReplies = vi.fn().mockResolvedValue({
      ok: true,
      messages: [
        {
          type: "message",
          user: "U1",
          text: "old",
          ts: "900.000",
          channel: "C123",
        },
      ],
      has_more: false,
    });
    mockClientMethod(adapter, "conversations.replies", mockReplies);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user1" },
      })
    );

    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    await adapter.fetchMessages("slack:C123:1234567890.000000", {
      cursor: "1000.000",
    });

    expect(mockReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        latest: "1000.000",
      })
    );
  });
});

// ============================================================================
// fetchMessage (single) Tests
// ============================================================================

describe("fetchMessage", () => {
  const secret = "test-signing-secret";

  it("fetches a single message by ID", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "conversations.replies",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [
          {
            type: "message",
            user: "U1",
            text: "Found it",
            ts: "1234567890.123456",
            channel: "C123",
          },
        ],
      })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user1" },
      })
    );

    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    const msg = await adapter.fetchMessage(
      "slack:C123:1234567890.000000",
      "1234567890.123456"
    );

    expect(msg).not.toBeNull();
    expect(msg?.text).toBe("Found it");
  });

  it("returns null when message not found", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "conversations.replies",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [
          {
            type: "message",
            user: "U1",
            text: "Different msg",
            ts: "9999999999.000000",
            channel: "C123",
          },
        ],
      })
    );

    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    const msg = await adapter.fetchMessage(
      "slack:C123:1234567890.000000",
      "1234567890.123456"
    );

    expect(msg).toBeNull();
  });
});

// ============================================================================
// Channel Operations Tests
// ============================================================================

describe("fetchChannelInfo", () => {
  const secret = "test-signing-secret";

  it("fetches channel info", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "conversations.info",
      // Slack returns num_members only when the request asks for it.
      vi.fn(async ({ include_num_members }) => ({
        ok: true,
        channel: {
          id: "C123",
          name: "general",
          is_im: false,
          is_mpim: false,
          ...(include_num_members && { num_members: 42 }),
          purpose: { value: "General discussion" },
          topic: { value: "Anything goes" },
        },
      }))
    );

    const info = await adapter.fetchChannelInfo("slack:C123");

    expect(info.id).toBe("slack:C123");
    expect(info.name).toBe("#general");
    expect(info.isDM).toBe(false);
    expect(info.memberCount).toBe(42);
    expect(info.metadata.purpose).toBe("General discussion");
    expect(info.metadata.topic).toBe("Anything goes");
  });

  it("detects DM channels", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "conversations.info",
      vi.fn().mockResolvedValue({
        ok: true,
        channel: { id: "D123", is_im: true },
      })
    );

    const info = await adapter.fetchChannelInfo("slack:D123");
    expect(info.isDM).toBe(true);
  });

  it("throws on invalid channel ID", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    await expect(adapter.fetchChannelInfo("invalid")).rejects.toThrow(
      ValidationError
    );
  });
});

describe("fetchChannelMessages", () => {
  const secret = "test-signing-secret";

  it("fetches channel messages backward (default)", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "conversations.history",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [
          { type: "message", user: "U1", text: "newest", ts: "1002.000" },
          { type: "message", user: "U2", text: "older", ts: "1001.000" },
        ],
        has_more: true,
      })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user1" },
      })
    );

    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    const result = await adapter.fetchChannelMessages("slack:C123");

    expect(result.messages).toHaveLength(2);
    expect(result.nextCursor).toBeDefined();
  });

  it("fetches channel messages forward", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "conversations.history",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [
          { type: "message", user: "U1", text: "oldest", ts: "1000.000" },
          { type: "message", user: "U2", text: "newer", ts: "1001.000" },
        ],
        has_more: false,
      })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user1" },
      })
    );

    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    const result = await adapter.fetchChannelMessages("slack:C123", {
      direction: "forward",
    });

    expect(result.messages).toHaveLength(2);
  });

  it("throws on invalid channel ID", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    await expect(adapter.fetchChannelMessages("invalid")).rejects.toThrow(
      ValidationError
    );
  });
});

describe("postChannelMessage", () => {
  const secret = "test-signing-secret";

  it("posts to channel without thread context", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockResolvedValue({ ok: true, ts: "2222222222.000000" })
    );

    const result = await adapter.postChannelMessage(
      "slack:C123",
      "Top-level message"
    );

    expect(result.id).toBe("2222222222.000000");
    expect(result.threadId).toBe("slack:C123:2222222222.000000");

    const client = getClient(adapter);
    expect(client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        thread_ts: undefined,
      })
    );
  });

  it("throws on invalid channel ID", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    await expect(adapter.postChannelMessage("invalid", "test")).rejects.toThrow(
      ValidationError
    );
  });
});

describe("listThreads", () => {
  const secret = "test-signing-secret";

  it("lists threads with replies in a channel", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "conversations.history",
      vi.fn().mockResolvedValue({
        ok: true,
        messages: [
          {
            type: "message",
            user: "U1",
            text: "Thread parent",
            ts: "1000.000",
            reply_count: 5,
            latest_reply: "1005.000",
          },
          {
            type: "message",
            user: "U2",
            text: "No replies",
            ts: "999.000",
          },
          {
            type: "message",
            user: "U3",
            text: "Another thread",
            ts: "998.000",
            reply_count: 2,
            latest_reply: "1003.000",
          },
        ],
        response_metadata: {},
      })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "user1" },
      })
    );

    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    const result = await adapter.listThreads("slack:C123");

    // Should only include messages with replies
    expect(result.threads).toHaveLength(2);
    expect(result.threads[0].replyCount).toBe(5);
    expect(result.threads[0].lastReplyAt).toBeDefined();
  });

  it("throws on invalid channel ID", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    await expect(adapter.listThreads("invalid")).rejects.toThrow(
      ValidationError
    );
  });
});

// ============================================================================
// Ephemeral Message ID Encoding/Decoding Tests
// ============================================================================

describe("ephemeral message ID encoding", () => {
  const secret = "test-signing-secret";

  it("encodes and decodes ephemeral message IDs for editMessage", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    // Access private methods via the adapter for block_actions test
    // Block actions with ephemeral containers encode responseUrl in messageId
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    await adapter.initialize(chatInstance);

    // Simulate block_actions with is_ephemeral container
    const payload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trigger-eph",
      user: { id: "U_EPH_USER", username: "ephuser" },
      container: {
        type: "message",
        message_ts: "1234567890.123456",
        channel_id: "C456",
        is_ephemeral: true,
        thread_ts: "1234567890.000000",
      },
      channel: { id: "C456", name: "general" },
      message: { ts: "1234567890.123456", thread_ts: "1234567890.000000" },
      response_url: "https://hooks.slack.com/actions/T123/456/respond",
      actions: [{ type: "button", action_id: "eph_btn", value: "clicked" }],
    });
    const body = `payload=${encodeURIComponent(payload)}`;
    const request = createWebhookRequest(body, secret, {
      contentType: "application/x-www-form-urlencoded",
    });

    await adapter.handleWebhook(request);

    // Verify processAction was called with an ephemeral-encoded messageId
    const actionCall = (chatInstance.processAction as ReturnType<typeof vi.fn>)
      .mock.calls[0][0];
    expect(actionCall.messageId).toContain("ephemeral:");
  });

  it("deleteMessage handles ephemeral messageId", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    // deleteMessage with a non-ephemeral ID calls chat.delete
    mockClientMethod(
      adapter,
      "chat.delete",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.deleteMessage(
      "slack:C123:1234567890.000000",
      "1234567890.123456"
    );

    const client = getClient(adapter);
    expect(client.chat.delete).toHaveBeenCalled();
  });
});

// ============================================================================
// Error Handling Tests
// ============================================================================

describe("error handling", () => {
  const secret = "test-signing-secret";

  it("throws AdapterRateLimitError on rate limit", async () => {
    const { AdapterRateLimitError } = await import("@chat-adapter/shared");

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    const rateLimitError = {
      code: "slack_webapi_platform_error",
      data: { error: "ratelimited" },
    };

    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockRejectedValue(rateLimitError)
    );

    await expect(
      adapter.postMessage("slack:C123:1234567890.000000", "test")
    ).rejects.toBeInstanceOf(AdapterRateLimitError);
  });

  it("re-throws non-rate-limit errors", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    const genericError = new Error("channel_not_found");

    mockClientMethod(
      adapter,
      "chat.postMessage",
      vi.fn().mockRejectedValue(genericError)
    );

    await expect(
      adapter.postMessage("slack:C123:1234567890.000000", "test")
    ).rejects.toThrow("channel_not_found");
  });

  it("rate limit error in addReaction", async () => {
    const { AdapterRateLimitError } = await import("@chat-adapter/shared");

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "reactions.add",
      vi.fn().mockRejectedValue({
        code: "slack_webapi_platform_error",
        data: { error: "ratelimited" },
      })
    );

    await expect(
      adapter.addReaction(
        "slack:C123:1234567890.000000",
        "1234.000",
        "thumbsup"
      )
    ).rejects.toBeInstanceOf(AdapterRateLimitError);
  });

  it("rate limit error in deleteMessage", async () => {
    const { AdapterRateLimitError } = await import("@chat-adapter/shared");

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.delete",
      vi.fn().mockRejectedValue({
        code: "slack_webapi_platform_error",
        data: { error: "ratelimited" },
      })
    );

    await expect(
      adapter.deleteMessage("slack:C123:1234567890.000000", "1234.000")
    ).rejects.toBeInstanceOf(AdapterRateLimitError);
  });

  it("rate limit error in editMessage", async () => {
    const { AdapterRateLimitError } = await import("@chat-adapter/shared");

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.update",
      vi.fn().mockRejectedValue({
        code: "slack_webapi_platform_error",
        data: { error: "ratelimited" },
      })
    );

    await expect(
      adapter.editMessage("slack:C123:1234567890.000000", "1234.000", "update")
    ).rejects.toBeInstanceOf(AdapterRateLimitError);
  });
});

// ============================================================================
// User Mention Resolution Tests
// ============================================================================

describe("resolveInlineMentions", () => {
  const secret = "test-signing-secret";
  interface AdapterWithMentionContext {
    requestContext: {
      run<T>(
        store: { token: string; botUserId?: string },
        callback: () => Promise<T>
      ): Promise<T>;
    };
    resolveInlineMentions(text: string): Promise<string>;
  }

  /** Round-trip an event through the webhook and return the parsed message. */
  async function parseIncoming(event: Record<string, unknown>) {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
      unfurlWaitMs: 0,
    });

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockImplementation(async ({ user }: { user: string }) => ({
        ok: true,
        user: {
          name: user === "U_BOT" ? "bot" : "user",
          profile: { display_name: user === "U_BOT" ? "Test Bot" : "User" },
        },
      }))
    );

    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event,
    });
    await adapter.handleWebhook(createWebhookRequest(body, secret));

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    return factory();
  }

  it("resolves user mentions in incoming messages via webhook", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    // Mock auth.test for initialize
    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockResolvedValue({
        ok: true,
        user_id: "U_BOT",
        bot_id: "B_BOT",
      })
    );

    await adapter.initialize(chatInstance);

    // Mock users.info AFTER initialize so it's available for webhook processing
    const usersInfoMock = vi.fn().mockResolvedValue({
      ok: true,
      user: {
        name: "johndoe",
        real_name: "John Doe",
        profile: { display_name: "John", real_name: "John Doe" },
      },
    });
    mockClientMethod(adapter, "users.info", usersInfoMock);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_SENDER",
        channel: "C456",
        text: "Hey <@UOTHER123> check this out",
        ts: "1234567890.555555",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    // Execute the factory to get the parsed message
    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    // The mention should have been resolved to include the display name
    expect(message.text).toContain("@John");
  });

  it("resolves the bot's own mention and flags it in incoming webhooks", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    const usersInfoMock = vi.fn().mockImplementation(async (_id: string) => ({
      ok: true,
      user: {
        name: "user",
        profile: { display_name: "Test User", real_name: "Test User" },
      },
    }));
    mockClientMethod(adapter, "users.info", usersInfoMock);

    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "app_mention",
        user: "U_SENDER",
        channel: "C456",
        text: "<@U_BOT> help me",
        ts: "1234567890.666666",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    // The bot's own mention is decoded to its display name like any other
    // mention, and the message is flagged as a mention from the raw event
    // text (the ID markup no longer exists after resolution).
    expect(message.text).toBe("@Test User help me");
    expect(message.isMention).toBe(true);
  });

  it("flags the bot's own mention in rich text table cells", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockImplementation(async ({ user }: { user: string }) => ({
        ok: true,
        user: {
          name: user === "U_BOT" ? "testbot" : "sender",
          profile: {
            display_name: user === "U_BOT" ? "Test Bot" : "Sender",
          },
        },
      }))
    );

    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_SENDER",
        channel: "C456",
        text: "",
        ts: "1234567890.676767",
        blocks: [
          {
            type: "table",
            rows: [
              [
                {
                  type: "rich_text",
                  elements: [
                    {
                      type: "rich_text_section",
                      elements: [{ type: "user", user_id: "U_BOT" }],
                    },
                  ],
                },
              ],
            ],
          },
        ],
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    expect(message.text).toBe("@Test Bot");
    expect(message.isMention).toBe(true);
  });

  it("does not flag a bot id that only appears in inline code", async () => {
    const message = await parseIncoming({
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "the app imports `<@U_BOT>/passport`",
      ts: "1234567890.888888",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "the app imports " },
                {
                  type: "text",
                  text: "<@U_BOT>/passport",
                  style: { code: true },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag a code-styled user element", async () => {
    // Slack stores a bot reference composed inside inline code as a `user`
    // element carrying `style.code`.
    const message = await parseIncoming({
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "the app imports `<@U_BOT>/passport` and A &amp; B",
      ts: "1234567890.888889",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "the app imports " },
                { type: "user", user_id: "U_BOT", style: { code: true } },
                { type: "text", text: "/passport", style: { code: true } },
                { type: "text", text: " and A & B" },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag a bot id inside a preformatted block", async () => {
    const message = await parseIncoming({
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "```\n<@U_BOT> is the bot\n```",
      ts: "1234567890.999999",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_preformatted",
              elements: [{ type: "text", text: "<@U_BOT> is the bot" }],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("flags a real mention when the same message also shows code", async () => {
    const message = await parseIncoming({
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "<@U_BOT> run `<@U_BOT>/passport`",
      ts: "1234567890.101010",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "user", user_id: "U_BOT" },
                { type: "text", text: " run " },
                {
                  type: "text",
                  text: "<@U_BOT>/passport",
                  style: { code: true },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(true);
  });

  it("does not flag a bot id inside a code span when no blocks are present", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "run `<@U_BOT>` to invoke the bot",
      ts: "1234567890.121212",
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag a bot id inside a fenced block when no blocks are present", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "```\n<@U_BOT>\n```",
      ts: "1234567890.131313",
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag a literal bot name inside structured code", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "the docs say `@Example Bot`",
      ts: "1234567890.141414",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "the docs say " },
                { type: "text", text: "@Example Bot", style: { code: true } },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag an escaped bot id", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "the raw markup is &lt;@U_BOT&gt;",
      ts: "1234567890.151515",
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag a bot id inside a code span in an attachment", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "",
      ts: "1234567890.161616",
      attachments: [{ mrkdwn_in: ["text"], text: "example: `<@U_BOT>`" }],
    });

    expect(message.isMention).toBe(false);
  });

  it("flags a bot mention in attachment mrkdwn", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "",
      ts: "1234567890.171717",
      attachments: [{ mrkdwn_in: ["text"], text: "hey <@U_BOT> take a look" }],
    });

    expect(message.isMention).toBe(true);
  });

  it("does not let unmarked fallback text override structured code", async () => {
    const message = await parseIncoming({
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      // Slack's flattened fallback drops the code formatting, so the token
      // looks like a mention even though the blocks say it is code.
      text: "the app imports <@U_BOT>/passport",
      ts: "1234567890.181818",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "the app imports " },
                {
                  type: "text",
                  text: "<@U_BOT>/passport",
                  style: { code: true },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag a bot id inside a raw_text table cell", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      // Slack's flattened fallback repeats the cell text, which is not a
      // mention because a `raw_text` cell renders literally.
      text: "Import <@U_BOT>/passport",
      ts: "1234567890.191919",
      blocks: [
        {
          type: "table",
          rows: [
            [
              { type: "raw_text", text: "Import" },
              { type: "raw_text", text: "<@U_BOT>/passport" },
            ],
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
    // The cell renders the way it is classified: as literal text.
    expect(message.text).toContain("Import\t<@U_BOT>/passport");
  });

  it("does not flag a mention token in a rich-text text element", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "the app imports <@U_BOT>/passport",
      ts: "1234567890.202021",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "the app imports " },
                { type: "text", text: "<@U_BOT>/passport" },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag a mention token in a link label", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "<https://example.com|<@U_BOT>>",
      ts: "1234567890.202022",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                {
                  type: "link",
                  url: "https://example.com",
                  text: "<@U_BOT>",
                },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("flags a bot mention in a mrkdwn section block", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      // Only the section block carries the mention, so the fallback text
      // cannot be what satisfies this test.
      text: "",
      ts: "1234567890.202023",
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: "hey <@U_BOT> take a look" },
        },
      ],
    });

    expect(message.isMention).toBe(true);
  });

  it("reads a mention in a section block into the message text", async () => {
    // The fallback text omits the request that the section block shows.
    const message = await parseIncoming({
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "New request",
      ts: "1234567890.202025",
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: "<@U_BOT> please check the deploy" },
        },
      ],
    });

    expect(message.isMention).toBe(true);
    expect(message.text).toBe("@Test Bot please check the deploy");
  });

  it("resolves a mention in a table cell of a layout body", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "On-call rota",
      ts: "1234567890.202026",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "On-call rota" } },
        {
          type: "table",
          rows: [
            [
              { type: "raw_text", text: "Primary" },
              {
                type: "rich_text",
                elements: [
                  {
                    type: "rich_text_section",
                    elements: [{ type: "user", user_id: "U777" }],
                  },
                ],
              },
            ],
          ],
        },
      ],
    });

    expect(message.text).toBe("On-call rota\n\nPrimary\t@User");
  });

  it("does not flag a bot id in a plain_text section block", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "hey <@U_BOT> take a look",
      ts: "1234567890.202024",
      blocks: [
        {
          type: "section",
          text: { type: "plain_text", text: "hey <@U_BOT> take a look" },
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("flags a bot id in text beside blocks that do not show it", async () => {
    // Block Kit other than rich_text is separate from `text`, so the token
    // there is the mention Slack notifies for.
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "<@U_BOT> deploy prod",
      ts: "1234567890.202025",
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "Deploy request" },
        },
      ],
    });

    expect(message.isMention).toBe(true);
  });

  it("does not read attachment fallback when the attachment has blocks", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "",
      ts: "1234567890.202025",
      attachments: [
        {
          fallback: "<@U_BOT> is the bot",
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_preformatted",
                  elements: [{ type: "text", text: "<@U_BOT>" }],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(false);
  });

  it("does not flag the bot's display name inside a text-only code span", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "the docs say `@Test Bot`",
      ts: "1234567890.202020",
    });

    expect(message.isMention).toBe(false);
  });

  it("reports false for an ordinary message that never refers to the bot", async () => {
    const message = await parseIncoming({
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "hey <@U_OTHER> can you look?",
      ts: "1234567890.202022",
    });

    expect(message.isMention).toBe(false);
  });

  it("trusts app_mention when the content never shows the known bot id", async () => {
    // Enterprise Grid emits the bot's W… id in user elements while auth.test
    // reported the U… id. Slack saw a mention, and no literal token explains
    // the event, so the event stands.
    const message = await parseIncoming({
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "<@W_BOT_GRID> help me",
      ts: "1234567890.202023",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "user", user_id: "W_BOT_GRID" },
                { type: "text", text: " help me" },
              ],
            },
          ],
        },
      ],
    });

    expect(message.isMention).toBe(true);
  });

  it("trusts app_mention when the bot id is unknown", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockResolvedValue({ ok: true })
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "bot", profile: { display_name: "Test Bot" } },
      })
    );
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "app_mention",
        user: "U_SENDER",
        channel: "C456",
        text: "<@U_BOT> help me",
        ts: "1234567890.222222",
      },
    });
    await adapter.handleWebhook(createWebhookRequest(body, secret));

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    expect(adapter.botUserId).toBeUndefined();
    expect(message.isMention).toBe(true);
  });

  it("falls back to the bot's user ID when users.info fails for its own mention", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    const usersInfoMock = vi
      .fn()
      .mockImplementation(async ({ user }: { user: string }) => {
        if (user === "U_BOT") {
          // The Slack SDK surfaces API failures as error-like objects; lookupUser
          // catches any rejection, so the shape is irrelevant to the fallback.
          throw new Error("rate_limited");
        }
        return {
          ok: true,
          user: {
            name: "user",
            profile: { display_name: "Test User", real_name: "Test User" },
          },
        };
      });
    mockClientMethod(adapter, "users.info", usersInfoMock);

    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "app_mention",
        user: "U_SENDER",
        channel: "C456",
        text: "<@U_BOT> help me",
        ts: "1234567890.777777",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    // Lookup failure degrades to the raw user ID with a mention prefix —
    // the raw angle-bracket markup never resurfaces in the rendered text.
    expect(message.text).toBe("@U_BOT help me");
    expect(message.isMention).toBe(true);
  });

  it("resolves request-scoped self mention in multi-workspace mode", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    const usersInfoMock = vi.fn().mockResolvedValue({
      ok: true,
      user: {
        name: "workspacebot",
        real_name: "Workspace Bot",
        profile: {
          display_name: "Workspace Bot",
          real_name: "Workspace Bot",
        },
      },
    });
    mockClientMethod(adapter, "users.info", usersInfoMock);

    const mentionAdapter = adapter as unknown as AdapterWithMentionContext;
    const result = await mentionAdapter.requestContext.run(
      {
        token: "xoxb-multi-token",
        botUserId: "U_BOT_MULTI",
      },
      () => mentionAdapter.resolveInlineMentions("<@U_BOT_MULTI> help me")
    );

    expect(result).toBe("<@U_BOT_MULTI|Workspace Bot> help me");
  });

  it("resolves bare channel mentions in incoming messages", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockResolvedValue({
        ok: true,
        user_id: "U_BOT",
        bot_id: "B_BOT",
      })
    );

    await adapter.initialize(chatInstance);

    // Mock users.info for message sender lookup (parseSlackMessage calls lookupUser)
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "sender", profile: { display_name: "Sender" } },
      })
    );

    // Mock conversations.info for channel lookup
    mockClientMethod(
      adapter,
      "conversations.info",
      vi.fn().mockResolvedValue({
        ok: true,
        channel: { name: "general" },
      })
    );

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_SENDER",
        channel: "C456",
        text: "Check out <#C789>",
        ts: "1234567890.777777",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    // The channel mention should have been resolved to include the name
    expect(message.text).toContain("#general");
  });

  it("resolves rich-text user group mentions in incoming messages", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockResolvedValue({
        ok: true,
        user_id: "U_BOT",
        bot_id: "B_BOT",
      })
    );
    await adapter.initialize(chatInstance);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "sender", profile: { display_name: "Sender" } },
      })
    );
    mockClientMethod(
      adapter,
      "usergroups.list",
      vi.fn().mockResolvedValue({
        ok: true,
        usergroups: [{ id: "S0123456789", handle: "some-team" }],
      })
    );

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_SENDER",
        channel: "C456",
        text: "hey <!subteam^S0123456789> look",
        ts: "1234567890.999999",
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "hey " },
                  { type: "usergroup", usergroup_id: "S0123456789" },
                  { type: "text", text: " look" },
                ],
              },
            ],
          },
        ],
      },
    });
    await adapter.handleWebhook(createWebhookRequest(body, secret));

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    expect(message.text).toBe("hey @some-team look");
  });

  it("leaves channel mentions with existing labels unchanged", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockResolvedValue({
        ok: true,
        user_id: "U_BOT",
        bot_id: "B_BOT",
      })
    );

    await adapter.initialize(chatInstance);

    // Mock users.info for message sender lookup
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "sender", profile: { display_name: "Sender" } },
      })
    );

    // conversations.info should NOT be called when label is present
    const conversationsInfoMock = vi.fn();
    mockClientMethod(adapter, "conversations.info", conversationsInfoMock);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_SENDER",
        channel: "C456",
        text: "Check out <#C789|existing-name>",
        ts: "1234567890.888888",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    // The label should be preserved as-is
    expect(message.text).toContain("#existing-name");
    // conversations.info should not have been called
    expect(conversationsInfoMock).not.toHaveBeenCalled();
  });

  it("falls back to channel ID when conversations.info fails", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();

    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });

    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockResolvedValue({
        ok: true,
        user_id: "U_BOT",
        bot_id: "B_BOT",
      })
    );

    await adapter.initialize(chatInstance);

    // Mock users.info for message sender lookup
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "sender", profile: { display_name: "Sender" } },
      })
    );

    // Mock conversations.info to fail
    mockClientMethod(
      adapter,
      "conversations.info",
      vi.fn().mockRejectedValue(new Error("channel_not_found"))
    );

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_SENDER",
        channel: "C456",
        text: "Check out <#CUNKNOWN>",
        ts: "1234567890.999999",
      },
    });
    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2];
    const message = await factory();

    // Should fall back to the channel ID
    expect(message.text).toContain("#CUNKNOWN");
  });
});

// ============================================================================
// Mention routing Tests
// ============================================================================

describe("mention routing", () => {
  const secret = "test-signing-secret";

  async function createRoutedBot(options: { botUserId?: string | null } = {}) {
    const botUserId =
      options.botUserId === undefined ? "U_BOT" : options.botUserId;
    const state = createMockState();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      userName: "Example Bot",
      ...(botUserId ? { botUserId } : {}),
    });
    mockClientMethod(
      adapter,
      "auth.test",
      vi
        .fn()
        .mockResolvedValue(
          botUserId
            ? { ok: true, user_id: botUserId, bot_id: "B_BOT" }
            : { ok: true }
        )
    );
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "bot", profile: { display_name: "Example Bot" } },
      })
    );

    const bot = new Chat({
      userName: "Example Bot",
      adapters: { slack: adapter },
      state,
      logger: mockLogger,
    });
    await bot.initialize();
    return { adapter, bot };
  }

  /** Deliver a webhook and wait for the Chat routing task to finish. */
  async function deliverWebhook(
    adapter: SlackAdapter,
    event: Record<string, unknown>
  ) {
    const pending: Promise<unknown>[] = [];
    await adapter.handleWebhook(
      createWebhookRequest(
        JSON.stringify({ type: "event_callback", team_id: "T123", event }),
        secret
      ),
      { waitUntil: (task) => pending.push(task) }
    );
    await Promise.all(pending);
  }

  it("routes a code-only reference to message handlers, not mention handlers", async () => {
    const { adapter, bot } = await createRoutedBot();
    const mentionHandler = vi.fn();
    const messageHandler = vi.fn();
    bot.onNewMention(mentionHandler);
    bot.onNewMessage(ANY_TEXT_PATTERN, messageHandler);

    // The bot's display name is in the flattened text, so the SDK's text
    // detection would otherwise route this message to the mention handler.
    await deliverWebhook(adapter, {
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "the app imports `<@U_BOT>/passport`",
      ts: "1234567890.202020",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "the app imports " },
                {
                  type: "text",
                  text: "<@U_BOT>/passport",
                  style: { code: true },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(mentionHandler).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalled();
  });

  it("routes a real mention to mention handlers", async () => {
    const { adapter, bot } = await createRoutedBot();
    const mentionHandler = vi.fn();
    bot.onNewMention(mentionHandler);

    await deliverWebhook(adapter, {
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "<@U_BOT> help me",
      ts: "1234567890.212121",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [{ type: "user", user_id: "U_BOT" }],
            },
          ],
        },
      ],
    });

    expect(mentionHandler).toHaveBeenCalled();
  });

  it("routes a code-only reference with misleading fallback text to message handlers", async () => {
    const { adapter, bot } = await createRoutedBot();
    const mentionHandler = vi.fn();
    const messageHandler = vi.fn();
    bot.onNewMention(mentionHandler);
    bot.onNewMessage(ANY_TEXT_PATTERN, messageHandler);

    // The fallback `text` has no backticks, so it looks like a real mention;
    // only the code-styled block element reveals it is literal.
    await deliverWebhook(adapter, {
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "the app imports <@U_BOT>/passport",
      ts: "1234567890.222222",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "the app imports " },
                {
                  type: "text",
                  text: "<@U_BOT>/passport",
                  style: { code: true },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(mentionHandler).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalled();
  });

  // Slack fires `app_mention` for the bot's token anywhere in `text`, while the
  // blocks that clients render show these references as plain text with no
  // bot id, so the bot is never shown as mentioned.
  it.each([
    {
      name: "inline code",
      text: "see `<@U_BOT>` for setup",
      elements: [
        {
          type: "rich_text_section",
          elements: [
            { type: "text", text: "see " },
            { type: "text", text: "@examplebot", style: { code: true } },
            { type: "text", text: " for setup" },
          ],
        },
      ],
    },
    {
      name: "inline code beside another person's mention",
      text: "<@U_OTHER> see `<@U_BOT>` for setup",
      elements: [
        {
          type: "rich_text_section",
          elements: [
            { type: "user", user_id: "U_OTHER" },
            { type: "text", text: " see " },
            {
              type: "text",
              text: "@examplebot",
              style: { code: true },
            },
            { type: "text", text: " for setup" },
          ],
        },
      ],
    },
    {
      name: "a labeled token in inline code",
      text: "see `<@U_BOT|examplebot>`",
      elements: [
        {
          type: "rich_text_section",
          elements: [
            { type: "text", text: "see " },
            { type: "text", text: "@examplebot", style: { code: true } },
          ],
        },
      ],
    },
    {
      name: "a preformatted block",
      text: "setup:\n```<@U_BOT> deploy```",
      elements: [
        {
          type: "rich_text_section",
          elements: [{ type: "text", text: "setup:\n" }],
        },
        {
          type: "rich_text_preformatted",
          elements: [{ type: "text", text: "@examplebot deploy" }],
        },
      ],
    },
    {
      name: "inline code in a quote",
      text: "&gt; see `<@U_BOT>`",
      elements: [
        {
          type: "rich_text_quote",
          elements: [
            { type: "text", text: "see " },
            { type: "text", text: "@examplebot", style: { code: true } },
          ],
        },
      ],
    },
    {
      name: "plain text",
      text: "ask <@U_BOT> later",
      elements: [
        {
          type: "rich_text_section",
          elements: [{ type: "text", text: "ask @examplebot later" }],
        },
      ],
    },
  ])("routes a reference whose blocks drop the bot id in $name to message handlers", async ({
    text,
    elements,
  }) => {
    const { adapter, bot } = await createRoutedBot();
    const mentionHandler = vi.fn();
    const messageHandler = vi.fn();
    bot.onNewMention(mentionHandler);
    bot.onNewMessage(ANY_TEXT_PATTERN, messageHandler);

    await deliverWebhook(adapter, {
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text,
      ts: "1234567890.222223",
      blocks: [{ type: "rich_text", elements }],
    });

    expect(mentionHandler).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalled();
  });

  it("routes a raw_text table cell reference to message handlers", async () => {
    const { adapter, bot } = await createRoutedBot();
    const mentionHandler = vi.fn();
    const messageHandler = vi.fn();
    bot.onNewMention(mentionHandler);
    bot.onNewMessage(ANY_TEXT_PATTERN, messageHandler);

    await deliverWebhook(adapter, {
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "Import <@U_BOT>/passport",
      ts: "1234567890.232323",
      blocks: [
        {
          type: "table",
          rows: [
            [
              { type: "raw_text", text: "Import" },
              { type: "raw_text", text: "<@U_BOT>/passport" },
            ],
          ],
        },
      ],
    });

    expect(mentionHandler).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalled();
  });

  it("routes a text-only code reference to message handlers", async () => {
    const { adapter, bot } = await createRoutedBot();
    const mentionHandler = vi.fn();
    const messageHandler = vi.fn();
    bot.onNewMention(mentionHandler);
    bot.onNewMessage(ANY_TEXT_PATTERN, messageHandler);

    // No id markup at all: the configured name appears only inside a code span.
    await deliverWebhook(adapter, {
      type: "message",
      user: "U_SENDER",
      channel: "C456",
      text: "the docs say `@Example Bot`",
      ts: "1234567890.242424",
    });

    expect(mentionHandler).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalled();
  });

  it("trusts app_mention when Slack reports an id the adapter does not know", async () => {
    const { adapter, bot } = await createRoutedBot();
    const mentionHandler = vi.fn();
    bot.onNewMention(mentionHandler);

    await deliverWebhook(adapter, {
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "<@W_BOT_GRID> help me",
      ts: "1234567890.252524",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "user", user_id: "W_BOT_GRID" },
                { type: "text", text: " help me" },
              ],
            },
          ],
        },
      ],
    });

    expect(mentionHandler).toHaveBeenCalled();
  });

  it("routes an id the adapter does not know that only appears in code to message handlers", async () => {
    const { adapter, bot } = await createRoutedBot();
    const mentionHandler = vi.fn();
    const messageHandler = vi.fn();
    bot.onNewMention(mentionHandler);
    bot.onNewMessage(ANY_TEXT_PATTERN, messageHandler);

    await deliverWebhook(adapter, {
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "see `<@W_BOT_GRID>` for setup",
      ts: "1234567890.252526",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "see " },
                { type: "text", text: "@examplebot", style: { code: true } },
                { type: "text", text: " for setup" },
              ],
            },
          ],
        },
      ],
    });

    expect(mentionHandler).not.toHaveBeenCalled();
    expect(messageHandler).toHaveBeenCalled();
  });

  it.each([
    {
      name: "an unknown id in section mrkdwn with separate fallback text",
      text: "New alert",
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: "<@W_BOT> please triage" },
        },
      ],
      expected: true,
    },
    {
      name: "a bot token in text beside header and actions blocks",
      text: "<@U_BOT> deploy prod",
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "Deploy request" },
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: "approve",
              text: { type: "plain_text", text: "Approve" },
            },
          ],
        },
      ],
      expected: true,
    },
    {
      name: "a bot token only in code in text beside a section block",
      text: "see `<@U_BOT>` for setup",
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: "Deploy notes" },
        },
      ],
      expected: false,
    },
    {
      name: "legacy text of an attachment that has blocks",
      text: "see `<@W_BOT>` for setup",
      attachments: [
        {
          text: "<@U_SOMEONE> fyi",
          blocks: [
            {
              type: "section",
              text: { type: "plain_text", text: "Build finished" },
            },
          ],
        },
      ],
      expected: false,
    },
    {
      name: "an unknown id that rich text renders as plain text",
      text: "ask <@W_BOT> later",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [{ type: "text", text: "ask @examplebot later" }],
            },
          ],
        },
      ],
      expected: false,
    },
    {
      name: "an unknown id in a raw_text table cell",
      text: "Import <@W_BOT>/passport",
      blocks: [
        {
          type: "table",
          rows: [
            [
              { type: "raw_text", text: "Import" },
              { type: "raw_text", text: "<@W_BOT>/passport" },
            ],
          ],
        },
      ],
      expected: false,
    },
    {
      name: "an unknown id in a plain_text section",
      text: "hey <@W_BOT> take a look",
      blocks: [
        {
          type: "section",
          text: { type: "plain_text", text: "hey <@W_BOT> take a look" },
        },
      ],
      expected: false,
    },
    {
      // Indistinguishable from a real `<@W_BOT> see `<@U_X>`` mention, where
      // the blocks show the W id as a user element and the other id in code.
      name: "an unknown id in code beside another person's mention",
      text: "<@U_OTHER> see `<@W_BOT>` for setup",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "user", user_id: "U_OTHER" },
                { type: "text", text: " see " },
                { type: "text", text: "@examplebot", style: { code: true } },
                { type: "text", text: " for setup" },
              ],
            },
          ],
        },
      ],
      expected: true,
    },
    {
      name: "a code-only reference when the bot id is unresolved",
      botUserId: null,
      text: "see `<@U_BOT>` for setup",
      expected: false,
    },
    {
      name: "a rendered mention when the bot id is unresolved",
      botUserId: null,
      text: "<@U_BOT> help me",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "user", user_id: "U_BOT" },
                { type: "text", text: " help me" },
              ],
            },
          ],
        },
      ],
      expected: true,
    },
  ])("classifies app_mention evidence: $name", async ({
    botUserId,
    text,
    blocks,
    attachments,
    expected,
  }: {
    attachments?: unknown[];
    blocks?: unknown[];
    botUserId?: string | null;
    expected: boolean;
    text: string;
  }) => {
    const { adapter, bot } = await createRoutedBot({ botUserId });
    const mentionHandler = vi.fn();
    const messageHandler = vi.fn();
    bot.onNewMention(mentionHandler);
    bot.onNewMessage(ANY_TEXT_PATTERN, messageHandler);

    await deliverWebhook(adapter, {
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text,
      ts: "1234567890.262626",
      ...(blocks ? { blocks } : {}),
      ...(attachments ? { attachments } : {}),
    });

    if (expected) {
      expect(mentionHandler).toHaveBeenCalled();
    } else {
      expect(mentionHandler).not.toHaveBeenCalled();
      expect(messageHandler).toHaveBeenCalled();
    }
  });

  it("trusts app_mention when the bot id is unresolved", async () => {
    const { adapter, bot } = await createRoutedBot({ botUserId: null });
    const mentionHandler = vi.fn();
    bot.onNewMention(mentionHandler);

    await deliverWebhook(adapter, {
      type: "app_mention",
      user: "U_SENDER",
      channel: "C456",
      text: "<@U_BOT> help me",
      ts: "1234567890.252525",
    });

    expect(adapter.botUserId).toBeUndefined();
    expect(mentionHandler).toHaveBeenCalled();
  });
});

// ============================================================================
// fetchThread Tests
// ============================================================================

describe("fetchThread", () => {
  const secret = "test-signing-secret";

  it("fetches thread info with channel details", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "conversations.info",
      vi.fn().mockResolvedValue({
        ok: true,
        channel: { id: "C123", name: "general" },
      })
    );

    const info = await adapter.fetchThread("slack:C123:1234567890.000000");

    expect(info.id).toBe("slack:C123:1234567890.000000");
    expect(info.channelId).toBe("C123");
    expect(info.channelName).toBe("general");
    expect(info.metadata.threadTs).toBe("1234567890.000000");
  });
});

// ============================================================================
// initialize Tests
// ============================================================================

describe("initialize", () => {
  const secret = "test-signing-secret";

  it("fetches bot user ID on initialize with bot token", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockResolvedValue({
        ok: true,
        user_id: "U_INITIALIZED_BOT",
        bot_id: "B_INITIALIZED_BOT",
        user: "testbot",
      })
    );

    await adapter.initialize(createMockChatInstance({ state }));

    expect(adapter.botUserId).toBe("U_INITIALIZED_BOT");
    expect(adapter.userName).toBe("testbot");
  });

  it("handles auth.test failure gracefully", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "auth.test",
      vi.fn().mockRejectedValue(new Error("invalid_auth"))
    );

    // Should not throw
    await adapter.initialize(createMockChatInstance({ state }));
  });

  it("skips auth.test in multi-workspace mode", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: secret,
      logger: mockLogger,
    });

    const authTestMock = vi.fn();
    mockClientMethod(adapter, "auth.test", authTestMock);

    await adapter.initialize(createMockChatInstance({ state }));

    expect(authTestMock).not.toHaveBeenCalled();
  });
});

// ============================================================================
// publishHomeView Tests
// ============================================================================

describe("publishHomeView", () => {
  const secret = "test-signing-secret";

  it("publishes a home tab view", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "views.publish",
      vi.fn().mockResolvedValue({ ok: true })
    );

    const view = {
      type: "home",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "Hello" } }],
    };

    await adapter.publishHomeView("U_USER_1", view);

    const client = getClient(adapter);
    expect(client.views.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "U_USER_1",
        token: "xoxb-test-token",
      })
    );
  });
});

// ============================================================================
// Configured suggestedPrompts / loadingMessages Tests
// ============================================================================

describe("configured suggestedPrompts", () => {
  const secret = "test-signing-secret";

  const assistantThreadStartedBody = () =>
    JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "assistant_thread_started",
        event_ts: "1234567890.000000",
        assistant_thread: {
          user_id: "U_USER",
          channel_id: "D_ASSISTANT",
          thread_ts: "1234567890.111111",
          context: { channel_id: "C_CONTEXT", team_id: "T123" },
        },
      },
    });

  const homeOpenedBody = (tab: string, context?: unknown) =>
    JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "app_home_opened",
        user: "U_USER",
        channel: "D1",
        tab,
        event_ts: "1.2",
        ...(context ? { context } : {}),
      },
    });

  async function setup(config: Parameters<typeof createSlackAdapter>[0]) {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
      ...config,
    });
    const chatInstance = {
      ...createMockChatInstance({ state: createMockState() }),
      processAssistantThreadStarted: vi.fn(),
    };
    await adapter.initialize(chatInstance);
    const setPrompts = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(
      adapter,
      "assistant.threads.setSuggestedPrompts",
      setPrompts
    );
    return { adapter, setPrompts };
  }

  async function dispatch(adapter: SlackAdapter, body: string) {
    const tasks: Promise<unknown>[] = [];
    const response = await adapter.handleWebhook(
      createWebhookRequest(body, secret),
      {
        waitUntil: (p) => {
          tasks.push(p);
        },
      }
    );
    await Promise.all(tasks);
    return response;
  }

  it("applies static prompts on assistant_thread_started (legacy assistant_view)", async () => {
    const { adapter, setPrompts } = await setup({
      suggestedPrompts: {
        title: "Welcome!",
        prompts: [{ title: "Ideas", message: "Generate ideas" }],
      },
    });

    const response = await dispatch(adapter, assistantThreadStartedBody());

    expect(response.status).toBe(200);
    expect(setPrompts).toHaveBeenCalledWith(
      expect.objectContaining({
        channel_id: "D_ASSISTANT",
        thread_ts: "1234567890.111111",
        title: "Welcome!",
        prompts: [{ title: "Ideas", message: "Generate ideas" }],
      })
    );
  });

  it("applies prompts on Messages-tab app_home_opened under agentView, without thread_ts", async () => {
    const { adapter, setPrompts } = await setup({
      agentView: true,
      suggestedPrompts: {
        prompts: [{ title: "Summarize", message: "Summarize this channel" }],
      },
    });

    await dispatch(adapter, homeOpenedBody("messages"));

    expect(setPrompts).toHaveBeenCalledTimes(1);
    const [arg] = setPrompts.mock.calls[0];
    expect(arg).toMatchObject({ channel_id: "D1" });
    expect(arg).not.toHaveProperty("thread_ts");
  });

  it("does not apply prompts on a Home-tab open under agentView", async () => {
    const { adapter, setPrompts } = await setup({
      agentView: true,
      suggestedPrompts: {
        prompts: [{ title: "Summarize", message: "Summarize this channel" }],
      },
    });

    await dispatch(adapter, homeOpenedBody("home"));

    expect(setPrompts).not.toHaveBeenCalled();
  });

  it("does nothing when suggestedPrompts is not configured", async () => {
    const { adapter, setPrompts } = await setup({});

    await dispatch(adapter, assistantThreadStartedBody());

    expect(setPrompts).not.toHaveBeenCalled();
  });

  it("invokes a dynamic resolver with thread context", async () => {
    const resolver = vi.fn().mockResolvedValue({
      prompts: [{ title: "Dynamic", message: "Resolved per thread" }],
    });
    const { adapter, setPrompts } = await setup({
      suggestedPrompts: resolver,
    });

    await dispatch(adapter, assistantThreadStartedBody());

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "D_ASSISTANT",
        threadTs: "1234567890.111111",
        userId: "U_USER",
        teamId: "T123",
      })
    );
    expect(setPrompts).toHaveBeenCalledWith(
      expect.objectContaining({
        prompts: [{ title: "Dynamic", message: "Resolved per thread" }],
      })
    );
  });

  it("passes team and active-view entities to the resolver under agentView", async () => {
    const resolver = vi.fn().mockResolvedValue(null);
    const { adapter } = await setup({
      agentView: true,
      suggestedPrompts: resolver,
    });

    await dispatch(
      adapter,
      homeOpenedBody("messages", {
        entities: [
          { type: "slack#/types/channel_id", value: "C42", team_id: "T123" },
        ],
      })
    );

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "D1",
        entities: [
          expect.objectContaining({ kind: "channel", channelId: "C42" }),
        ],
        teamId: "T123",
      })
    );
  });

  it("skips setting prompts when the resolver returns null", async () => {
    const { adapter, setPrompts } = await setup({
      suggestedPrompts: () => null,
    });

    await dispatch(adapter, assistantThreadStartedBody());

    expect(setPrompts).not.toHaveBeenCalled();
  });

  it("truncates to Slack's 4-prompt limit with a warning", async () => {
    const prompts = Array.from({ length: 6 }, (_, i) => ({
      title: `P${i}`,
      message: `M${i}`,
    }));
    const { adapter, setPrompts } = await setup({
      suggestedPrompts: { prompts },
    });

    await dispatch(adapter, assistantThreadStartedBody());

    const [arg] = setPrompts.mock.calls[0];
    expect(arg.prompts).toHaveLength(4);
    expect(arg.prompts[3]).toEqual({ title: "P3", message: "M3" });
  });

  it("logs and keeps the webhook green when the resolver throws", async () => {
    const { adapter, setPrompts } = await setup({
      suggestedPrompts: () => {
        throw new Error("resolver blew up");
      },
    });

    const response = await dispatch(adapter, assistantThreadStartedBody());

    expect(response.status).toBe(200);
    expect(setPrompts).not.toHaveBeenCalled();
  });

  it("logs and keeps the webhook green when the API call fails", async () => {
    const { adapter, setPrompts } = await setup({
      suggestedPrompts: {
        prompts: [{ title: "Ideas", message: "Generate ideas" }],
      },
    });
    setPrompts.mockRejectedValue(new Error("slack down"));

    const response = await dispatch(adapter, assistantThreadStartedBody());

    expect(response.status).toBe(200);
    expect(setPrompts).toHaveBeenCalledTimes(1);
  });
});

describe("configured loadingMessages", () => {
  const secret = "test-signing-secret";

  function setupAdapter(loadingMessages?: string[]) {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      loadingMessages,
    });
    const setStatus = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "assistant.threads.setStatus", setStatus);
    return { adapter, setStatus };
  }

  it("startTyping uses configured loading messages by default", async () => {
    const { adapter, setStatus } = setupAdapter(["Thinking...", "Digging..."]);

    await adapter.startTyping("slack:D1:1.2");

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "Thinking...",
        loading_messages: ["Thinking...", "Digging..."],
      })
    );
  });

  it("startTyping prefers an explicit status over configured messages", async () => {
    const { adapter, setStatus } = setupAdapter(["Thinking..."]);

    await adapter.startTyping("slack:D1:1.2", "Searching docs...");

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "Searching docs...",
        loading_messages: ["Searching docs..."],
      })
    );
  });

  it("setAssistantStatus falls back to configured loading messages", async () => {
    const { adapter, setStatus } = setupAdapter(["Thinking..."]);

    await adapter.setAssistantStatus("D1", "1.2", "working");

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "working",
        loading_messages: ["Thinking..."],
      })
    );
  });

  it("setAssistantStatus explicit loadingMessages win over config", async () => {
    const { adapter, setStatus } = setupAdapter(["Thinking..."]);

    await adapter.setAssistantStatus("D1", "1.2", "working", ["Custom..."]);

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ loading_messages: ["Custom..."] })
    );
  });

  it("startTyping keeps the Typing... default without config", async () => {
    const { adapter, setStatus } = setupAdapter();

    await adapter.startTyping("slack:D1:1.2");

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "Typing...",
        loading_messages: ["Typing..."],
      })
    );
  });
});

// ============================================================================
// setSuggestedPrompts Tests
// ============================================================================

describe("setSuggestedPrompts", () => {
  const secret = "test-signing-secret";

  it("sets suggested prompts for assistant thread", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setSuggestedPrompts",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setSuggestedPrompts("C123", "1234567890.000000", [
      { title: "Help", message: "How can I help?" },
    ]);

    const client = getClient(adapter);
    expect(client.assistant.threads.setSuggestedPrompts).toHaveBeenCalledWith(
      expect.objectContaining({
        channel_id: "C123",
        thread_ts: "1234567890.000000",
        prompts: [{ title: "Help", message: "How can I help?" }],
        token: "xoxb-test-token",
      })
    );
  });

  it("passes optional title", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setSuggestedPrompts",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setSuggestedPrompts(
      "C123",
      "1234567890.000000",
      [{ title: "Prompt", message: "Try this" }],
      "Pick a prompt"
    );

    const client = getClient(adapter);
    expect(client.assistant.threads.setSuggestedPrompts).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Pick a prompt",
      })
    );
  });
});

// ============================================================================
// setAssistantStatus Tests
// ============================================================================

describe("setAssistantStatus", () => {
  const secret = "test-signing-secret";

  it("sets assistant thread status", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setStatus",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setAssistantStatus(
      "C123",
      "1234567890.000000",
      "Thinking..."
    );

    const client = getClient(adapter);
    expect(client.assistant.threads.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        channel_id: "C123",
        thread_ts: "1234567890.000000",
        status: "Thinking...",
        token: "xoxb-test-token",
      })
    );
  });

  it("passes loading messages when provided", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setStatus",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setAssistantStatus(
      "C123",
      "1234567890.000000",
      "Working...",
      ["Step 1", "Step 2"]
    );

    const client = getClient(adapter);
    expect(client.assistant.threads.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        loading_messages: ["Step 1", "Step 2"],
      })
    );
  });

  it.each([
    { configured: undefined, supplied: undefined, expected: ["Working..."] },
    {
      configured: ["Configured..."],
      supplied: undefined,
      expected: ["Configured..."],
    },
    {
      configured: ["Configured..."],
      supplied: ["Searching...", "Reading..."],
      expected: ["Searching...", "Reading..."],
    },
  ])("passes agent loading messages $expected", async ({
    configured,
    supplied,
    expected,
  }) => {
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      loadingMessages: configured,
    });
    const status = vi.fn().mockResolvedValue({ ok: true });
    const sessions = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "assistant.threads.setStatus", status);
    mockClientMethod(adapter, "apiCall", sessions);

    await adapter.setAssistantStatus("D123", "1.2", "Working...", supplied);

    expect(status).toHaveBeenCalledWith({
      channel_id: "D123",
      thread_ts: "1.2",
      status: "Working...",
      loading_messages: expected,
      token: "xoxb-test-token",
    });
    expect(sessions).not.toHaveBeenCalled();
  });

  it("surfaces custom status text via the legacy API and clears via the sessions lifecycle", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", apiCall);
    mockClientMethod(
      adapter,
      "assistant.threads.setStatus",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setAssistantStatus("D123", "1.2", "Working...");
    await adapter.setAssistantStatus("D123", "1.2", "");

    const client = getClient(adapter);
    // A custom status is surfaced through the legacy Assistants API, whose
    // compatibility bridge renders the text in the agent-session loading UX.
    expect(client.assistant.threads.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        channel_id: "D123",
        thread_ts: "1.2",
        status: "Working...",
      })
    );
    // An empty status clears the loading state via the Agent Sessions
    // lifecycle.
    expect(apiCall).toHaveBeenCalledWith(
      "agents.sessions.setStatus",
      expect.objectContaining({
        channel_id: "D123",
        thread_ts: "1.2",
        status: "active",
      })
    );
  });
});

// ============================================================================
// setAssistantTitle Tests
// ============================================================================

describe("setAssistantTitle", () => {
  const secret = "test-signing-secret";

  it("sets title for assistant thread", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "assistant.threads.setTitle",
      vi.fn().mockResolvedValue({ ok: true })
    );

    await adapter.setAssistantTitle(
      "C123",
      "1234567890.000000",
      "My Thread Title"
    );

    const client = getClient(adapter);
    expect(client.assistant.threads.setTitle).toHaveBeenCalledWith(
      expect.objectContaining({
        channel_id: "C123",
        thread_ts: "1234567890.000000",
        title: "My Thread Title",
        token: "xoxb-test-token",
      })
    );
  });

  it("renames an agent session under agentView", async () => {
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", apiCall);

    await adapter.setAssistantTitle("D123", "1.2", "Agent title");

    expect(apiCall).toHaveBeenCalledWith(
      "agents.sessions.rename",
      expect.objectContaining({
        channel_id: "D123",
        thread_ts: "1.2",
        title: "Agent title",
      })
    );
  });
});

// ============================================================================
// Assistant Thread Event Tests
// ============================================================================

describe("handleWebhook - assistant events", () => {
  const secret = "test-signing-secret";

  it("handles assistant_thread_started event", async () => {
    const state = createMockState();
    const chatInstance = {
      ...createMockChatInstance({ state }),
      processAssistantThreadStarted: vi.fn(),
    };
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "assistant_thread_started",
        event_ts: "1234567890.000000",
        assistant_thread: {
          user_id: "U_USER",
          channel_id: "C_ASSISTANT",
          thread_ts: "1234567890.111111",
          context: {
            channel_id: "C_CONTEXT",
            team_id: "T123",
          },
        },
      },
    });
    const request = createWebhookRequest(body, secret);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(chatInstance.processAssistantThreadStarted).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "slack:C_ASSISTANT:1234567890.111111",
        userId: "U_USER",
        channelId: "C_ASSISTANT",
        adapter,
      }),
      undefined
    );
  });

  it("handles assistant_thread_context_changed event", async () => {
    const state = createMockState();
    const chatInstance = {
      ...createMockChatInstance({ state }),
      processAssistantContextChanged: vi.fn(),
    };
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "assistant_thread_context_changed",
        event_ts: "1234567891.000000",
        assistant_thread: {
          user_id: "U_USER",
          channel_id: "C_ASSISTANT",
          thread_ts: "1234567890.111111",
          context: {
            channel_id: "C_NEW_CONTEXT",
            team_id: "T123",
          },
        },
      },
    });
    const request = createWebhookRequest(body, secret);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(chatInstance.processAssistantContextChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "slack:C_ASSISTANT:1234567890.111111",
        userId: "U_USER",
        context: expect.objectContaining({
          channelId: "C_NEW_CONTEXT",
        }),
      }),
      undefined
    );
  });

  it("aborts and activates an agent session when the user stops it", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    mockClientMethod(adapter, "apiCall", apiCall);
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "agent_session_stopped",
        user: "U_USER",
        channel: "D_AGENT",
        thread_ts: "1234567890.111111",
        streaming_message_ts: ["1234567891.222222", "1234567891.333333"],
        event_ts: "1234567892.333333",
      },
    });
    const tasks: Promise<unknown>[] = [];
    const response = await adapter.handleWebhook(
      createWebhookRequest(body, secret),
      { waitUntil: (task) => tasks.push(task) }
    );
    await Promise.all(tasks);

    const threadId = "slack:D_AGENT:1234567890.111111";
    expect(response.status).toBe(200);
    expect(chatInstance.abortTurn).toHaveBeenCalledWith(threadId);
    expect(apiCall).toHaveBeenCalledWith(
      "agents.sessions.setStatus",
      expect.objectContaining({
        channel_id: "D_AGENT",
        status: "active",
        thread_ts: "1234567890.111111",
      })
    );
    expect(chatInstance.processAgentSessionStopped).toHaveBeenCalledWith(
      expect.objectContaining({
        streamingMessageTs: ["1234567891.222222", "1234567891.333333"],
        threadId,
        userId: "U_USER",
      }),
      expect.any(Object)
    );
    expect(state.acquireLock).not.toHaveBeenCalled();
  });

  it("dispatches agent session title changes", async () => {
    const chatInstance = createMockChatInstance({
      state: createMockState(),
    });
    const adapter = createSlackAdapter({
      agentView: true,
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "agent_session_title_changed",
        user: "U_USER",
        channel: "D_AGENT",
        thread_ts: "1234567890.111111",
        title: "New title",
        event_ts: "1234567892.333333",
        team_id: "T123",
      },
    });
    const response = await adapter.handleWebhook(
      createWebhookRequest(body, secret)
    );

    expect(response.status).toBe(200);
    expect(chatInstance.processAgentSessionTitleChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        previousTitle: undefined,
        threadId: "slack:D_AGENT:1234567890.111111",
        title: "New title",
      }),
      undefined
    );
  });

  it("handles app_home_opened event", async () => {
    const state = createMockState();
    const chatInstance = {
      ...createMockChatInstance({ state }),
      processAppHomeOpened: vi.fn(),
    };
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "app_home_opened",
        user: "U_HOME_USER",
        channel: "D_HOME_CHAN",
        tab: "home",
        event_ts: "1234567892.000000",
      },
    });
    const request = createWebhookRequest(body, secret);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(chatInstance.processAppHomeOpened).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "U_HOME_USER",
        channelId: "D_HOME_CHAN",
        adapter,
      }),
      undefined
    );
  });

  it("handles member_joined_channel event", async () => {
    const state = createMockState();
    const chatInstance = {
      ...createMockChatInstance({ state }),
      processMemberJoinedChannel: vi.fn(),
    };
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "member_joined_channel",
        user: "U_JOINED_USER",
        channel: "C_TARGET_CHAN",
        inviter: "U_INVITER",
        event_ts: "1234567893.000000",
      },
    });
    const request = createWebhookRequest(body, secret);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(chatInstance.processMemberJoinedChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "U_JOINED_USER",
        channelId: "slack:C_TARGET_CHAN:",
        inviterId: "U_INVITER",
        adapter,
      }),
      undefined
    );
  });
});

// ============================================================================
// decodeEphemeralMessageId Edge Case Tests
// ============================================================================

describe("decodeEphemeralMessageId edge cases", () => {
  it("returns null for non-ephemeral message ID", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const result = (
      adapter as unknown as Record<string, unknown> & {
        decodeEphemeralMessageId: (id: string) => unknown;
      }
    ).decodeEphemeralMessageId("1234567890.123456");
    expect(result).toBeNull();
  });

  it("returns null for ephemeral ID with only 1 part after prefix", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const result = (
      adapter as unknown as Record<string, unknown> & {
        decodeEphemeralMessageId: (id: string) => unknown;
      }
    ).decodeEphemeralMessageId("ephemeral:");
    expect(result).toBeNull();
  });

  it("decodes a properly encoded ephemeral ID", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const data = JSON.stringify({
      responseUrl: "https://hooks.slack.com/respond",
      userId: "U123",
    });
    const encoded = `ephemeral:1234567890.123456:${btoa(data)}`;
    const decode = (
      adapter as unknown as Record<string, unknown> & {
        decodeEphemeralMessageId: (id: string) => unknown;
      }
    ).decodeEphemeralMessageId;
    const result = decode.call(adapter, encoded);
    expect(result).toEqual({
      messageTs: "1234567890.123456",
      responseUrl: "https://hooks.slack.com/respond",
      userId: "U123",
    });
  });

  it("rejects the legacy non-JSON responseUrl format", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const encoded = `ephemeral:1234567890.123456:${btoa("https://hooks.slack.com/respond")}`;
    const decode = (
      adapter as unknown as Record<string, unknown> & {
        decodeEphemeralMessageId: (id: string) => unknown;
      }
    ).decodeEphemeralMessageId;
    const result = decode.call(adapter, encoded);
    expect(result).toBeNull();
  });

  it.each([
    "http://hooks.slack.com/respond",
    "https://hooks.slack.com.attacker.example/respond",
    "https://user@hooks.slack.com/respond",
    "https://hooks.slack.com:444/respond",
    "https://attacker.example/respond",
  ])("rejects untrusted response_url %s", (responseUrl) => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const encoded = `ephemeral:1234567890.123456:${btoa(
      JSON.stringify({ responseUrl, userId: "U123" })
    )}`;
    const decode = (
      adapter as unknown as Record<string, unknown> & {
        decodeEphemeralMessageId: (id: string) => unknown;
      }
    ).decodeEphemeralMessageId;

    expect(decode.call(adapter, encoded)).toBeNull();
  });

  it("returns null for invalid base64", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const decode = (
      adapter as unknown as Record<string, unknown> & {
        decodeEphemeralMessageId: (id: string) => unknown;
      }
    ).decodeEphemeralMessageId;
    const result = decode.call(adapter, "ephemeral:1234:!!!invalid-base64!!!");
    expect(result).toBeNull();
  });
});

// ============================================================================
// editMessage via response_url Tests
// ============================================================================

describe("editMessage via response_url", () => {
  it("sends replace to response_url for ephemeral message", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const data = JSON.stringify({
      responseUrl: "https://hooks.slack.com/respond",
      userId: "U123",
    });
    const ephemeralId = `ephemeral:1234567890.123456:${btoa(data)}`;

    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response("ok", { status: 200 }));

    await adapter.editMessage("slack:C123:1234567890.000000", ephemeralId, {
      markdown:
        "**Updated** [text](https://example.com)\n\n| A | B |\n|---|---|\n| 1 | 2 |",
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://hooks.slack.com/respond",
      expect.objectContaining({ method: "POST" })
    );
    const callBody = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(callBody).toEqual(
      expect.objectContaining({
        replace_original: true,
        text: expect.stringContaining("*Updated* <https://example.com|text>"),
      })
    );
    expect(callBody.text).toContain("```");
    expect(callBody).not.toHaveProperty("markdown_text");
    fetchSpy.mockRestore();
  });

  it("rejects an untrusted encoded response_url before fetching", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const data = JSON.stringify({
      responseUrl: "https://attacker.example/respond",
      userId: "U123",
    });
    const ephemeralId = `ephemeral:1234567890.123456:${btoa(data)}`;
    const fetchSpy = vi.spyOn(global, "fetch");

    await expect(
      adapter.editMessage(
        "slack:C123:1234567890.000000",
        ephemeralId,
        "private message"
      )
    ).rejects.toThrow("Invalid Slack ephemeral message ID");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("defends the response_url fetch sink against untrusted callers", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const sendToResponseUrl = (
      adapter as unknown as {
        sendToResponseUrl: (
          url: string,
          action: "delete"
        ) => Promise<Record<string, unknown>>;
      }
    ).sendToResponseUrl;
    const fetchSpy = vi.spyOn(global, "fetch");

    await expect(
      sendToResponseUrl.call(
        adapter,
        "https://hooks.slack.com.attacker.example/respond",
        "delete"
      )
    ).rejects.toThrow("untrusted Slack response_url");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// ============================================================================
// deleteMessage via response_url Tests
// ============================================================================

describe("deleteMessage via response_url", () => {
  it("sends delete_original to response_url for ephemeral message", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    const data = JSON.stringify({
      responseUrl: "https://hooks.slack.com/respond",
      userId: "U123",
    });
    const ephemeralId = `ephemeral:1234567890.123456:${btoa(data)}`;

    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response("ok", { status: 200 }));

    await adapter.deleteMessage("slack:C123:1234567890.000000", ephemeralId);

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://hooks.slack.com/respond",
      expect.objectContaining({ method: "POST" })
    );
    const callBody = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(callBody.delete_original).toBe(true);
    fetchSpy.mockRestore();
  });
});

// ============================================================================
// isMessageFromSelf Tests
// ============================================================================

describe("isMessageFromSelf", () => {
  interface AdapterWithPrivates {
    _botId: string | undefined;
    _botUserId: string | undefined;
    isMessageFromSelf: (event: Record<string, unknown>) => boolean;
    requestContext: {
      run<T>(
        store: { token: string; botUserId?: string },
        callback: () => T
      ): T;
    };
  }

  it("matches by bot user ID", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    (adapter as unknown as AdapterWithPrivates)._botUserId = "U_BOT_123";
    const result = (
      adapter as unknown as AdapterWithPrivates
    ).isMessageFromSelf({ user: "U_BOT_123" });
    expect(result).toBe(true);
  });

  it("matches by bot profile user ID", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    (adapter as unknown as AdapterWithPrivates)._botUserId = "U_BOT_123";
    const result = (
      adapter as unknown as AdapterWithPrivates
    ).isMessageFromSelf({
      bot_id: "B_BOT_456",
      bot_profile: { user_id: "U_BOT_123" },
    });
    expect(result).toBe(true);
  });

  it("matches request bot user ID by bot profile", () => {
    const adapter = createSlackAdapter({
      signingSecret: "s",
      logger: mockLogger,
    }) as unknown as AdapterWithPrivates;
    const result = adapter.requestContext.run(
      { token: "xoxb-test", botUserId: "U_BOT_123" },
      () =>
        adapter.isMessageFromSelf({
          bot_id: "B_BOT_456",
          bot_profile: { user_id: "U_BOT_123" },
        })
    );
    expect(result).toBe(true);
  });

  it("matches by bot ID", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    (adapter as unknown as AdapterWithPrivates)._botId = "B_BOT_456";
    const result = (
      adapter as unknown as AdapterWithPrivates
    ).isMessageFromSelf({ bot_id: "B_BOT_456" });
    expect(result).toBe(true);
  });

  it("returns false for non-bot messages", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "s",
      logger: mockLogger,
    });
    (adapter as unknown as AdapterWithPrivates)._botUserId = "U_BOT_123";
    (adapter as unknown as AdapterWithPrivates)._botId = "B_BOT_456";
    const result = (
      adapter as unknown as AdapterWithPrivates
    ).isMessageFromSelf({ user: "U_OTHER" });
    expect(result).toBe(false);
  });
});

// ============================================================================
// Reverse User Lookup — @mention Resolution Tests
// ============================================================================

describe("reverse user lookup", () => {
  const secret = "test-signing-secret";

  interface MentionAdapter {
    chat: ChatInstance | null;
    resolveMessageMentions(
      message: AdapterPostableMessage,
      threadId: string
    ): Promise<AdapterPostableMessage>;
    resolveOutgoingMentions(text: string, threadId: string): Promise<string>;
  }

  function createAdapterWithState() {
    const state = createMockState();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    const chatInstance = createMockChatInstance({ state });
    (adapter as unknown as MentionAdapter).chat = chatInstance;
    return { adapter, state };
  }

  describe("reverse index storage in lookupUser", () => {
    it("stores reverse index when looking up a user", async () => {
      const { adapter, state } = createAdapterWithState();

      // Mock Slack API
      const mockClient = (
        adapter as unknown as { _client: { users: { info: unknown } } }
      )._client;
      mockClient.users.info = vi.fn().mockResolvedValue({
        user: {
          profile: { display_name: "dominik", real_name: "Dominik G" },
          real_name: "Dominik G",
          name: "dominik",
        },
      });

      await (
        adapter as unknown as {
          lookupUser(
            userId: string
          ): Promise<{ displayName: string; realName: string }>;
        }
      ).lookupUser("U_DOM_123");

      // Check reverse index was written
      const userIds = await state.getList("slack:user-by-name:dominik");
      expect(userIds).toContain("U_DOM_123");
    });
  });

  describe("resolveOutgoingMentions", () => {
    it("resolves unambiguous @mention to <@USER_ID>", async () => {
      const { adapter, state } = createAdapterWithState();

      // Seed reverse index: "dominik" → ["U_DOM_123"]
      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Hey @dominik, check this out",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Hey <@U_DOM_123>, check this out");
    });

    it("resolves names that contain dots and hyphens", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:jane.doe", "U_JANE_DOT");
      await state.appendToList("slack:user-by-name:jane-doe", "U_JANE_DASH");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Hi @jane.doe and @jane-doe.",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Hi <@U_JANE_DOT> and <@U_JANE_DASH>.");
    });

    it.each([
      "@jane.smith",
      "@jane-smith",
    ])("leaves %s as text when only the shorter name is known", async (mention) => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:jane", "U00000001");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        `Ask ${mention} about it`,
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe(`Ask ${mention} about it`);
    });

    it("handles case insensitivity", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Hey @Dominik!",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Hey <@U_DOM_123>!");
    });

    it("does not resolve @handles inside URLs", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:jkyang", "U_URL_123");
      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");
      await state.appendToList("slack:user-by-name:example", "U_EMAIL_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "See https://hackmd.io/@jkyang/abc, https://example.com/p?user=@jkyang, https://example.com/docs#@jkyang, hackmd.io/@jkyang/abc, <https://example.com/@jkyang|profile>, and user@example.com cc @dominik",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe(
        "See https://hackmd.io/@jkyang/abc, https://example.com/p?user=@jkyang, https://example.com/docs#@jkyang, hackmd.io/@jkyang/abc, <https://example.com/@jkyang|profile>, and user@example.com cc <@U_DOM_123>"
      );
    });

    it("deduplicates user IDs from reverse index", async () => {
      const { adapter, state } = createAdapterWithState();

      // Same user ID appended multiple times (from repeated lookups)
      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");
      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions("Hey @dominik", "slack:C123:1234567890.123456");

      expect(result).toBe("Hey <@U_DOM_123>");
    });

    it("leaves mention as plain text when no match found", async () => {
      const { adapter } = createAdapterWithState();

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Hey @unknown_user",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Hey @unknown_user");
    });

    it("skips already-resolved <@USER_ID> mentions", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Hey <@U_DOM_123> and @dominik",
        "slack:C123:1234567890.123456"
      );

      expect(result).toContain("<@U_DOM_123>");
      // The second @dominik should also be resolved
      expect(result).toBe("Hey <@U_DOM_123> and <@U_DOM_123>");
    });

    it("disambiguates using thread participants", async () => {
      const { adapter, state } = createAdapterWithState();
      const threadId = "slack:C123:1234567890.123456";

      // Two users named "alex"
      await state.appendToList("slack:user-by-name:alex", "U_ALEX_1");
      await state.appendToList("slack:user-by-name:alex", "U_ALEX_2");

      // Only U_ALEX_2 is a thread participant
      await state.appendToList(
        `slack:thread-participants:${threadId}`,
        "U_ALEX_2"
      );

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions("Hey @alex", threadId);

      expect(result).toBe("Hey <@U_ALEX_2>");
    });

    it("leaves ambiguous mentions as plain text when thread participants don't help", async () => {
      const { adapter, state } = createAdapterWithState();
      const threadId = "slack:C123:1234567890.123456";

      // Two users named "alex"
      await state.appendToList("slack:user-by-name:alex", "U_ALEX_1");
      await state.appendToList("slack:user-by-name:alex", "U_ALEX_2");

      // Both are thread participants
      await state.appendToList(
        `slack:thread-participants:${threadId}`,
        "U_ALEX_1"
      );
      await state.appendToList(
        `slack:thread-participants:${threadId}`,
        "U_ALEX_2"
      );

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions("Hey @alex", threadId);

      expect(result).toBe("Hey @alex");
    });

    it("resolves multiple different mentions in one message", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");
      await state.appendToList("slack:user-by-name:malte", "U_MAL_456");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "@dominik and @malte please review",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("<@U_DOM_123> and <@U_MAL_456> please review");
    });

    it("does nothing when chat is not initialized", async () => {
      const adapter = createSlackAdapter({
        botToken: "xoxb-test-token",
        signingSecret: secret,
        logger: mockLogger,
      });

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions("Hey @dominik", "slack:C123:1234567890.123456");

      expect(result).toBe("Hey @dominik");
    });

    it("skips mentions inside inline code (backticks)", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:vercel", "U_VER_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Use `@vercel/postgres` for the database",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Use `@vercel/postgres` for the database");
    });

    it("skips mentions inside code blocks (triple backticks)", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:vercel", "U_VER_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Install:\n```\nnpm install @vercel/postgres\n```",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Install:\n```\nnpm install @vercel/postgres\n```");
    });

    it("resolves mentions outside code but skips those inside", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");
      await state.appendToList("slack:user-by-name:vercel", "U_VER_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Hey @dominik, use `@vercel/postgres` for this",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Hey <@U_DOM_123>, use `@vercel/postgres` for this");
    });

    it("handles multiple inline code spans with mentions", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:neondatabase", "U_NEON_123");
      await state.appendToList("slack:user-by-name:vercel", "U_VER_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Use `@neondatabase/serverless` or `@vercel/postgres`",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe(
        "Use `@neondatabase/serverless` or `@vercel/postgres`"
      );
    });

    it("resolves the same name outside code while skipping it inside code", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:vercel", "U_VER_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Ping @vercel, but don't link `@vercel/postgres`",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe(
        "Ping <@U_VER_123>, but don't link `@vercel/postgres`"
      );
    });

    it("resolves a mention immediately following an inline code span", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Run `npm i` then ping @dominik",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Run `npm i` then ping <@U_DOM_123>");
    });

    it("resolves a mention immediately preceding an inline code span", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "@dominik try `npm i`",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("<@U_DOM_123> try `npm i`");
    });

    it("resolves mentions surrounding a multiline fenced code block", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");
      await state.appendToList("slack:user-by-name:george", "U_GEO_123");
      await state.appendToList("slack:user-by-name:vercel", "U_VER_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Hey @dominik:\n```bash\nnpm install @vercel/postgres\n```\ncc @george",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe(
        "Hey <@U_DOM_123>:\n```bash\nnpm install @vercel/postgres\n```\ncc <@U_GEO_123>"
      );
    });

    it("does not skip a mention after an unbalanced single backtick", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "Cost is `5 and @dominik should know",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Cost is `5 and <@U_DOM_123> should know");
    });

    it("skips a mention inside inline code at the start of the text", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:vercel", "U_VER_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveOutgoingMentions(
        "`@vercel/postgres` is the package",
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("`@vercel/postgres` is the package");
    });
  });

  describe("resolveMessageMentions", () => {
    it("resolves mentions in string messages", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveMessageMentions(
        "Hey @dominik" as AdapterPostableMessage,
        "slack:C123:1234567890.123456"
      );

      expect(result).toBe("Hey <@U_DOM_123>");
    });

    it("resolves mentions in raw messages", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveMessageMentions(
        { raw: "Hey @dominik" } as AdapterPostableMessage,
        "slack:C123:1234567890.123456"
      );

      expect(result).toEqual({ raw: "Hey <@U_DOM_123>" });
    });

    it("resolves mentions in markdown messages", async () => {
      const { adapter, state } = createAdapterWithState();

      await state.appendToList("slack:user-by-name:dominik", "U_DOM_123");

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveMessageMentions(
        { markdown: "Hey @dominik" } as AdapterPostableMessage,
        "slack:C123:1234567890.123456"
      );

      expect(result).toEqual({ markdown: "Hey <@U_DOM_123>" });
    });

    it("passes through AST messages unchanged", async () => {
      const { adapter } = createAdapterWithState();

      const astMessage = {
        ast: { type: "root", children: [] },
      } as AdapterPostableMessage;

      const result = await (
        adapter as unknown as MentionAdapter
      ).resolveMessageMentions(astMessage, "slack:C123:1234567890.123456");

      expect(result).toBe(astMessage);
    });
  });

  describe("thread participant tracking", () => {
    it("tracks thread participants on incoming messages", async () => {
      const { adapter, state } = createAdapterWithState();

      // Mock Slack API so lookupUser doesn't hit real API
      const mockClient = (
        adapter as unknown as { _client: { users: { info: unknown } } }
      )._client;
      mockClient.users.info = vi.fn().mockResolvedValue({
        user: {
          profile: { display_name: "sender", real_name: "Sender One" },
          real_name: "Sender One",
          name: "sender",
        },
      });

      const threadId = "slack:C123:1234567890.123456";
      const event = {
        type: "message",
        user: "U_SENDER_1",
        text: "Hello",
        ts: "1234567890.123456",
        channel: "C123",
        thread_ts: "1234567890.123456",
      };

      // Call parseSlackMessage directly
      await (
        adapter as unknown as {
          parseSlackMessage(
            event: Record<string, unknown>,
            threadId: string
          ): Promise<unknown>;
        }
      ).parseSlackMessage(event, threadId);

      // Allow participant tracking to complete
      await new Promise((resolve) => setTimeout(resolve, 10));

      const participants = await state.getList(
        `slack:thread-participants:${threadId}`
      );
      expect(participants).toContain("U_SENDER_1");
    });
  });

  describe("system-authored messages", () => {
    it("marks messages from USLACK as isSystem", async () => {
      const { adapter } = createAdapterWithState();

      mockClientMethod(
        adapter,
        "conversations.info",
        vi.fn().mockResolvedValue({
          ok: true,
          channel: { name: "archived-channel" },
        })
      );

      const mockClient = (
        adapter as unknown as { _client: { users: { info: unknown } } }
      )._client;
      mockClient.users.info = vi.fn().mockResolvedValue({
        user: {
          profile: { display_name: "Slackbot", real_name: "Slackbot" },
          real_name: "Slackbot",
          name: "slackbot",
        },
      });

      const event = {
        type: "message",
        user: "USLACK",
        channel_type: "im",
        text: "<@U123> archived the channel <#C123>",
        ts: "1234567890.123456",
        channel: "D123",
      };

      const message = (await (
        adapter as unknown as {
          parseSlackMessage(
            event: Record<string, unknown>,
            threadId: string
          ): Promise<{ author: Record<string, unknown> }>;
        }
      ).parseSlackMessage(event, "slack:D123:1234567890.123456")) as {
        author: Record<string, unknown>;
      };

      expect(message.author).toMatchObject({
        userId: "USLACK",
        isBot: false,
        isSystem: true,
        isMe: false,
      });
    });

    it("marks human-authored messages as not isSystem", async () => {
      const { adapter } = createAdapterWithState();

      const event = {
        type: "message",
        user: "U_HUMAN_1",
        username: "human",
        text: "Hello",
        ts: "1234567890.123456",
        channel: "C123",
      };

      const message = (await (
        adapter as unknown as {
          parseSlackMessage(
            event: Record<string, unknown>,
            threadId: string
          ): Promise<{ author: Record<string, unknown> }>;
        }
      ).parseSlackMessage(event, "slack:C123:1234567890.123456")) as {
        author: Record<string, unknown>;
      };

      expect(message.author).toMatchObject({
        userId: "U_HUMAN_1",
        isBot: false,
        isSystem: false,
        isMe: false,
      });
    });
  });

  describe("incoming author email", () => {
    interface ParsingAdapter {
      parseSlackMessage(
        event: Record<string, unknown>,
        threadId: string
      ): Promise<{ author: Record<string, unknown> }>;
    }

    const humanEvent = {
      type: "message",
      user: "U_HUMAN_1",
      text: "Hello",
      ts: "1234567890.123456",
      channel: "C123",
    };

    it("hydrates author email from users.info", async () => {
      const { adapter } = createAdapterWithState();
      const mockClient = (
        adapter as unknown as { _client: { users: { info: unknown } } }
      )._client;
      mockClient.users.info = vi.fn().mockResolvedValue({
        user: {
          profile: {
            display_name: "Alice",
            real_name: "Alice Example",
            email: "alice@example.com",
          },
          real_name: "Alice Example",
          name: "alice",
        },
      });

      const message = await (
        adapter as unknown as ParsingAdapter
      ).parseSlackMessage(humanEvent, "slack:C123:1234567890.123456");

      expect(message.author.email).toBe("alice@example.com");
    });

    it("leaves email undefined when the profile has none", async () => {
      const { adapter } = createAdapterWithState();
      const mockClient = (
        adapter as unknown as { _client: { users: { info: unknown } } }
      )._client;
      mockClient.users.info = vi.fn().mockResolvedValue({
        user: {
          profile: { display_name: "Alice", real_name: "Alice Example" },
          real_name: "Alice Example",
          name: "alice",
        },
      });

      const message = await (
        adapter as unknown as ParsingAdapter
      ).parseSlackMessage(humanEvent, "slack:C123:1234567890.123456");

      expect(message.author.email).toBeUndefined();
    });

    it("leaves email undefined when the user lookup is skipped", async () => {
      const { adapter } = createAdapterWithState();
      const mockClient = (
        adapter as unknown as { _client: { users: { info: unknown } } }
      )._client;
      const usersInfoMock = vi.fn();
      mockClient.users.info = usersInfoMock;

      const message = await (
        adapter as unknown as ParsingAdapter
      ).parseSlackMessage(
        { ...humanEvent, username: "webhook-bot", user: undefined },
        "slack:C123:1234567890.123456"
      );

      expect(usersInfoMock).not.toHaveBeenCalled();
      expect(message.author.email).toBeUndefined();
    });

    it("serves email from the user cache without a second users.info call", async () => {
      const { adapter } = createAdapterWithState();
      const mockClient = (
        adapter as unknown as { _client: { users: { info: unknown } } }
      )._client;
      const usersInfoMock = vi.fn().mockResolvedValue({
        user: {
          profile: {
            display_name: "Alice",
            real_name: "Alice Example",
            email: "alice@example.com",
          },
          real_name: "Alice Example",
          name: "alice",
        },
      });
      mockClient.users.info = usersInfoMock;

      const parsingAdapter = adapter as unknown as ParsingAdapter;
      await parsingAdapter.parseSlackMessage(
        humanEvent,
        "slack:C123:1234567890.123456"
      );
      const second = await parsingAdapter.parseSlackMessage(
        humanEvent,
        "slack:C123:1234567890.123456"
      );

      expect(usersInfoMock).toHaveBeenCalledOnce();
      expect(second.author.email).toBe("alice@example.com");
    });
  });

  describe("user_change event", () => {
    it("invalidates user cache on profile change", async () => {
      const state = createMockState();
      const adapter = createSlackAdapter({
        botToken: "xoxb-test-token",
        signingSecret: secret,
        logger: mockLogger,
      });
      mockClientMethod(
        adapter,
        "auth.test",
        vi.fn().mockResolvedValue({
          ok: true,
          user_id: "U_BOT",
          user: "bot",
          bot_id: "B_BOT",
        })
      );
      await adapter.initialize(createMockChatInstance({ state }));

      // Seed user cache
      await state.set(
        "slack:user:U_DOM_123",
        { displayName: "dominik", realName: "Dominik G" },
        8 * 24 * 60 * 60 * 1000
      );

      const body = JSON.stringify({
        type: "event_callback",
        event: {
          type: "user_change",
          event_ts: "1234567890.123456",
          user: {
            id: "U_DOM_123",
            name: "dominik",
            real_name: "Dominik New",
            profile: {
              display_name: "dom_new",
              real_name: "Dominik New",
            },
          },
        },
      });
      const request = createWebhookRequest(body, secret);
      const response = await adapter.handleWebhook(request);

      expect(response.status).toBe(200);

      await new Promise((resolve) => setTimeout(resolve, 50));

      const cached = await state.get("slack:user:U_DOM_123");
      expect(cached).toBeNull();
    });
  });

  describe("rehydrateAttachment", () => {
    it("should resolve token from installation when teamId is present", async () => {
      const state = createMockState();
      const adapter = new TransportSlackAdapter({
        signingSecret: secret,
        clientId: "client-id",
        clientSecret: "client-secret",
        logger: mockLogger,
      });
      await adapter.initialize(createMockChatInstance({ state }));

      await adapter.setInstallation("T_MULTI_1", {
        botToken: "xoxb-multi-workspace-token",
        botUserId: "U_BOT_MULTI",
      });

      const rehydrated = adapter.rehydrateAttachment({
        type: "image",
        url: "https://files.slack.com/img.png",
        fetchMetadata: {
          slackHosted: "true",
          url: "https://files.slack.com/img.png",
          teamId: "T_MULTI_1",
        },
      });

      expect(await rehydrated.fetchData?.()).toEqual(Buffer.from("file-bytes"));
      expect(adapter.fileTransport).toHaveBeenCalledExactlyOnceWith(
        new URL("https://files.slack.com/img.png"),
        expect.any(AbortSignal),
        expect.objectContaining({
          authorization: "Bearer xoxb-multi-workspace-token",
        })
      );
    });

    it("should fall back to getToken when no teamId in fetchMetadata", async () => {
      const adapter = new TransportSlackAdapter({
        signingSecret: secret,
        botToken: "xoxb-single",
        logger: mockLogger,
      });

      const rehydrated = adapter.rehydrateAttachment({
        type: "image",
        url: "https://files.slack.com/img.png",
        fetchMetadata: {
          slackHosted: "true",
          url: "https://files.slack.com/img.png",
        },
      });

      expect(await rehydrated.fetchData?.()).toEqual(Buffer.from("file-bytes"));
      expect(adapter.fileTransport).toHaveBeenCalledExactlyOnceWith(
        new URL("https://files.slack.com/img.png"),
        expect.any(AbortSignal),
        expect.objectContaining({ authorization: "Bearer xoxb-single" })
      );
    });

    it("should return attachment unchanged when no url", () => {
      const adapter = createSlackAdapter({
        signingSecret: secret,
        botToken: "xoxb-test",
        logger: mockLogger,
      });

      const attachment = { type: "file" as const, name: "test.bin" };
      const rehydrated = adapter.rehydrateAttachment(attachment);

      expect(rehydrated.fetchData).toBeUndefined();
      expect(rehydrated).toBe(attachment);
    });
  });
});

// ============================================================================
// Socket Mode Tests
// ============================================================================

describe("socket mode - factory validation", () => {
  it("throws without appToken in socket mode", () => {
    expect(() =>
      createSlackAdapter({
        mode: "socket",
        botToken: "xoxb-test-token",
        logger: mockLogger,
      })
    ).toThrow(ValidationError);
  });

  it("creates adapter with appToken in socket mode", () => {
    const adapter = createSlackAdapter({
      mode: "socket",
      appToken: "xapp-test-token",
      botToken: "xoxb-test-token",
      logger: mockLogger,
    });
    expect(adapter).toBeInstanceOf(SlackAdapter);
    expect(adapter.isSocketMode).toBe(true);
  });

  it("does not require signingSecret in socket mode", () => {
    const adapter = createSlackAdapter({
      mode: "socket",
      appToken: "xapp-test-token",
      botToken: "xoxb-test-token",
      logger: mockLogger,
    });
    expect(adapter).toBeInstanceOf(SlackAdapter);
  });

  it("rejects multi-workspace config in socket mode", () => {
    expect(() =>
      createSlackAdapter({
        mode: "socket",
        appToken: "xapp-test-token",
        botToken: "xoxb-test-token",
        clientId: "client-id",
        clientSecret: "client-secret",
        logger: mockLogger,
      })
    ).toThrow(ValidationError);
  });

  it("isSocketMode returns false for webhook mode", () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    expect(adapter.isSocketMode).toBe(false);
  });
});

describe("socket mode - handleWebhook", () => {
  it("returns 405 in socket mode", async () => {
    const adapter = createSlackAdapter({
      mode: "socket",
      appToken: "xapp-test-token",
      botToken: "xoxb-test-token",
      logger: mockLogger,
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      body: "{}",
    });
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(405);
  });
});

describe("socket mode - initialize", () => {
  it("creates SocketModeClient and starts on initialize", async () => {
    const { SocketModeClient: MockedClient } = await import(
      "@slack/socket-mode"
    );

    mockSocketStart.mockClear();
    mockSocketOn.mockClear();

    const state = createMockState();
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      mode: "socket",
      appToken: "xapp-test-token",
      botToken: "xoxb-test-token",
      logger: mockLogger,
    });

    await adapter.initialize(createMockChatInstance({ state }));

    expect(
      (MockedClient as unknown as { lastOpts: Record<string, unknown> })
        .lastOpts
    ).toEqual({
      appToken: "xapp-test-token",
    });
    expect(mockSocketOn).toHaveBeenCalledWith(
      "slack_event",
      expect.any(Function)
    );
    expect(mockSocketStart).toHaveBeenCalled();
  });
});

type SlackEventHandler = (args: {
  ack: (response?: Record<string, unknown>) => Promise<void>;
  body: Record<string, unknown>;
  type: string;
  retry_num?: number;
  retry_reason?: string;
}) => Promise<void>;

interface SlashCommandInternals {
  runSlashCommand(
    params: URLSearchParams,
    options?: unknown
  ): Promise<Response>;
}

const SOCKET_ACK_ERROR_MESSAGE =
  "Failed to send a WebSocket message as the client is not ready";
const SOCKET_ACK_FAILURE_LOG = "Failed to acknowledge socket mode event";
const SOCKET_HANDLER_FAILURE_LOG = "Error handling socket mode event";

const SOCKET_MESSAGE_BODY = {
  event: {
    type: "message",
    channel: "C123",
    ts: "1234567890.123456",
    text: "hello from socket",
    user: "U_USER",
  },
};

const SOCKET_SLASH_COMMAND_BODY = {
  command: "/test",
  text: "arg1",
  user_id: "U_USER",
  channel_id: "C123",
};

const SOCKET_VIEW_SUBMISSION_BODY = {
  type: "view_submission",
  trigger_id: "trigger123",
  user: { id: "U_USER", username: "testuser", name: "Test User" },
  view: {
    id: "V123",
    callback_id: "feedback_form",
    state: { values: {} },
  },
};

const MODAL_ERRORS_RESPONSE = {
  action: "errors",
  errors: { name: "Required" },
} as const;

const SLACK_MODAL_ERRORS_BODY = {
  response_action: "errors",
  errors: { name: "Required" },
};

// SocketModeClient mocks are shared, so the latest registration belongs to
// the client created most recently.
function latestSlackEventHandler(): SlackEventHandler {
  const handler = mockSocketOn.mock.calls
    .filter((call: unknown[]) => call[0] === "slack_event")
    .at(-1)?.[1];
  if (typeof handler !== "function") {
    throw new Error("No slack_event listener registered");
  }
  return handler as SlackEventHandler;
}

// Every error log on the logger, with the logged error compared by identity.
function errorLogs(logger: Logger, expectedError: unknown) {
  return vi.mocked(logger.error).mock.calls.map(([message, context]) => {
    const { error, ...rest } = context as { error?: unknown };
    return { message, ...rest, sameError: error === expectedError };
  });
}

async function createSocketAdapter(logger: Logger = mockLogger) {
  mockSocketStart.mockClear();
  mockSocketOn.mockClear();
  mockSocketDisconnect.mockClear();

  const state = createMockState();
  const chatInstance = createMockChatInstance({ state, logger });
  const adapter = createSlackAdapter({
    botUserId: "U_BOT",
    mode: "socket",
    appToken: "xapp-test-token",
    botToken: "xoxb-test-token",
    logger,
  });

  await adapter.initialize(chatInstance);

  return {
    adapter,
    chatInstance,
    slackEventHandler: latestSlackEventHandler(),
  };
}

async function startTransientSocketListener(config: {
  fetch?: typeof fetch;
  logger: Logger;
  webhookUrl?: string;
}) {
  mockSocketOn.mockClear();

  const state = createMockState();
  const chatInstance = createMockChatInstance({ state, logger: config.logger });
  const adapter = createSlackAdapter({
    botUserId: "U_BOT",
    botToken: "xoxb-test-token",
    signingSecret: "test-signing-secret",
    appToken: "xapp-test-token",
    socketForwardingSecret: "test-forwarding-secret",
    fetch: config.fetch,
    logger: config.logger,
  });
  await adapter.initialize(chatInstance);

  const abortController = new AbortController();
  const waitUntil = vi.fn();
  onTestFinished(async () => {
    abortController.abort();
    await waitUntil.mock.calls[0]?.[0];
  });
  await adapter.startSocketModeListener(
    { waitUntil },
    60_000,
    abortController.signal,
    config.webhookUrl
  );

  return {
    adapter,
    chatInstance,
    slackEventHandler: latestSlackEventHandler(),
    waitUntil,
  };
}

describe("socket mode - routeSocketEvent", () => {
  it("processes an events_api event after a successful ack", async () => {
    const logger = createMockLogger();
    const { chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    const ack = vi.fn().mockResolvedValue(undefined);

    await slackEventHandler({
      ack,
      type: "events_api",
      body: SOCKET_MESSAGE_BODY,
    });

    expect(ack).toHaveBeenCalledTimes(1);
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("logs an events_api ack failure without processing the event", async () => {
    const logger = createMockLogger();
    const { chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    const error = new Error(SOCKET_ACK_ERROR_MESSAGE);
    const ack = vi.fn().mockRejectedValue(error);

    await expect(
      slackEventHandler({ ack, type: "events_api", body: SOCKET_MESSAGE_BODY })
    ).resolves.toBeUndefined();

    expect(ack).toHaveBeenCalledTimes(1);
    expect(errorLogs(logger, error)).toEqual([
      { message: SOCKET_ACK_FAILURE_LOG, type: "events_api", sameError: true },
    ]);
    expect(chatInstance.processMessage).not.toHaveBeenCalled();
  });

  it("runs a slash command after a successful ack", async () => {
    const logger = createMockLogger();
    const { adapter, chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );
    const runSlashCommand = vi.spyOn(
      adapter as unknown as SlashCommandInternals,
      "runSlashCommand"
    );
    onTestFinished(() => runSlashCommand.mockRestore());
    const ack = vi.fn().mockResolvedValue(undefined);

    await slackEventHandler({
      ack,
      type: "slash_commands",
      body: SOCKET_SLASH_COMMAND_BODY,
    });

    expect(ack).toHaveBeenCalledTimes(1);
    expect(runSlashCommand).toHaveBeenCalledTimes(1);
    await runSlashCommand.mock.results[0]?.value;
    expect(chatInstance.processSlashCommand).toHaveBeenCalledTimes(1);
    expect(chatInstance.processSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({ command: "/test", text: "arg1" }),
      undefined
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("logs a slash command ack failure without running the command", async () => {
    const logger = createMockLogger();
    const { adapter, chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    const runSlashCommand = vi.spyOn(
      adapter as unknown as SlashCommandInternals,
      "runSlashCommand"
    );
    onTestFinished(() => runSlashCommand.mockRestore());
    const error = new Error(SOCKET_ACK_ERROR_MESSAGE);
    const ack = vi.fn().mockRejectedValue(error);

    await expect(
      slackEventHandler({
        ack,
        type: "slash_commands",
        body: SOCKET_SLASH_COMMAND_BODY,
      })
    ).resolves.toBeUndefined();

    expect(ack).toHaveBeenCalledTimes(1);
    expect(errorLogs(logger, error)).toEqual([
      {
        message: SOCKET_ACK_FAILURE_LOG,
        type: "slash_commands",
        sameError: true,
      },
    ]);
    expect(runSlashCommand).not.toHaveBeenCalled();
    expect(chatInstance.processSlashCommand).not.toHaveBeenCalled();
  });

  it("dispatches interactive payloads to processAction", async () => {
    const { chatInstance, slackEventHandler } = await createSocketAdapter();

    await slackEventHandler({
      ack: vi.fn().mockResolvedValue(undefined),
      type: "interactive",
      body: {
        type: "block_actions",
        actions: [
          {
            type: "button",
            action_id: "test_action",
            value: "clicked",
          },
        ],
        channel: { id: "C123", name: "test" },
        container: {
          type: "message",
          message_ts: "1234567890.123456",
          channel_id: "C123",
        },
        message: { ts: "1234567890.123456" },
        trigger_id: "trigger123",
        user: { id: "U_USER", username: "testuser" },
      },
    });

    expect(chatInstance).toHaveDispatched("processAction");
  });

  it("acks interactive block_actions without a response body", async () => {
    const logger = createMockLogger();
    const { chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    const ack = vi.fn().mockResolvedValue(undefined);

    await slackEventHandler({
      ack,
      type: "interactive",
      body: {
        type: "block_actions",
        actions: [{ type: "button", action_id: "test", value: "v" }],
        channel: { id: "C123", name: "test" },
        container: { type: "message", message_ts: "1.1", channel_id: "C123" },
        message: { ts: "1.1" },
        trigger_id: "t123",
        user: { id: "U1", username: "u" },
      },
    });

    expect(chatInstance.processAction).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack.mock.calls[0]?.[0]).toBeUndefined();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("acks an interactive view_submission with the handler's response body", async () => {
    const logger = createMockLogger();
    const { chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    const processModalSubmit = vi.fn().mockResolvedValue(MODAL_ERRORS_RESPONSE);
    chatInstance.processModalSubmit = processModalSubmit;
    const ack = vi.fn().mockResolvedValue(undefined);

    await slackEventHandler({
      ack,
      type: "interactive",
      body: SOCKET_VIEW_SUBMISSION_BODY,
    });

    expect(processModalSubmit).toHaveBeenCalledTimes(1);
    expect(ack.mock.calls).toEqual([[SLACK_MODAL_ERRORS_BODY]]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("logs an interactive handler failure without acking", async () => {
    const logger = createMockLogger();
    const { chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    const error = new Error("modal handler failed");
    const processModalSubmit = vi.fn().mockRejectedValue(error);
    chatInstance.processModalSubmit = processModalSubmit;
    const ack = vi.fn().mockResolvedValue(undefined);

    await expect(
      slackEventHandler({
        ack,
        type: "interactive",
        body: SOCKET_VIEW_SUBMISSION_BODY,
      })
    ).resolves.toBeUndefined();

    expect(processModalSubmit).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
    expect(errorLogs(logger, error)).toEqual([
      {
        message: SOCKET_HANDLER_FAILURE_LOG,
        type: "interactive",
        sameError: true,
      },
    ]);
  });

  it("logs an interactive ack failure after the handler has run", async () => {
    const logger = createMockLogger();
    const { chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    const processModalSubmit = vi.fn().mockResolvedValue(MODAL_ERRORS_RESPONSE);
    chatInstance.processModalSubmit = processModalSubmit;
    const error = new Error(SOCKET_ACK_ERROR_MESSAGE);
    const ack = vi.fn().mockRejectedValue(error);

    await expect(
      slackEventHandler({
        ack,
        type: "interactive",
        body: SOCKET_VIEW_SUBMISSION_BODY,
      })
    ).resolves.toBeUndefined();

    expect(processModalSubmit).toHaveBeenCalledTimes(1);
    expect(ack.mock.calls).toEqual([[SLACK_MODAL_ERRORS_BODY]]);
    expect(errorLogs(logger, error)).toEqual([
      { message: SOCKET_ACK_FAILURE_LOG, type: "interactive", sameError: true },
    ]);
  });

  it("processes retries like first deliveries (dedupe drops true duplicates)", async () => {
    const { chatInstance, slackEventHandler } = await createSocketAdapter();
    const ack = vi.fn().mockResolvedValue(undefined);

    await slackEventHandler({
      ack,
      type: "events_api",
      body: {
        event: {
          type: "message",
          channel: "C123",
          ts: "1234567890.123456",
          text: "retried",
          user: "U_USER",
        },
      },
      retry_num: 1,
      retry_reason: "timeout",
    });

    // A retry may be the ONLY delivery the app ever sees (e.g. the original
    // was sent while no socket was connected during a restart), so it must be
    // routed normally; Chat.processMessage dedupes by message id when the
    // original WAS handled.
    expect(ack).toHaveBeenCalled();
    expect(chatInstance).toHaveDispatched("processMessage");
  });

  it("acks events_api before processing", async () => {
    const { slackEventHandler } = await createSocketAdapter();
    const ack = vi.fn().mockResolvedValue(undefined);

    await slackEventHandler({
      ack,
      type: "events_api",
      body: {
        event: {
          type: "message",
          channel: "C123",
          ts: "1234567890.123456",
          text: "test",
          user: "U_USER",
        },
      },
    });

    expect(ack).toHaveBeenCalledWith();
  });

  it("logs unhandled event types", async () => {
    const { slackEventHandler } = await createSocketAdapter();

    await slackEventHandler({
      ack: vi.fn().mockResolvedValue(undefined),
      type: "hello",
      body: {},
    });

    expect(mockLogger.debug).toHaveBeenCalledWith(
      "Unhandled socket mode event type",
      { type: "hello" }
    );
  });
});

describe("socket mode - disconnect", () => {
  it("calls socketClient.disconnect()", async () => {
    mockSocketStart.mockClear();
    mockSocketOn.mockClear();
    mockSocketDisconnect.mockClear();

    const state = createMockState();
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      mode: "socket",
      appToken: "xapp-test-token",
      botToken: "xoxb-test-token",
      logger: mockLogger,
    });

    await adapter.initialize(createMockChatInstance({ state }));
    await adapter.disconnect();

    expect(mockSocketDisconnect).toHaveBeenCalled();
  });

  it("ignores socket events delivered while disconnecting and resumes after reconnecting", async () => {
    const logger = createMockLogger();
    const { adapter, chatInstance, slackEventHandler } =
      await createSocketAdapter(logger);
    const deliver = async (handler: SlackEventHandler) => {
      const ack = vi.fn().mockResolvedValue(undefined);
      await handler({ ack, type: "events_api", body: SOCKET_MESSAGE_BODY });
      return ack;
    };

    const ackBefore = await deliver(slackEventHandler);
    expect(ackBefore).toHaveBeenCalledTimes(1);
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(1);

    let ackDuring: ReturnType<typeof vi.fn> | undefined;
    mockSocketDisconnect.mockImplementationOnce(async () => {
      ackDuring = await deliver(slackEventHandler);
    });
    try {
      await adapter.disconnect();
    } finally {
      mockSocketDisconnect.mockReset();
      mockSocketDisconnect.mockResolvedValue(undefined);
    }

    expect(ackDuring).toBeDefined();
    expect(ackDuring).not.toHaveBeenCalled();
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();

    const ackLate = await deliver(slackEventHandler);
    expect(ackLate).not.toHaveBeenCalled();
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(1);

    await adapter.initialize(chatInstance);
    const ackAfter = await deliver(latestSlackEventHandler());
    expect(ackAfter).toHaveBeenCalledTimes(1);
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("is a no-op when not connected", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });

    // Should not throw
    await adapter.disconnect();
  });
});

// ============================================================================
// Socket Mode Forwarding Tests
// ============================================================================

describe("socket mode forwarding - handleWebhook", () => {
  const secret = "test-signing-secret";
  const appToken = "xapp-forwarding-token";

  it("accepts forwarded event with valid appToken", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "socket_event",
      eventType: "events_api",
      body: {
        event: {
          type: "message",
          user: "U123",
          channel: "C456",
          text: "forwarded message",
          ts: "1234567890.123456",
        },
      },
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": appToken,
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(chatInstance).toHaveDispatched("processMessage");
  });

  it("rejects forwarded event with invalid token", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      logger: mockLogger,
    });

    const body = JSON.stringify({
      type: "socket_event",
      eventType: "events_api",
      body: {},
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": "wrong-token",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("rejects forwarded event when no appToken configured", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    const body = JSON.stringify({
      type: "socket_event",
      eventType: "events_api",
      body: {},
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": "any-token",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("accepts forwarded event with dedicated socketForwardingSecret", async () => {
    const forwardingSecret = "my-forwarding-secret";
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      socketForwardingSecret: forwardingSecret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "socket_event",
      eventType: "events_api",
      body: {
        event: {
          type: "message",
          user: "U123",
          channel: "C456",
          text: "forwarded with dedicated secret",
          ts: "1234567890.123456",
        },
      },
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": forwardingSecret,
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
  });

  it("rejects forwarded event with token of correct length but wrong content (timing-safe)", async () => {
    // Regression: previously used `!==` string equality which short-circuits on
    // first byte mismatch, leaking secret bytes via response timing. Now uses
    // timingSafeEqual on equal-length Buffers.
    const forwardingSecret = "abcdef0123456789";
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      socketForwardingSecret: forwardingSecret,
      logger: mockLogger,
    });

    // Same length as the secret, but every byte different.
    const wrongSameLength = "0000000000000000";
    expect(wrongSameLength.length).toBe(forwardingSecret.length);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": wrongSameLength,
      },
      body: JSON.stringify({
        type: "socket_event",
        eventType: "events_api",
        body: {},
        timestamp: Date.now(),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("rejects forwarded event when supplied token has different length than secret", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      socketForwardingSecret: "abcdef0123456789",
      logger: mockLogger,
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": "short",
      },
      body: JSON.stringify({
        type: "socket_event",
        eventType: "events_api",
        body: {},
        timestamp: Date.now(),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("rejects forwarded event with appToken when socketForwardingSecret is set", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      socketForwardingSecret: "my-forwarding-secret",
      logger: mockLogger,
    });

    const body = JSON.stringify({
      type: "socket_event",
      eventType: "events_api",
      body: {},
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": appToken,
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("bypasses signature verification for forwarded events", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "socket_event",
      eventType: "events_api",
      body: {
        event: {
          type: "message",
          user: "U123",
          channel: "C456",
          text: "no sig needed",
          ts: "1234567890.123456",
        },
      },
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": appToken,
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
  });

  it("passes options through to handlers for forwarded events", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    const waitUntil = vi.fn();
    const body = JSON.stringify({
      type: "socket_event",
      eventType: "events_api",
      body: {
        event: {
          type: "message",
          user: "U123",
          channel: "C456",
          text: "with options",
          ts: "1234567890.123456",
        },
      },
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": appToken,
      },
      body,
    });

    const response = await adapter.handleWebhook(request, { waitUntil });
    expect(response.status).toBe(200);
    // processMessage receives the options
    expect(chatInstance.processMessage).toHaveBeenCalledWith(
      adapter,
      expect.any(String),
      expect.any(Function),
      { waitUntil }
    );
  });

  async function createForwardingTarget() {
    const logger = createMockLogger();
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state, logger });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken,
      logger,
    });
    await adapter.initialize(chatInstance);
    return { adapter, chatInstance, logger };
  }

  function forwardedRequest(body: string): Request {
    return new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": appToken,
      },
      body,
    });
  }

  const forwardedViewSubmission = JSON.stringify({
    type: "socket_event",
    eventType: "interactive",
    body: SOCKET_VIEW_SUBMISSION_BODY,
    timestamp: 1,
  });

  it("returns 400 Invalid JSON for a forwarded body that is not JSON", async () => {
    const { adapter, logger } = await createForwardingTarget();

    const response = await adapter.handleWebhook(forwardedRequest("{not json"));

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid JSON");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ["JSON null", null],
    ["a JSON number", 42],
    ["a missing body", { type: "socket_event", eventType: "events_api" }],
    [
      "a null body",
      { type: "socket_event", eventType: "events_api", body: null },
    ],
    [
      "a string body",
      { type: "socket_event", eventType: "events_api", body: "text" },
    ],
    [
      "a missing eventType",
      { type: "socket_event", body: SOCKET_MESSAGE_BODY },
    ],
    [
      "a non-string eventType",
      { type: "socket_event", eventType: 1, body: SOCKET_MESSAGE_BODY },
    ],
  ])("returns 400 Invalid socket event for %s", async (_name, event) => {
    const { adapter, chatInstance, logger } = await createForwardingTarget();

    const response = await adapter.handleWebhook(
      forwardedRequest(JSON.stringify(event))
    );

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid socket event");
    expect(chatInstance.processMessage).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("returns 200 ok after routing a well-formed forwarded event", async () => {
    const { adapter, chatInstance, logger } = await createForwardingTarget();

    const response = await adapter.handleWebhook(
      forwardedRequest(
        JSON.stringify({
          type: "socket_event",
          eventType: "events_api",
          body: SOCKET_MESSAGE_BODY,
        })
      )
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("returns 200 ok after routing a forwarded view_submission", async () => {
    const { adapter, chatInstance, logger } = await createForwardingTarget();
    const processModalSubmit = vi.fn().mockResolvedValue(MODAL_ERRORS_RESPONSE);
    chatInstance.processModalSubmit = processModalSubmit;

    const response = await adapter.handleWebhook(
      forwardedRequest(forwardedViewSubmission)
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(processModalSubmit).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("returns 500 and logs when routing a forwarded event fails", async () => {
    const { adapter, chatInstance, logger } = await createForwardingTarget();
    const error = new Error("modal handler failed");
    const processModalSubmit = vi.fn().mockRejectedValue(error);
    chatInstance.processModalSubmit = processModalSubmit;

    const response = await adapter.handleWebhook(
      forwardedRequest(forwardedViewSubmission)
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Failed to route socket event");
    expect(processModalSubmit).toHaveBeenCalledTimes(1);
    expect(errorLogs(logger, error)).toEqual([
      {
        message: "Error routing forwarded socket event",
        type: "interactive",
        sameError: true,
      },
    ]);
  });
});

describe("startSocketModeListener", () => {
  const secret = "test-signing-secret";

  it("returns 200 with valid config", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken: "xapp-test-token",
      logger: mockLogger,
    });

    const waitUntil = vi.fn();
    const response = await adapter.startSocketModeListener({ waitUntil }, 1000);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("listening");
    expect(waitUntil).toHaveBeenCalled();
  });

  it("returns 500 without appToken", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });

    const response = await adapter.startSocketModeListener(
      { waitUntil: vi.fn() },
      1000
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toContain("appToken");
  });

  it("returns 500 without waitUntil", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      appToken: "xapp-test-token",
      logger: mockLogger,
    });

    const response = await adapter.startSocketModeListener({}, 1000);

    expect(response.status).toBe(500);
    expect(await response.text()).toContain("waitUntil");
  });

  const webhookUrl = "https://example.com/api/webhooks/slack";

  it("forwards an acked listener event to the webhook URL", async () => {
    const logger = createMockLogger();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("ok"));
    const { chatInstance, slackEventHandler } =
      await startTransientSocketListener({
        fetch: fetchMock,
        logger,
        webhookUrl,
      });
    const ack = vi.fn().mockResolvedValue(undefined);

    await slackEventHandler({
      ack,
      type: "events_api",
      body: SOCKET_MESSAGE_BODY,
      retry_num: 1,
      retry_reason: "timeout",
    });

    expect(ack).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(webhookUrl);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      "Content-Type": "application/json",
      "x-slack-socket-token": "test-forwarding-secret",
    });
    expect(JSON.parse(init?.body as string)).toEqual({
      type: "socket_event",
      eventType: "events_api",
      body: SOCKET_MESSAGE_BODY,
      retryNum: 1,
      timestamp: expect.any(Number),
    });
    expect(chatInstance.processMessage).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("does not forward a listener event whose ack fails", async () => {
    const logger = createMockLogger();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("ok"));
    const { slackEventHandler } = await startTransientSocketListener({
      fetch: fetchMock,
      logger,
      webhookUrl,
    });
    const error = new Error(SOCKET_ACK_ERROR_MESSAGE);
    const ack = vi.fn().mockRejectedValue(error);

    await expect(
      slackEventHandler({ ack, type: "events_api", body: SOCKET_MESSAGE_BODY })
    ).resolves.toBeUndefined();

    expect(ack).toHaveBeenCalledTimes(1);
    expect(errorLogs(logger, error)).toEqual([
      { message: SOCKET_ACK_FAILURE_LOG, type: "events_api", sameError: true },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("processes an acked listener event directly without a webhook URL", async () => {
    const logger = createMockLogger();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("ok"));
    const { chatInstance, slackEventHandler } =
      await startTransientSocketListener({ fetch: fetchMock, logger });
    const ack = vi.fn().mockResolvedValue(undefined);

    await slackEventHandler({
      ack,
      type: "events_api",
      body: SOCKET_MESSAGE_BODY,
    });

    expect(ack).toHaveBeenCalledTimes(1);
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("does not process a listener event directly when its ack fails", async () => {
    const logger = createMockLogger();
    const { chatInstance, slackEventHandler } =
      await startTransientSocketListener({ logger });
    const error = new Error(SOCKET_ACK_ERROR_MESSAGE);
    const ack = vi.fn().mockRejectedValue(error);

    await expect(
      slackEventHandler({ ack, type: "events_api", body: SOCKET_MESSAGE_BODY })
    ).resolves.toBeUndefined();

    expect(ack).toHaveBeenCalledTimes(1);
    expect(errorLogs(logger, error)).toEqual([
      { message: SOCKET_ACK_FAILURE_LOG, type: "events_api", sameError: true },
    ]);
    expect(chatInstance.processMessage).not.toHaveBeenCalled();
  });

  it("drops a redelivered listener event that was already processed directly", async () => {
    const logger = createMockLogger();
    const { chatInstance, slackEventHandler } =
      await startTransientSocketListener({ logger });
    const body = { ...SOCKET_MESSAGE_BODY, event_id: "Ev_REDELIVERED" };

    await slackEventHandler({
      ack: vi.fn().mockResolvedValue(undefined),
      type: "events_api",
      body,
    });
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(1);

    const retryAck = vi.fn().mockResolvedValue(undefined);
    await slackEventHandler({
      ack: retryAck,
      type: "events_api",
      body,
      retry_num: 1,
      retry_reason: "timeout",
    });

    expect(retryAck).toHaveBeenCalledTimes(1);
    expect(chatInstance.processMessage).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("hands a directly processed slash command to waitUntil", async () => {
    const logger = createMockLogger();
    const { adapter, chatInstance, slackEventHandler, waitUntil } =
      await startTransientSocketListener({ logger });
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );
    expect(waitUntil).toHaveBeenCalledTimes(1);

    await slackEventHandler({
      ack: vi.fn().mockResolvedValue(undefined),
      type: "slash_commands",
      body: SOCKET_SLASH_COMMAND_BODY,
    });

    expect(waitUntil).toHaveBeenCalledTimes(2);
    await waitUntil.mock.calls[1]?.[0];
    expect(chatInstance.processSlashCommand).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe("routeSocketEvent with options", () => {
  async function createSocketAdapterWithOptions() {
    mockSocketStart.mockClear();
    mockSocketOn.mockClear();
    mockSocketDisconnect.mockClear();

    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      mode: "socket",
      appToken: "xapp-test-token",
      botToken: "xoxb-test-token",
      logger: mockLogger,
    });

    await adapter.initialize(chatInstance);

    const slackEventHandler = mockSocketOn.mock.calls.find(
      (call: unknown[]) => call[0] === "slack_event"
    )?.[1] as (args: {
      ack: (response?: Record<string, unknown>) => Promise<void>;
      body: Record<string, unknown>;
      type: string;
      retry_num?: number;
      retry_reason?: string;
    }) => Promise<void>;

    return { adapter, chatInstance, slackEventHandler };
  }

  it("dispatches slash_commands without webhook options", async () => {
    const { adapter, chatInstance, slackEventHandler } =
      await createSocketAdapterWithOptions();
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );

    await slackEventHandler({
      ack: vi.fn().mockResolvedValue(undefined),
      type: "slash_commands",
      body: {
        command: "/test",
        text: "arg1",
        user_id: "U_USER",
        channel_id: "C123",
      },
    });

    await vi.waitFor(() => {
      expect(chatInstance).toHaveDispatched("processSlashCommand");
    });
  });

  it("forwards slash_commands with eventType in forwarded envelope", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      appToken: "xapp-test-token",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );

    const body = JSON.stringify({
      type: "socket_event",
      eventType: "slash_commands",
      body: {
        command: "/deploy",
        text: "production",
        user_id: "U_USER",
        channel_id: "C123",
      },
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": "xapp-test-token",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    await vi.waitFor(() => {
      expect(chatInstance).toHaveDispatched("processSlashCommand");
    });
  });

  it("forwards interactive payloads with eventType in forwarded envelope", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      appToken: "xapp-test-token",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "socket_event",
      eventType: "interactive",
      body: {
        type: "block_actions",
        actions: [{ type: "button", action_id: "approve", value: "yes" }],
        channel: { id: "C123", name: "test" },
        container: {
          type: "message",
          message_ts: "1234567890.123456",
          channel_id: "C123",
        },
        message: { ts: "1234567890.123456" },
        trigger_id: "trigger123",
        user: { id: "U_USER", username: "testuser" },
      },
      timestamp: Date.now(),
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-socket-token": "xapp-test-token",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(chatInstance).toHaveDispatched("processAction");
  });
});

// ============================================================================
// Empty threadTs normalization tests
// ============================================================================

describe("stream with empty threadTs", () => {
  it("delegates to fallback before consuming the stream", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });

    const next = vi.fn();
    const stream = {
      [Symbol.asyncIterator]: () => ({ next }),
    };

    await expect(
      adapter.stream("slack:C123:", stream, {
        recipientUserId: "U123",
        recipientTeamId: "T123",
      })
    ).resolves.toBeNull();
    expect(next).not.toHaveBeenCalled();
  });

  it("delegates channel streams without recipient context to fallback", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    const next = vi.fn();
    const stream = {
      [Symbol.asyncIterator]: () => ({ next }),
    };

    await expect(
      adapter.stream("slack:C123:1234567890.000000", stream)
    ).resolves.toBeNull();
    expect(next).not.toHaveBeenCalled();
  });

  it("allows DM streams without recipient context", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    const append = vi.fn().mockResolvedValue(null);
    const stop = vi.fn().mockResolvedValue({
      ok: true,
      ts: "1234567890.111111",
    });
    const chatStream = vi.fn().mockReturnValue({ append, stop });
    mockClientMethod(adapter, "chatStream", chatStream);

    async function* stream() {
      yield "hello";
    }

    await adapter.stream("slack:D123:1234567890.000000", stream());

    expect(chatStream).toHaveBeenCalledWith({
      channel: "D123",
      thread_ts: "1234567890.000000",
    });
  });

  it("passes token on stream stop", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    const append = vi.fn().mockResolvedValue(null);
    const stop = vi.fn().mockResolvedValue({
      ok: true,
      ts: "1234567890.111111",
    });
    const chatStream = vi.fn().mockReturnValue({ append, stop });
    mockClientMethod(adapter, "chatStream", chatStream);

    async function* shortStream() {
      yield "hello";
    }

    await adapter.stream("slack:C123:1234567890.000000", shortStream(), {
      recipientUserId: "U123",
      recipientTeamId: "T123",
    });

    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "xoxb-test-token",
      })
    );
  });

  it("passes token on every stream append", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    const append = vi.fn().mockResolvedValue({ ok: true });
    const stop = vi.fn().mockResolvedValue({
      ok: true,
      ts: "1234567890.111111",
    });
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop })
    );

    async function* chunkStream() {
      yield {
        details: "first",
        id: "task-1",
        status: "in_progress" as const,
        title: "Task one",
        type: "task_update" as const,
      };
      yield {
        details: "second",
        id: "task-2",
        status: "in_progress" as const,
        title: "Task two",
        type: "task_update" as const,
      };
    }

    await adapter.stream("slack:C123:1234567890.000000", chunkStream(), {
      recipientUserId: "U123",
      recipientTeamId: "T123",
    });

    expect(append).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ token: "xoxb-test-token" })
    );
    expect(append).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ token: "xoxb-test-token" })
    );
  });

  it("drops reasoning chunks and keeps streaming task updates", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    const append = vi.fn().mockResolvedValue({ ok: true });
    const stop = vi.fn().mockResolvedValue({
      ok: true,
      ts: "1234567890.111111",
    });
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop })
    );

    const task = {
      id: "task-1",
      status: "in_progress" as const,
      title: "Task one",
      type: "task_update" as const,
    };
    async function* chunkStream() {
      yield { type: "reasoning" as const, text: "secret thoughts" };
      yield task;
      yield { type: "reasoning" as const, text: "more thoughts" };
      yield "Hello";
    }

    await adapter.stream("slack:C123:1234567890.000000", chunkStream(), {
      recipientUserId: "U123",
      recipientTeamId: "T123",
    });

    const sent = JSON.stringify([append.mock.calls, stop.mock.calls]);
    expect(sent).not.toContain("thoughts");
    expect(sent).toContain("Hello");
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ chunks: [task] })
    );
  });
});

describe("native stream rotation", () => {
  const THREAD = "slack:D123:1234567890.000000";
  const TOKEN = "xoxb-test-token";
  // Max age 100ms; the fixed 30s grace window applies on top of it.
  const MAX_AGE = 100;
  const PAST_GRACE = MAX_AGE + 30_001;

  function expiredStreamError() {
    return Object.assign(new Error("message_not_in_streaming_state"), {
      code: "slack_webapi_platform_error",
      data: { error: "message_not_in_streaming_state" },
    });
  }

  function setup(config: Record<string, unknown> = {}, segmentCount = 3) {
    const adapter = createSlackAdapter({
      botToken: TOKEN,
      signingSecret: "test-signing-secret",
      logger: mockLogger,
      streamSegmentMaxAgeMs: MAX_AGE,
      ...config,
    });
    const segments = Array.from({ length: segmentCount }, (_, index) => ({
      append: vi.fn().mockResolvedValue({ ok: true }),
      stop: vi.fn().mockResolvedValue({ ok: true, ts: `1234567890.${index}` }),
      ts: `1234567890.${index}`,
    }));
    const chatStream = vi
      .fn()
      .mockImplementation(() => segments[chatStream.mock.calls.length - 1]);
    mockClientMethod(adapter, "chatStream", chatStream);
    const update = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(adapter, "streamRepairClient", {
      value: { chat: { update } },
    });
    return { adapter, segments, chatStream, update };
  }

  /** Runs `run` with a controllable Date.now(); `tick(ms)` sets the clock. */
  async function withClock(
    run: (tick: (ms: number) => void) => Promise<void>
  ): Promise<void> {
    let now = 0;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await run((ms) => {
        now = ms;
      });
    } finally {
      dateNow.mockRestore();
    }
  }

  it("rotates at a paragraph break past the max age and carries an open fence over", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, chatStream } = setup();
      async function* stream() {
        yield "```ts\nconst first = true;\n";
        tick(MAX_AGE + 1);
        yield "const second = true;\n\nconst third = true;\n";
        yield "```\n";
      }

      const result = await adapter.stream(THREAD, stream());

      expect(chatStream).toHaveBeenCalledTimes(2);
      // The text before the paragraph break and the fence closer travel
      // with the stop call; no extra newline since the text ends with one.
      expect(segments[0].stop).toHaveBeenCalledWith({
        token: TOKEN,
        markdown_text: "const second = true;\n\n```",
      });
      // The new segment reopens the fence and flushes immediately.
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        markdown_text: "```ts\nconst third = true;\n",
        token: TOKEN,
        chunks: [],
      });
      expect(segments[1].append).toHaveBeenNthCalledWith(2, {
        markdown_text: "```\n",
        token: TOKEN,
      });
      expect(segments[1].stop).toHaveBeenCalledWith({ token: TOKEN });
      expect(result).toMatchObject({
        id: "1234567890.1",
        messageIds: ["1234567890.0", "1234567890.1"],
      });
    });
  });

  it("returns the message IDs of every segment in order", async () => {
    await withClock(async (tick) => {
      const { adapter, chatStream } = setup();
      async function* stream() {
        yield "first\n";
        tick(MAX_AGE + 1);
        yield "second\n\nthird\n";
        tick(2 * MAX_AGE + 2);
        yield "fourth\n\nfifth\n";
      }

      const result = await adapter.stream(THREAD, stream());

      expect(chatStream).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({
        id: "1234567890.2",
        messageIds: ["1234567890.0", "1234567890.1", "1234567890.2"],
      });
    });
  });

  it("waits for a paragraph break within the grace window, then cuts at a line break", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, chatStream } = setup();
      async function* stream() {
        yield "First line.\n";
        tick(MAX_AGE + 1);
        yield "Second line.\n";
        tick(PAST_GRACE);
        yield "Third line.\n";
        yield "Fourth line.\n";
      }

      await adapter.stream(THREAD, stream());

      expect(chatStream).toHaveBeenCalledTimes(2);
      expect(segments[0].append).toHaveBeenCalledTimes(2);
      expect(segments[0].stop).toHaveBeenCalledWith({
        token: TOKEN,
        markdown_text: "Third line.\n",
      });
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        markdown_text: "Fourth line.\n",
        token: TOKEN,
        chunks: [],
      });
    });
  });

  it.each([
    false,
    true,
  ])("never posts a footer without text after an age boundary (more text: %s)", async (more) => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup({ footer: "Details" });
      async function* stream() {
        yield "First paragraph.\n\n";
        tick(MAX_AGE + 1);
        yield "Next paragraph.\n\n";
        if (more) {
          yield "Final paragraph.";
        }
      }
      const result = await adapter.stream(THREAD, stream());
      const ids = segments.map((segment) => segment.ts);
      expect(result?.messageIds).toEqual(ids.slice(0, more ? 2 : 1));
      expect(segments[0].stop).toHaveBeenCalledExactlyOnceWith({
        token: TOKEN,
        markdown_text: "Next paragraph.\n\n",
      });
      if (more) {
        expect(segments[1].stop).toHaveBeenCalledExactlyOnceWith({
          token: TOKEN,
          blocks: [expect.objectContaining({ type: "context" })],
        });
      } else {
        expect(segments[1].stop).not.toHaveBeenCalled();
      }
    });
  });

  it("does not rotate when the final flush has nothing new to send", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, chatStream } = setup();
      async function* stream() {
        yield "hello\n";
        tick(PAST_GRACE);
      }

      const result = await adapter.stream(THREAD, stream());

      expect(chatStream).toHaveBeenCalledTimes(1);
      expect(segments[0].stop).toHaveBeenCalledTimes(1);
      expect(segments[0].stop).toHaveBeenCalledWith({ token: TOKEN });
      expect(result).toMatchObject({
        id: "1234567890.0",
        messageIds: ["1234567890.0"],
      });
    });
  });

  it("starts the segment clock at the first call Slack accepts, not at construction", async () => {
    await withClock(async (tick) => {
      const { adapter, chatStream, segments } = setup();
      // The first delta is only buffered locally: no Slack stream yet.
      segments[0].append.mockResolvedValueOnce(null);
      async function* stream() {
        yield "a\n";
        tick(1000);
        yield "b\n";
        tick(1000 + MAX_AGE - 1);
        yield "c\n\nd\n";
        expect(chatStream).toHaveBeenCalledTimes(1);
        tick(1000 + MAX_AGE + 1);
        yield "e\n\nf\n";
      }

      await adapter.stream(THREAD, stream());

      expect(chatStream).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps the agent session processing while the reply continues", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup({ agentView: true });
      async function* stream() {
        yield "a\n";
        tick(MAX_AGE + 1);
        yield "b\n\nc\n";
      }

      await adapter.stream(THREAD, stream());

      expect(segments[0].stop).toHaveBeenCalledWith(
        expect.objectContaining({ session_status: "processing" })
      );
      expect(segments[1].stop).toHaveBeenCalledWith(
        expect.objectContaining({ session_status: "active" })
      );
    });
  });

  it.each([
    { caller: true, feedback: false },
    { caller: false, feedback: true },
    { caller: true, feedback: true },
    { caller: false, feedback: false },
  ])("preserves final controls after age rotation (caller: $caller, feedback: $feedback)", async ({
    caller,
    feedback,
  }) => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup({ feedbackButtons: feedback });
      const stopBlocks = caller ? [{ type: "divider" }] : [];
      async function* stream() {
        yield "First paragraph.\n\n";
        tick(MAX_AGE + 1);
        yield "Final paragraph.\n\n";
      }
      const result = await adapter.stream(THREAD, stream(), { stopBlocks });
      expect(segments[0].stop).toHaveBeenCalledWith({
        token: TOKEN,
        markdown_text: "Final paragraph.\n\n",
      });
      if (!(caller || feedback)) {
        expect(segments[1].stop).not.toHaveBeenCalled();
        expect(result?.messageIds).toEqual([segments[0].ts]);
        return;
      }
      expect(segments[1].stop).toHaveBeenCalledExactlyOnceWith({
        token: TOKEN,
        blocks: [
          ...stopBlocks,
          ...(feedback
            ? [expect.objectContaining({ type: "context_actions" })]
            : []),
        ],
      });
      expect(result).toMatchObject({
        id: segments[1].ts,
        messageIds: [segments[0].ts, segments[1].ts],
      });
    });
  });

  it("recovers buffered text and the footer when the last paragraph hits an expired stream", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, update } = setup({ footer: "Details" });
      segments[0].append
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce(null);
      segments[0].stop.mockRejectedValue(expiredStreamError());
      const paragraph = `${"x".repeat(2000)}\n\n`;
      async function* stream() {
        yield "Confirmed.\n";
        yield "Buffered.\n";
        tick(600_001);
        yield paragraph;
        yield "End.";
      }
      const result = await adapter.stream(THREAD, stream());
      expect(update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ts: segments[0].ts,
          markdown_text: "Confirmed.\n",
        })
      );
      expect(segments[1].append).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ markdown_text: `Buffered.\n${paragraph}` })
      );
      expect(segments[1].stop.mock.calls[0][0].blocks).toMatchObject([
        { type: "context", elements: [{ text: "Details" }] },
      ]);
      expect(result?.id).toBe(segments[1].ts);
    });
  });

  it("continues in a new message when Slack expired the segment before rotation", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, update } = setup();
      segments[0].append
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce(null);
      segments[0].stop.mockRejectedValue(expiredStreamError());
      async function* stream() {
        yield "first\n";
        // Buffered only: never confirmed by Slack.
        yield "second\n";
        tick(MAX_AGE + 1);
        yield "third\n\nfourth\n";
      }

      const result = await adapter.stream(THREAD, stream());

      // The expired message is rewritten with what Slack already had, so it
      // does not stay on Slack's "Something went wrong" error.
      expect(update).toHaveBeenCalledExactlyOnceWith({
        channel: "D123",
        ts: "1234567890.0",
        token: TOKEN,
        markdown_text: "first\n",
      });
      // Everything after the last confirmed flush is resent.
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        markdown_text: "second\nthird\n\nfourth\n",
        token: TOKEN,
        chunks: [],
      });
      expect(result).toMatchObject({
        id: "1234567890.1",
        messageIds: ["1234567890.0", "1234567890.1"],
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("expired before rotation"),
        expect.anything()
      );
    });
  });

  it("delivers unconfirmed text in a new message when the last segment expired before stop", async () => {
    const { adapter, segments, update } = setup();
    segments[0].append
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(null);
    segments[0].stop.mockRejectedValue(expiredStreamError());
    async function* stream() {
      yield "first\n";
      yield "second\n";
    }

    const result = await adapter.stream(THREAD, stream());

    expect(update).toHaveBeenCalledExactlyOnceWith({
      channel: "D123",
      ts: "1234567890.0",
      token: TOKEN,
      markdown_text: "first\n",
    });
    expect(segments[1].append).not.toHaveBeenCalled();
    expect(segments[1].stop).toHaveBeenCalledWith({
      token: TOKEN,
      markdown_text: "second\n",
    });
    expect(result).toMatchObject({
      id: "1234567890.1",
      messageIds: ["1234567890.0", "1234567890.1"],
    });
  });

  it("returns the finalized message when the last segment expired with everything delivered", async () => {
    const { adapter, segments, chatStream, update } = setup({
      feedbackButtons: true,
    });
    segments[0].stop.mockRejectedValue(expiredStreamError());
    async function* stream() {
      yield "first\n";
    }

    const result = await adapter.stream(THREAD, stream());

    // No empty message is posted just to carry the feedback buttons.
    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      channel: "D123",
      ts: "1234567890.0",
      token: TOKEN,
      markdown_text: "first\n",
    });
    expect(result).toMatchObject({
      id: "1234567890.0",
      messageIds: ["1234567890.0"],
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("stream-end blocks skipped"),
      expect.objectContaining({ skippedBlocks: 1 })
    );
  });

  it("still continues when repairing the expired message fails", async () => {
    const { adapter, segments, update } = setup();
    const failure = new Error("update failed");
    update.mockRejectedValue(failure);
    segments[0].append
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(null);
    segments[0].stop.mockRejectedValue(expiredStreamError());
    async function* stream() {
      yield "first\n";
      yield "second\n";
    }

    const result = await adapter.stream(THREAD, stream());

    expect(update).toHaveBeenCalledTimes(1);
    expect(segments[1].stop).toHaveBeenCalledWith({
      token: TOKEN,
      markdown_text: "second\n",
    });
    expect(result).toMatchObject({
      id: "1234567890.1",
      messageIds: ["1234567890.0", "1234567890.1"],
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("expired stream segment repair failed"),
      expect.objectContaining({ error: failure })
    );
  });

  it("closes an unfinished code fence when repairing an expired segment", async () => {
    const { adapter, segments, update } = setup();
    segments[0].append
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(null);
    segments[0].stop.mockRejectedValue(expiredStreamError());
    async function* stream() {
      yield "```ts\nconst ok = true;\n";
      yield "const pending = true;\n";
    }

    await adapter.stream(THREAD, stream());

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        ts: "1234567890.0",
        markdown_text: "```ts\nconst ok = true;\n```",
      })
    );
    expect(segments[1].stop).toHaveBeenCalledWith({
      token: TOKEN,
      markdown_text: "```ts\nconst pending = true;\n",
    });
  });

  it("repairs an expired segment that still has an open task card", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, update } = setup();
      const task = {
        type: "task_update" as const,
        id: "t1",
        title: "One",
        status: "in_progress" as const,
      };
      // The text is buffered until the task chunk flushes it.
      segments[0].append.mockResolvedValueOnce(null);
      segments[0].stop.mockRejectedValue(expiredStreamError());
      async function* stream() {
        yield "first\n";
        yield task;
        tick(MAX_AGE + 1);
        yield "second\n\nthird\n";
      }

      const result = await adapter.stream(THREAD, stream());

      // The repair keeps only the text; the open task card is replayed into
      // the next segment as on any rotation.
      expect(update).toHaveBeenCalledExactlyOnceWith({
        channel: "D123",
        ts: "1234567890.0",
        token: TOKEN,
        markdown_text: "first\n",
      });
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        chunks: [task],
        token: TOKEN,
      });
      expect(result).toMatchObject({
        id: "1234567890.1",
        messageIds: ["1234567890.0", "1234567890.1"],
      });
    });
  });

  it("repairs a later segment with only its own text and its reopened fence", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, update } = setup();
      segments[1].stop.mockRejectedValue(expiredStreamError());
      async function* stream() {
        yield "```ts\nconst first = true;\n";
        tick(MAX_AGE + 1);
        yield "const second = true;\n\nconst third = true;\n";
      }

      await adapter.stream(THREAD, stream());

      expect(update).toHaveBeenCalledExactlyOnceWith({
        channel: "D123",
        ts: "1234567890.1",
        token: TOKEN,
        markdown_text: "```ts\nconst third = true;\n```",
      });
    });
  });

  it("does not repair an expired segment Slack accepted no text for", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, update } = setup();
      segments[1].stop.mockRejectedValue(expiredStreamError());
      async function* stream() {
        yield "first\n";
        yield {
          type: "task_update" as const,
          id: "t1",
          title: "One",
          status: "in_progress" as const,
        };
        tick(MAX_AGE + 1);
        yield "second\n\n";
      }

      const result = await adapter.stream(THREAD, stream());

      // The second segment holds only the replayed task card.
      expect(update).not.toHaveBeenCalled();
      expect(result?.id).toBe("1234567890.1");
    });
  });

  /**
   * Stream `parts` where Slack accepts only the first append and has expired
   * the stream by the time it is stopped.
   */
  async function streamExpiringAfterFirstAppend(
    parts: string[],
    segments: ReturnType<typeof setup>["segments"],
    adapter: ReturnType<typeof setup>["adapter"]
  ) {
    segments[0].append
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValue(null);
    segments[0].stop.mockRejectedValue(expiredStreamError());
    async function* stream() {
      yield* parts;
    }
    return await adapter.stream(THREAD, stream());
  }

  it("does not repair an expired segment Slack accepted only whitespace for", async () => {
    const { adapter, segments, update } = setup();

    const result = await streamExpiringAfterFirstAppend(
      ["   \n", "second\n"],
      segments,
      adapter
    );

    expect(update).not.toHaveBeenCalled();
    expect(result?.id).toBe("1234567890.1");
  });

  it("leaves an open fence unclosed when the closer would pass Slack's limit", async () => {
    const { adapter, segments, update } = setup();
    const marker = "`".repeat(150);
    const confirmed = `${marker}\n${"c".repeat(11_740)}\n`;

    await streamExpiringAfterFirstAppend(
      [confirmed, "more\n"],
      segments,
      adapter
    );

    expect(confirmed.length + marker.length).toBeGreaterThan(12_000);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ markdown_text: confirmed })
    );
  });

  it("closes an open fence on a new line when the confirmed text ends mid-line", async () => {
    const { adapter, segments, update } = setup();

    await streamExpiringAfterFirstAppend(
      ["```ts\nconst a", " = 1;\n"],
      segments,
      adapter
    );

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ markdown_text: "```ts\nconst a\n```" })
    );
  });

  it("repairs a later segment with the table header it repeated", async () => {
    await withClock(async (tick) => {
      const { adapter, segments, update } = setup();
      segments[1].stop.mockRejectedValue(expiredStreamError());
      async function* stream() {
        yield "| a | b |\n|---|---|\n| 1 | 2 |\n";
        tick(PAST_GRACE);
        yield "| 3 | 4 |\n";
        yield "| 5 | 6 |\n";
      }

      await adapter.stream(THREAD, stream());

      expect(update).toHaveBeenCalledExactlyOnceWith({
        channel: "D123",
        ts: "1234567890.1",
        token: TOKEN,
        markdown_text: "| a | b |\n|---|---|\n| 5 | 6 |\n",
      });
    });
  });

  it("does not repair an expired segment without a message ts", async () => {
    const { adapter, segments, update } = setup();
    (segments[0] as { ts?: string }).ts = undefined;

    const result = await streamExpiringAfterFirstAppend(
      ["first\n", "second\n"],
      segments,
      adapter
    );

    expect(update).not.toHaveBeenCalled();
    expect(result?.id).toBe("1234567890.1");
  });

  it("still propagates non-expiry failures during rotation", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      segments[0].stop.mockRejectedValue(new Error("rotate boom"));
      async function* stream() {
        yield "a\n";
        tick(MAX_AGE + 1);
        yield "b\n\nc\n";
      }

      await expect(adapter.stream(THREAD, stream())).rejects.toThrow(
        "rotate boom"
      );
    });
  });

  it("completes open task cards before replaying them into the new segment", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      const plan = { type: "plan_update" as const, title: "Plan" };
      const oneInProgress = {
        type: "task_update" as const,
        id: "t1",
        title: "One",
        status: "in_progress" as const,
      };
      const oneComplete = { ...oneInProgress, status: "complete" as const };
      const twoComplete = {
        type: "task_update" as const,
        id: "t2",
        title: "Two",
        status: "complete" as const,
      };
      async function* stream() {
        yield plan;
        yield oneInProgress;
        yield twoComplete;
        tick(MAX_AGE + 1);
        // A structured chunk is a block boundary: rotate right away.
        yield oneComplete;
      }

      await adapter.stream(THREAD, stream());

      expect(segments[0].stop).toHaveBeenCalledWith({
        chunks: [{ ...oneInProgress, status: "complete" }],
        token: TOKEN,
      });
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        chunks: [plan, oneInProgress],
        token: TOKEN,
      });
      expect(segments[1].append).toHaveBeenNthCalledWith(2, {
        chunks: [oneComplete],
        token: TOKEN,
      });
    });
  });

  it("retries the rotation stop without task chunks when Slack rejects them", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      const task = {
        type: "task_update" as const,
        id: "t1",
        title: "One",
        status: "in_progress" as const,
      };
      segments[0].stop.mockRejectedValueOnce(
        Object.assign(new Error("invalid_chunks"), {
          code: "slack_webapi_platform_error",
          data: { error: "invalid_chunks" },
        })
      );
      async function* stream() {
        yield task;
        yield "first\n";
        tick(MAX_AGE + 1);
        yield "second\n\nthird\n";
        yield { ...task, status: "complete" as const };
      }

      const result = await adapter.stream(THREAD, stream());

      expect(segments[0].stop).toHaveBeenCalledTimes(2);
      expect(segments[0].stop).toHaveBeenNthCalledWith(1, {
        chunks: [{ ...task, status: "complete" }],
        markdown_text: "second\n\n",
        token: TOKEN,
      });
      // The streamer kept the text from the rejected call, so the retry
      // must not send it again.
      expect(segments[0].stop.mock.calls[1][0]).toStrictEqual({
        token: TOKEN,
      });
      // Structured chunks are off for the rest of the stream.
      expect(segments[1].append).not.toHaveBeenCalledWith(
        expect.objectContaining({ chunks: expect.arrayContaining([task]) })
      );
      expect(result).toMatchObject({
        id: "1234567890.1",
        messageIds: ["1234567890.0", "1234567890.1"],
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Structured streaming chunk failed"),
        expect.objectContaining({ chunkType: "task_update" })
      );
    });
  });

  it("does not retry the rotation stop after an error Slack may have applied", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      const task = {
        type: "task_update" as const,
        id: "t1",
        title: "One",
        status: "in_progress" as const,
      };
      segments[0].stop.mockRejectedValueOnce(
        Object.assign(new Error("internal_error"), {
          code: "slack_webapi_platform_error",
          data: { error: "internal_error" },
        })
      );
      async function* stream() {
        yield task;
        yield "first\n";
        tick(MAX_AGE + 1);
        yield "second\n\nthird\n";
      }

      await expect(adapter.stream(THREAD, stream())).rejects.toThrow(
        "internal_error"
      );
      expect(segments[0].stop).toHaveBeenCalledTimes(1);
    });
  });

  it("does not retry the rotation stop after a transport error", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      const task = {
        type: "task_update" as const,
        id: "t1",
        title: "One",
        status: "in_progress" as const,
      };
      segments[0].stop.mockRejectedValueOnce(new Error("socket hang up"));
      async function* stream() {
        yield task;
        yield "first\n";
        tick(MAX_AGE + 1);
        yield "second\n\nthird\n";
      }

      await expect(adapter.stream(THREAD, stream())).rejects.toThrow(
        "socket hang up"
      );
      expect(segments[0].stop).toHaveBeenCalledTimes(1);
    });
  });

  it("repeats the table header when a table continues in the new segment", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      async function* stream() {
        yield "| a | b |\n|---|---|\n| 1 | 2 |\n";
        tick(PAST_GRACE);
        yield "| 3 | 4 |\n";
        yield "| 5 | 6 |\n";
      }

      await adapter.stream(THREAD, stream());

      expect(segments[0].stop).toHaveBeenCalledWith({
        token: TOKEN,
        markdown_text: "| 3 | 4 |\n",
      });
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        markdown_text: "| a | b |\n|---|---|\n| 5 | 6 |\n",
        token: TOKEN,
        chunks: [],
      });
    });
  });

  it("does not repeat the table header when the new segment starts with prose", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      async function* stream() {
        yield "| a | b |\n|---|---|\n| 1 | 2 |\n";
        tick(PAST_GRACE);
        yield "| 3 | 4 |\n";
        yield "\nSummary.\n";
      }

      await adapter.stream(THREAD, stream());

      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        markdown_text: "\nSummary.\n",
        token: TOKEN,
        chunks: [],
      });
    });
  });

  it("closes a tilde fence with tildes even when backtick fences appear inside it", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      async function* stream() {
        yield "~~~\n```js\nconst x = 1;\n```\n";
        tick(MAX_AGE + 1);
        yield "still literal\n\nmore\n";
      }

      await adapter.stream(THREAD, stream());

      expect(segments[0].stop).toHaveBeenCalledWith({
        token: TOKEN,
        markdown_text: "still literal\n\n~~~",
      });
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        markdown_text: "~~~\nmore\n",
        token: TOKEN,
        chunks: [],
      });
    });
  });

  it("finishes a fenced block in the old segment when the pending text closes it", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      async function* stream() {
        yield "```ts\nconst a = 1;\n";
        tick(MAX_AGE + 1);
        yield "```\n\nAfter.\n";
      }

      await adapter.stream(THREAD, stream());

      expect(segments[0].stop).toHaveBeenCalledWith({
        token: TOKEN,
        markdown_text: "```\n\n",
      });
      // No empty reopened block at the top of the new segment.
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        markdown_text: "After.\n",
        token: TOKEN,
        chunks: [],
      });
    });
  });

  it("treats a pending partial closing fence as the block's end", async () => {
    await withClock(async (tick) => {
      const { adapter, segments } = setup();
      async function* stream() {
        yield "```ts\nconst a = 1;\n";
        tick(PAST_GRACE);
        yield "```";
        yield "\nAfter.\n";
      }

      await adapter.stream(THREAD, stream());

      expect(segments[0].stop).toHaveBeenCalledWith({
        token: TOKEN,
        markdown_text: "```",
      });
      expect(segments[1].append).toHaveBeenNthCalledWith(1, {
        markdown_text: "\nAfter.\n",
        token: TOKEN,
        chunks: [],
      });
    });
  });

  it("does not rotate a segment before Slack has started it", async () => {
    await withClock(async (tick) => {
      const { adapter, chatStream, segments } = setup();
      segments[0].append.mockResolvedValue(null);
      async function* stream() {
        yield "a\n";
        tick(PAST_GRACE);
        yield "b\n\nc\n";
      }

      await adapter.stream(THREAD, stream());

      expect(chatStream).toHaveBeenCalledTimes(1);
      expect(segments[0].stop).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    0,
    -5,
    Number.NaN,
  ])("falls back to the default max age for streamSegmentMaxAgeMs %s", async (value) => {
    await withClock(async (tick) => {
      const { adapter, chatStream } = setup({
        streamSegmentMaxAgeMs: value,
      });
      async function* stream() {
        yield "a\n";
        tick(239_999);
        yield "b\n\nc\n";
        expect(chatStream).toHaveBeenCalledTimes(1);
        tick(240_000);
        yield "d\n\ne\n";
      }

      await adapter.stream(THREAD, stream());

      expect(chatStream).toHaveBeenCalledTimes(2);
    });
  });

  it("never rotates when streamSegmentMaxAgeMs is Infinity", async () => {
    await withClock(async (tick) => {
      const { adapter, chatStream } = setup({
        streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY,
      });
      async function* stream() {
        yield "a\n";
        tick(10_000_000);
        yield "b\n\nc\n";
      }

      await adapter.stream(THREAD, stream());

      expect(chatStream).toHaveBeenCalledTimes(1);
    });
  });

  // Slack caps markdown_text at 12,000 characters across a whole stream.
  describe("markdown length limit", () => {
    /** The markdown_text each segment received across its append and stop calls. */
    function segmentTexts(
      segments: ReturnType<typeof setup>["segments"],
      count: number
    ): string[] {
      return segments
        .slice(0, count)
        .map((segment) =>
          [...segment.append.mock.calls, ...segment.stop.mock.calls]
            .map(([args]) => (args as { markdown_text?: string }).markdown_text)
            .join("")
        );
    }

    async function streamParts(parts: string[]) {
      // Age-based rotation is off, so every rotation here is for length.
      const { adapter, segments, chatStream } = setup({
        streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY,
      });
      async function* stream() {
        yield* parts;
      }
      const result = await adapter.stream(THREAD, stream());
      return {
        result,
        texts: segmentTexts(segments, chatStream.mock.calls.length),
      };
    }

    it("continues in a new message before the reply passes the limit", async () => {
      const first = `${"a".repeat(7000)}\n\n`;
      const second = `${"b".repeat(7000)}\n\n`;

      const { result, texts } = await streamParts([first, second]);

      expect(texts).toEqual([first, second]);
      expect(result).toMatchObject({
        id: "1234567890.1",
        messageIds: ["1234567890.0", "1234567890.1"],
      });
    });

    it("rotates at a line break when small deltas add up past the limit", async () => {
      const line = `${"x".repeat(999)}\n`;
      const parts = Array.from({ length: 13 }, () => line);

      const { texts } = await streamParts(parts);

      expect(texts).toEqual([line.repeat(11), line.repeat(2)]);
    });

    it("moves a line that does not fit to the next message whole", async () => {
      const link = `https://example.com/${"p".repeat(980)}\n`;
      const first = `${"a".repeat(11_000)}\n`;

      const { texts } = await streamParts([first, link]);

      expect(texts).toEqual([first, link]);
    });

    it("splits a line longer than a message without breaking an emoji", async () => {
      const line = `${"a".repeat(11_899)}\u{1F600}${"b".repeat(100)}`;

      const { texts } = await streamParts([line]);

      expect(texts).toEqual([
        "a".repeat(11_899),
        `\u{1F600}${"b".repeat(100)}`,
      ]);
    });

    it("closes and reopens a code fence cut by the limit", async () => {
      const { texts } = await streamParts([
        "```ts\n",
        `${"c".repeat(7000)}\n`,
        `${"d".repeat(7000)}\n`,
        "```\n",
      ]);

      expect(texts).toEqual([
        `\`\`\`ts\n${"c".repeat(7000)}\n\`\`\``,
        `\`\`\`ts\n${"d".repeat(7000)}\n\`\`\`\n`,
      ]);
    });

    it("repeats the table header when the limit cuts a table", async () => {
      const header = "| a | b |\n|---|---|\n";
      const { texts } = await streamParts([
        header,
        `| ${"1".repeat(7000)} | 2 |\n`,
        `| ${"3".repeat(7000)} | 4 |\n`,
      ]);

      expect(texts).toHaveLength(2);
      expect(texts[0].length).toBeLessThanOrEqual(12_000);
      expect(texts[1]).toBe(`${header}| ${"3".repeat(7000)} | 4 |\n`);
    });

    it("keeps a rotation for age within the limit", async () => {
      await withClock(async (tick) => {
        const { adapter, segments, chatStream } = setup();
        const first = `${"a".repeat(11_000)}\n\n`;
        // Past the max age with a paragraph break, but the text before the
        // break no longer fits in the old message.
        const second = `${"b".repeat(1000)}\n\nc\n`;
        async function* stream() {
          yield first;
          tick(MAX_AGE + 1);
          yield second;
        }

        await adapter.stream(THREAD, stream());

        expect(segmentTexts(segments, chatStream.mock.calls.length)).toEqual([
          first,
          second,
        ]);
      });
    });

    it("does not fall back to post-and-edit after a rotation rendered text", async () => {
      const { adapter, segments } = setup({
        streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY,
      });
      const postSpy = vi.spyOn(adapter, "postMessage");
      // The oversized first delta is cut by stopping the first segment, the
      // first call Slack accepts; the next call then fails.
      segments[1].append.mockRejectedValue(new Error("ratelimited"));
      async function* stream() {
        yield "a".repeat(15_000);
      }

      await expect(adapter.stream(THREAD, stream())).rejects.toThrow(
        "ratelimited"
      );
      expect(segments[0].stop).toHaveBeenCalledTimes(1);
      expect(postSpy).not.toHaveBeenCalled();
    });

    /**
     * Make a mock segment behave like ChatStreamer before Slack starts the
     * stream: append() buffers (resolves null) and `ts` stays unset until
     * stop() calls chat.startStream, which `stopError` then fails after.
     */
    function bufferUntilStop(
      segment: ReturnType<typeof setup>["segments"][number],
      stopError?: Error
    ) {
      const ts = segment.ts;
      (segment as { ts?: string }).ts = undefined;
      segment.append.mockResolvedValue(null);
      segment.stop.mockImplementation(async () => {
        (segment as { ts?: string }).ts = ts;
        if (stopError) {
          throw stopError;
        }
        return { ok: true, ts };
      });
    }

    function longest(texts: string[]): number {
      return Math.max(...texts.map((text) => text.length));
    }

    it("rotates a buffered segment whose stop is the first call Slack accepts", async () => {
      const { adapter, segments, chatStream } = setup({
        streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY,
      });
      bufferUntilStop(segments[0]);
      const postSpy = vi.spyOn(adapter, "postMessage");
      const first = "hello\n";
      const second = `${"a".repeat(11_898)}\n`;
      async function* stream() {
        yield first;
        yield second;
      }

      const result = await adapter.stream(THREAD, stream());

      expect(segmentTexts(segments, chatStream.mock.calls.length)).toEqual([
        first,
        second,
      ]);
      expect(result).toMatchObject({
        messageIds: ["1234567890.0", "1234567890.1"],
      });
      expect(postSpy).not.toHaveBeenCalled();
    });

    it("does not fall back when a rotation started the stream but failed to stop it", async () => {
      const { adapter, segments } = setup({
        streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY,
      });
      bufferUntilStop(segments[0], new Error("ratelimited"));
      const postSpy = vi.spyOn(adapter, "postMessage");
      async function* stream() {
        yield "a".repeat(15_000);
      }

      await expect(adapter.stream(THREAD, stream())).rejects.toThrow(
        "ratelimited"
      );
      expect(postSpy).not.toHaveBeenCalled();
    });

    it("does not fall back when the final stop started the stream but failed", async () => {
      const { adapter, segments } = setup();
      bufferUntilStop(segments[0], new Error("ratelimited"));
      const postSpy = vi.spyOn(adapter, "postMessage");
      async function* stream() {
        yield "hello\n";
      }

      await expect(adapter.stream(THREAD, stream())).rejects.toThrow(
        "ratelimited"
      );
      expect(postSpy).not.toHaveBeenCalled();
    });

    it.each([
      ["with", "```\n"],
      ["without", "```"],
    ])("keeps a fence closer %s a newline that lands at the limit in the same message", async (_, closing) => {
      const { adapter, segments, chatStream } = setup({
        streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY,
      });
      const body = `\`\`\`ts\n${"c".repeat(11_891)}\n`;
      async function* stream() {
        yield body;
        yield closing;
      }

      const result = await adapter.stream(THREAD, stream());

      const texts = segmentTexts(segments, chatStream.mock.calls.length);
      expect(texts[0]).toBe(body + closing);
      expect(chatStream).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        id: "1234567890.0",
        messageIds: ["1234567890.0"],
      });
    });

    it("leaves out a fence closer that would pass the limit", async () => {
      const marker = "`".repeat(150);
      const { texts } = await streamParts([
        `${marker}\n${"c".repeat(11_740)}\n`,
        `${"d".repeat(100)}\n`,
        `${marker}\n`,
      ]);

      expect(longest(texts)).toBeLessThanOrEqual(12_000);
      expect(texts[1]).toBe(`${marker}\n${"d".repeat(100)}\n${marker}\n`);
    });

    it("does not merge a closing line that would pass the limit", async () => {
      const { texts } = await streamParts([
        `\`\`\`\n${"c".repeat(11_886)}\n`,
        `\`\`\`${" ".repeat(150)}`,
      ]);

      expect(longest(texts)).toBeLessThanOrEqual(12_000);
      expect(texts).toHaveLength(2);
    });

    it("reopens a fence with a long info string without it", async () => {
      const opening = `\`\`\`${"x".repeat(11_896)}\n`;
      const { texts } = await streamParts([opening, "hello world!\n"]);

      expect(longest(texts)).toBeLessThanOrEqual(12_000);
      expect(texts).toEqual([`${opening}\`\`\``, "```\nhello world!\n"]);
    });

    it("leaves out a table header too long to repeat", async () => {
      const header = `| ${"h".repeat(5945)} |\n|${"-".repeat(5940)}|\n`;
      const { texts } = await streamParts([header, "| val |\n"]);

      expect(longest(texts)).toBeLessThanOrEqual(12_000);
      expect(texts).toEqual([header, "| val |\n"]);
    });

    it.each([
      ["    ", "return x"],
      ["`", "hello world`;"],
      ["~~", "literal"],
    ])("keeps a streamed %j token with the rest of its code line", async (prefix, rest) => {
      const body = `\`\`\`py\n${"x".repeat(11_893)}\n`;
      const { texts } = await streamParts([body, prefix, `${rest}\n\`\`\`\n`]);
      expect(texts).toEqual([
        `${body}\`\`\``,
        `\`\`\`py\n${prefix}${rest}\n\`\`\`\n`,
      ]);
    });

    it.each([
      "```",
      "~~~",
    ])("moves an opening %s fence with its block", async (marker) => {
      const prose = `${"a".repeat(11_898)}\n\n`;
      const block = `${marker}\nconst x = 1;\n${marker}\n`;
      const split = await streamParts([
        prose,
        `${marker}\n`,
        `const x = 1;\n${marker}\n`,
      ]);
      expect(split.texts).toEqual([prose, block]);
      const paragraph = `${"a".repeat(11_800)}\n\n`;
      const longBlock = `${marker}\n${"const x = 1;\n".repeat(20)}${marker}\n`;
      expect((await streamParts([`${paragraph}${longBlock}`])).texts).toEqual([
        paragraph,
        longBlock,
      ]);
    });

    it("reserves a closer when the next line uses a different marker", async () => {
      const body = `\`\`\`ts\n${"c".repeat(11_893)}\n`;
      const literal = `${"~".repeat(99)}\n`;
      const { texts } = await streamParts([body, literal, "after\n```\n"]);
      expect(texts).toEqual([
        `${body}\`\`\``,
        `\`\`\`ts\n${literal}after\n\`\`\`\n`,
      ]);
    });

    it("rotates for an aged task boundary after using the closing reserve", async () => {
      await withClock(async (tick) => {
        const { adapter, segments } = setup();
        const task = {
          type: "task_update" as const,
          id: "t1",
          title: "One",
          status: "in_progress" as const,
        };
        async function* stream() {
          yield `${"x".repeat(11_900)}\n`;
          tick(MAX_AGE + 1);
          yield task;
          yield { ...task, status: "complete" as const };
        }
        await adapter.stream(THREAD, stream());
        expect(segments[0].stop).toHaveBeenCalledWith({ token: TOKEN });
        expect(segments[1].append).toHaveBeenNthCalledWith(1, {
          chunks: [task],
          token: TOKEN,
        });
        expect(segments[1].append).toHaveBeenNthCalledWith(2, {
          chunks: [{ ...task, status: "complete" }],
          token: TOKEN,
        });
      });
    });

    it("recovers after separate expiries with only task progress between them", async () => {
      await withClock(async (tick) => {
        const { adapter, segments } = setup();
        segments[0].stop.mockRejectedValue(expiredStreamError());
        segments[1].stop.mockRejectedValue(expiredStreamError());
        const plan = { type: "plan_update" as const, title: "Plan" };
        const task = {
          type: "task_update" as const,
          id: "t1",
          title: "One",
          status: "in_progress" as const,
        };
        const next = { ...task, id: "t2", title: "Two" };
        async function* stream() {
          yield plan;
          yield task;
          tick(605_000);
          yield { ...task, status: "complete" as const };
          yield next;
          tick(1_210_000);
          yield "Final answer.\n\n";
        }
        const result = await adapter.stream(THREAD, stream());
        expect(result?.messageIds).toEqual(
          segments.map((segment) => segment.ts)
        );
        expect(segments[2].append).toHaveBeenNthCalledWith(1, {
          chunks: [plan, next],
          token: TOKEN,
        });
        expect(segments[2].append).toHaveBeenNthCalledWith(2, {
          markdown_text: "Final answer.\n\n",
          token: TOKEN,
        });
      });
    });

    it("does not treat replaying the same plan as progress during expiry retries", async () => {
      const { adapter, segments, chatStream } = setup();
      segments[0].stop.mockRejectedValue(expiredStreamError());
      segments[1].stop.mockRejectedValue(expiredStreamError());
      async function* stream() {
        yield { type: "plan_update" as const, title: "Plan" };
        yield "x".repeat(15_000);
      }
      await expect(adapter.stream(THREAD, stream())).rejects.toThrow(
        "message_not_in_streaming_state"
      );
      expect(chatStream).toHaveBeenCalledTimes(2);
    });

    it("repairs a segment that expired before a rotation for length", async () => {
      const { adapter, segments, update } = setup();
      segments[0].stop.mockRejectedValue(expiredStreamError());
      const first = `${"a".repeat(7000)}\n\n`;
      const second = `${"b".repeat(7000)}\n\n`;
      async function* stream() {
        yield first;
        yield second;
      }

      const result = await adapter.stream(THREAD, stream());

      expect(update).toHaveBeenCalledExactlyOnceWith({
        channel: "D123",
        ts: "1234567890.0",
        token: TOKEN,
        markdown_text: first,
      });
      expect(segmentTexts([segments[1]], 1)).toEqual([second]);
      expect(result?.messageIds).toEqual(["1234567890.0", "1234567890.1"]);
    });

    it("stops retrying when consecutive expiries confirm no new text", async () => {
      const { adapter, segments, chatStream } = setup();
      segments[0].stop.mockRejectedValue(expiredStreamError());
      segments[1].stop.mockRejectedValue(expiredStreamError());
      async function* stream() {
        yield "x".repeat(15_000);
      }

      await expect(adapter.stream(THREAD, stream())).rejects.toThrow(
        "message_not_in_streaming_state"
      );
      expect(chatStream).toHaveBeenCalledTimes(2);
      expect(segments[1].stop).toHaveBeenCalledWith(
        expect.objectContaining({ markdown_text: "x".repeat(11_900) })
      );
    });

    it("recovers again after a successful rotation advances the reply", async () => {
      const { adapter, segments } = setup({}, 5);
      segments[0].stop.mockRejectedValue(expiredStreamError());
      segments[2].stop.mockRejectedValue(expiredStreamError());
      const text = `${"a".repeat(11_900)}${"b".repeat(11_900)}end`;
      async function* stream() {
        yield text;
      }

      await adapter.stream(THREAD, stream());
      expect(
        segmentTexts([segments[1], segments[3], segments[4]], 3).join("")
      ).toBe(text);
    });

    it.each([
      "```",
      "~~~",
    ])("keeps a fragmented %s closer and final blocks together", async (marker) => {
      const { adapter, segments, chatStream } = setup({
        streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY,
      });
      const body = `${marker}ts\n${"c".repeat(11_891)}\n`;
      const blocks = [{ type: "divider" }];
      async function* stream() {
        yield body;
        yield* marker;
        yield "\n";
      }

      await adapter.stream(THREAD, stream(), { stopBlocks: blocks });
      expect(chatStream).toHaveBeenCalledOnce();
      expect(segmentTexts(segments, 1)).toEqual([`${body}${marker}\n`]);
      expect(segments[0].stop).toHaveBeenCalledWith(
        expect.objectContaining({ blocks })
      );
    });

    it.each([
      "\n",
      "\n\n",
      "\r\n",
    ])("keeps a trailing %j with a line at the soft limit", async (ending) => {
      const line = `${"x".repeat(11_900)}${ending}`;
      expect((await streamParts([line])).texts).toEqual([line]);
    });

    it("keeps a separately streamed blank line with the preceding message", async () => {
      const line = `${"x".repeat(11_899)}\n`;
      expect((await streamParts([line, "\n", "next\n"])).texts).toEqual([
        `${line}\n`,
        "next\n",
      ]);
    });

    it("retains the full continuation after a near-limit fence opening", async () => {
      const opening = `\`\`\`${"x".repeat(11_895)}\n`;
      const body = `${"y".repeat(1000)}\n\`\`\`\n`;
      const { texts } = await streamParts([opening, body]);
      expect(texts).toEqual([`${opening}\`\`\``, `\`\`\`\n${body}`]);
    });

    it("keeps half a segment for new text after the longest repeated prefix", async () => {
      const opening = `\`\`\`${"x".repeat(5946)}\n`;
      const line = `${"a".repeat(5949)}\n`;
      const { texts } = await streamParts([opening, line, line, line]);
      expect(texts).toEqual([
        `${opening}${line}\`\`\``,
        `${opening}${line}\`\`\``,
        `${opening}${line}`,
      ]);
    });

    it("applies the table header budgeted for a row cut mid-line", async () => {
      const header = `| ${"a".repeat(100)} | ${"b".repeat(100)} |\n|---|---|\n`;
      // The first row fills the first message, so the second, not a table
      // row as a whole, starts the next one and is split there.
      const { texts } = await streamParts([
        header,
        `| ${"1".repeat(11_000)} |\n`,
        `| ${"x".repeat(11_897)}| trailing text\n`,
      ]);

      expect(longest(texts)).toBeLessThanOrEqual(12_000);
      expect(texts[1].startsWith("| x")).toBe(true);
    });
  });

  describe("blocks chunks", () => {
    const section = (text: string, block_id?: string) => ({
      type: "section",
      ...(block_id ? { block_id } : {}),
      text: { type: "mrkdwn", text },
    });
    const blocksChunk = (...blocks: unknown[]) => ({
      type: "blocks" as const,
      blocks,
    });
    const sections = (count: number) =>
      Array.from({ length: count }, (_, i) => section(`${i}`));
    const NO_AGE_LIMIT = { streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY };

    async function streamParts(
      parts: (string | StreamChunk)[],
      context = setup(NO_AGE_LIMIT)
    ) {
      async function* stream() {
        yield* parts;
      }
      const result = await context.adapter.stream(THREAD, stream());
      /** What each segment received: text as strings, blocks as arrays. */
      const sent = context.segments
        .slice(0, context.chatStream.mock.calls.length)
        .map((segment) =>
          [...segment.append.mock.calls, ...segment.stop.mock.calls].flatMap(
            ([args]) => [
              ...(args.markdown_text ? [args.markdown_text] : []),
              ...(args.chunks ?? []).map(
                (chunk: { blocks?: unknown[] }) => chunk.blocks ?? chunk
              ),
            ]
          )
        );
      return { ...context, result, sent };
    }

    it("sends blocks between the surrounding text", async () => {
      const block = section("result");
      const { sent } = await streamParts([
        "Before\n",
        blocksChunk(block),
        "After\n",
      ]);
      expect(sent).toEqual([["Before\n", [block], "After\n"]]);
    });

    it.each([
      ["Before ", "after.\n"],
      ["Total: **4", "2**\n"],
      ["| a | b |", "\n"],
    ])("sends the unfinished line %j before the blocks", async (before, after) => {
      const block = section("result");
      const { sent } = await streamParts([before, blocksChunk(block), after]);
      expect(sent).toEqual([[before, [block], after]]);
    });

    it("closes a code fence before blocks and reopens it after", async () => {
      const block = section("inside");
      const { sent } = await streamParts([
        "```ts\nconst a = 1;\n",
        blocksChunk(block),
        "const b = 2;\n```\n",
      ]);
      expect(sent).toEqual([
        [
          "```ts\nconst a = 1;\n",
          { type: "markdown_text", text: "```\n" },
          [block],
          "```ts\nconst b = 2;\n```\n",
        ],
      ]);
    });

    it.each([
      ["```\nDone\n", "Done\n"],
      ["\n```\nDone\n", "Done\n"],
    ])("drops the closer %j when it follows blocks", async (after, expected) => {
      const block = section("card");
      const { sent } = await streamParts([
        "```js\nx\n",
        blocksChunk(block),
        after,
      ]);
      expect(sent).toEqual([
        [
          "```js\nx\n",
          { type: "markdown_text", text: "```\n" },
          [block],
          expected,
        ],
      ]);
    });

    it("does not resend a suppressed closer when the final stop expires", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].stop.mockRejectedValue(expiredStreamError());
      const block = section("card");
      const { result, update } = await streamParts(
        ["```js\nx\n", blocksChunk(block), "```\n"],
        context
      );
      expect(result?.messageIds).toEqual(["1234567890.0"]);
      expect(update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          blocks: [{ type: "markdown", text: "```js\nx\n```\n" }, block],
        })
      );
    });

    it("replays only buffered text after a suppressed closer on expiry", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].append
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce(null);
      context.segments[0].stop.mockRejectedValue(expiredStreamError());
      const { sent } = await streamParts(
        ["```js\nx\n", blocksChunk(section("card")), "```\nDone\n"],
        context
      );
      expect(sent[1]).toEqual(["Done\n"]);
    });

    it("does not close a fence twice when rotating right after blocks", async () => {
      const { sent } = await streamParts([
        "```\na\n",
        blocksChunk(...sections(48)),
        blocksChunk(section("next")),
        "b\n```\n",
      ]);
      expect(sent).toEqual([
        ["```\na\n", { type: "markdown_text", text: "```\n" }, sections(48)],
        [[section("next")], "```\nb\n```\n"],
      ]);
    });

    it("repeats the table header when blocks split a table", async () => {
      const block = section("inside");
      const { sent } = await streamParts([
        "| a |\n|---|\n| 1 |\n",
        blocksChunk(block),
        "| 2 |\n",
      ]);
      expect(sent).toEqual([
        ["| a |\n|---|\n| 1 |\n", [block], "| a |\n|---|\n| 2 |\n"],
      ]);
    });

    it("continues in a new message before text and blocks pass 50", async () => {
      const { sent, result } = await streamParts([
        "Intro\n",
        blocksChunk(...sections(30)),
        blocksChunk(...sections(18)),
        blocksChunk(section("last")),
      ]);
      expect(sent).toEqual([
        ["Intro\n", sections(30), sections(18)],
        [[section("last")]],
      ]);
      expect(result?.messageIds).toEqual(["1234567890.0", "1234567890.1"]);
    });

    it("does not count replaced blocks towards either limit", async () => {
      const updates = Array.from({ length: 60 }, (_, i) =>
        section(`${i} ${"x".repeat(2000)}`, "status")
      );
      const { sent } = await streamParts([
        "Working\n",
        ...updates.map((update) => blocksChunk(update)),
        "Done\n",
      ]);
      expect(sent).toEqual([
        ["Working\n", ...updates.map((update) => [update]), "Done\n"],
      ]);
    });

    it("caps each outgoing chunk at 50 even when every block replaces the same ID", async () => {
      const updates = Array.from({ length: 60 }, (_, i) =>
        section(`${i}`, "status")
      );
      const { sent } = await streamParts([blocksChunk(...updates)]);
      expect(sent).toEqual([[updates.slice(0, 50), updates.slice(50)]]);
    });

    it("continues with the next batch when Slack rejects a chunk", async () => {
      const context = setup(NO_AGE_LIMIT);
      const failure = Object.assign(new Error("invalid_chunks"), {
        code: "slack_webapi_platform_error",
        data: { error: "invalid_chunks" },
      });
      context.segments[0].append.mockRejectedValueOnce(failure);
      context.segments[0].stop.mockRejectedValue(expiredStreamError());
      const updates = Array.from({ length: 50 }, (_, i) =>
        section(`${i}`, "status")
      );
      const accepted = section("result");
      const { update } = await streamParts(
        [blocksChunk(...updates, accepted)],
        context
      );
      expect(update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ blocks: [accepted] })
      );
    });

    it("splits one chunk of more than 50 blocks", async () => {
      const blocks = sections(60);
      const { sent } = await streamParts([blocksChunk(...blocks)]);
      expect(sent).toEqual([[blocks.slice(0, 49)], [blocks.slice(49)]]);
    });

    it("fills the current message before splitting a large chunk", async () => {
      const blocks = sections(60);
      const { sent } = await streamParts(["Intro\n", blocksChunk(...blocks)]);
      expect(sent).toEqual([
        ["Intro\n", blocks.slice(0, 48)],
        [blocks.slice(48)],
      ]);
    });

    it("splits one chunk whose text passes the length limit", async () => {
      const blocks = Array.from({ length: 5 }, (_, i) =>
        section(`${i}`.repeat(2900))
      );
      const { sent } = await streamParts([blocksChunk(...blocks)]);
      expect(sent).toEqual([[blocks.slice(0, 4)], [blocks.slice(4)]]);
    });

    it("sends blocks in a new message when the stream has expired", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].append
        .mockResolvedValueOnce({ ok: true })
        .mockRejectedValueOnce(expiredStreamError());
      context.segments[0].stop.mockRejectedValue(expiredStreamError());
      const block = section("card");
      const { sent, result } = await streamParts(
        ["Before\n", blocksChunk(block), "After\n"],
        context
      );
      expect(sent[1]).toEqual([[block], "After\n"]);
      expect(context.update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ts: "1234567890.0",
          markdown_text: "Before\n",
        })
      );
      expect(result?.messageIds).toEqual(["1234567890.0", "1234567890.1"]);
    });

    it("fails the reply when an expired stream cannot be continued", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].append
        .mockResolvedValueOnce({ ok: true })
        .mockRejectedValueOnce(expiredStreamError());
      context.segments[0].stop.mockRejectedValue(new Error("network down"));
      await expect(
        streamParts(["Before\n", blocksChunk(section("card"))], context)
      ).rejects.toThrow("network down");
    });

    it("keeps every message small enough to repair", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].stop.mockRejectedValue(expiredStreamError());
      await streamParts(
        Array.from({ length: 26 }, (_, i) => [
          `Text ${i}\n\n`,
          blocksChunk(section(`${i}`)),
        ]).flat(),
        context
      );
      expect(context.update).toHaveBeenCalledOnce();
      expect(context.update.mock.calls[0][0].blocks.length).toBeLessThanOrEqual(
        50
      );
    });

    it("counts block text towards the length limit", async () => {
      const text = `${"a".repeat(6000)}\n`;
      const block = section("b".repeat(2900));
      const more = `${"c".repeat(4000)}\n`;
      const { sent } = await streamParts([text, blocksChunk(block), more]);
      expect(sent).toEqual([[text, [block]], [more]]);
    });

    it("moves blocks that do not fit after the text to a new message", async () => {
      const text = `${"a".repeat(10_000)}\n`;
      const block = section("b".repeat(2900));
      const { sent } = await streamParts([text, blocksChunk(block)]);
      expect(sent).toEqual([[text], [[block]]]);
    });

    it.each([
      new Error("transport timeout"),
      Object.assign(new Error("internal_error"), {
        code: "slack_webapi_platform_error",
        data: { error: "internal_error" },
      }),
    ])("propagates a failed block append after text: %s", async (failure) => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].append
        .mockResolvedValueOnce({ ok: true })
        .mockRejectedValueOnce(failure);
      await expect(
        streamParts(["Before\n", blocksChunk(section("card"))], context)
      ).rejects.toBe(failure);
      expect(context.segments[0].append).toHaveBeenCalledTimes(2);
    });

    it("propagates a second expiry instead of dropping the retried blocks", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].append
        .mockResolvedValueOnce({ ok: true })
        .mockRejectedValueOnce(expiredStreamError());
      context.segments[0].stop.mockRejectedValue(expiredStreamError());
      const failure = expiredStreamError();
      context.segments[1].append.mockRejectedValueOnce(failure);
      await expect(
        streamParts(["Before\n", blocksChunk(section("card"))], context)
      ).rejects.toBe(failure);
    });

    it("falls back with the full text when blocks are the first call to fail", async () => {
      const { adapter, segments } = setup(NO_AGE_LIMIT);
      const failure = Object.assign(new Error("unknown_method"), {
        code: "slack_webapi_platform_error",
        data: { error: "unknown_method" },
      });
      // Short text stays in the SDK's buffer, so the blocks start the stream.
      segments[0].append
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(failure);
      const post = vi
        .spyOn(adapter, "postMessage")
        .mockResolvedValue({ id: "1.0", raw: {}, threadId: THREAD });
      const edit = vi
        .spyOn(adapter, "editMessage")
        .mockResolvedValue({ id: "1.0", raw: {}, threadId: THREAD });
      async function* stream() {
        yield "Before\n";
        yield blocksChunk(section("card"));
        yield "After\n";
      }

      const result = await adapter.stream(THREAD, stream());

      expect(post).toHaveBeenCalledExactlyOnceWith(THREAD, {
        markdown: "Before\n",
      });
      expect(edit).toHaveBeenLastCalledWith(THREAD, "1.0", {
        markdown: "Before\nAfter\n",
      });
      expect(result?.id).toBe("1.0");
    });

    it.each([
      "invalid_arguments",
      "invalid_blocks",
      "invalid_chunks",
      "msg_too_long",
    ])("skips only the blocks Slack rejects with %s", async (code) => {
      const context = setup(NO_AGE_LIMIT);
      const failure = Object.assign(new Error(code), {
        code: "slack_webapi_platform_error",
        data: { error: code },
      });
      context.segments[0].append
        .mockResolvedValueOnce({ ok: true })
        .mockRejectedValueOnce(failure);
      const task = {
        type: "task_update" as const,
        id: "t1",
        title: "One",
        status: "complete" as const,
      };
      const block = section("good");
      const { sent } = await streamParts(
        [
          "Before\n",
          blocksChunk({ type: "section" }),
          task,
          blocksChunk(block),
          "After\n",
        ],
        context
      );
      expect(sent).toEqual([
        ["Before\n", [{ type: "section" }], task, [block], "After\n"],
      ]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Slack: streamed blocks skipped",
        expect.objectContaining({ error: failure })
      );
    });

    it("keeps blocks when repairing an expired message", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].stop.mockRejectedValue(expiredStreamError());
      await streamParts(
        [
          "First\n",
          blocksChunk(section("old", "status"), { type: "divider" }),
          "```ts\nconst a = 1;\n",
          blocksChunk(section("new", "status"), section("inside")),
          "const b = 2;\n```\n",
        ],
        context
      );
      expect(context.update).toHaveBeenCalledExactlyOnceWith({
        channel: "D123",
        ts: "1234567890.0",
        token: TOKEN,
        text: "First\n```ts\nconst a = 1;\n```\n```ts\nconst b = 2;\n```\n",
        blocks: [
          { type: "markdown", text: "First\n" },
          section("new", "status"),
          { type: "divider" },
          { type: "markdown", text: "```ts\nconst a = 1;\n```\n" },
          section("inside"),
          { type: "markdown", text: "```ts\nconst b = 2;\n```\n" },
        ],
      });
    });

    it("repairs an expired message that holds only blocks", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[0].stop.mockRejectedValue(expiredStreamError());
      await streamParts([blocksChunk(section("only"))], context);
      expect(context.update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ blocks: [section("only")], text: " " })
      );
    });

    it("does not repeat blocks from an earlier message in a repair", async () => {
      const context = setup(NO_AGE_LIMIT);
      context.segments[1].stop.mockRejectedValue(expiredStreamError());
      await streamParts(
        [blocksChunk(...sections(49)), blocksChunk(section("next"))],
        context
      );
      expect(context.update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ts: "1234567890.1",
          blocks: [section("next")],
        })
      );
    });
  });

  describe("table row limit", () => {
    const HEADER = "| a | b |\n|---|---|\n";
    const rows = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `| r${from + i} | x |\n`);

    async function streamParts(
      parts: string[],
      config: Parameters<typeof setup>[0] = {
        streamSegmentMaxAgeMs: Number.POSITIVE_INFINITY,
      }
    ) {
      const { adapter, segments, chatStream } = setup(config);
      async function* stream() {
        yield* parts;
      }
      await adapter.stream(THREAD, stream());
      return segments
        .slice(0, chatStream.mock.calls.length)
        .map((segment) =>
          [...segment.append.mock.calls, ...segment.stop.mock.calls]
            .map(([args]) => (args as { markdown_text?: string }).markdown_text)
            .join("")
        );
    }

    it("keeps a header and 99 rows in one message", async () => {
      const table = [HEADER, ...rows(0, 99)];
      expect(await streamParts([...table, "\nAfter.\n"])).toEqual([
        `${table.join("")}\nAfter.\n`,
      ]);
    });

    it("continues a longer table in a new message with its header", async () => {
      expect(await streamParts([HEADER, ...rows(0, 100)])).toEqual([
        HEADER + rows(0, 99).join(""),
        HEADER + rows(99, 100).join(""),
      ]);
    });

    it("splits one delta as often as its rows need", async () => {
      expect(
        await streamParts([`Intro\n\n${HEADER}${rows(0, 250).join("")}`])
      ).toEqual([
        `Intro\n\n${HEADER}${rows(0, 99).join("")}`,
        HEADER + rows(99, 198).join(""),
        HEADER + rows(198, 250).join(""),
      ]);
    });

    it("counts each table in a message separately", async () => {
      const table = HEADER + rows(0, 60).join("");
      const text = `${table}\nBetween.\n\n${table}`;
      expect(await streamParts([text])).toEqual([text]);
    });

    it("does not count rows inside a code fence", async () => {
      const text = `\`\`\`\n${HEADER}${rows(0, 150).join("")}\`\`\`\n`;
      expect(await streamParts([text])).toEqual([text]);
    });

    it("repeats the header when the next row is committed in pieces", async () => {
      // The renderer holds the row back from its unclosed marker on.
      const row = "| **bold | x |\n";
      expect(await streamParts([HEADER, ...rows(0, 99), row])).toEqual([
        HEADER + rows(0, 99).join(""),
        HEADER + row,
      ]);
    });

    it("applies the limit to rows sent by a rotation for age", async () => {
      await withClock(async (tick) => {
        const { adapter, segments } = setup();
        async function* stream() {
          yield HEADER + rows(0, 90).join("");
          tick(MAX_AGE + 1);
          yield `${rows(90, 120).join("")}\nAfter.\n\n`;
        }
        await adapter.stream(THREAD, stream());
        expect(segments[0].stop).toHaveBeenCalledWith(
          expect.objectContaining({ markdown_text: rows(90, 99).join("") })
        );
        expect(segments[1].append).toHaveBeenCalledWith(
          expect.objectContaining({
            markdown_text: `${HEADER}${rows(99, 120).join("")}\nAfter.\n\n`,
          })
        );
      });
    });
  });
});

describe("native streaming fallback", () => {
  function createAdapter(config?: Record<string, unknown>) {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
      ...config,
    });
    const postSpy = vi
      .spyOn(adapter, "postMessage")
      .mockResolvedValue({ id: "fallback-ts", threadId: "t", raw: {} });
    const editSpy = vi
      .spyOn(adapter, "editMessage")
      .mockResolvedValue({ id: "fallback-ts", threadId: "t", raw: {} });
    return { adapter, postSpy, editSpy };
  }

  async function* textStream(...parts: string[]) {
    for (const part of parts) {
      yield part;
    }
  }

  /** Fallback posts and edits go through `markdown`, never a bare string. */
  function markdownOf(message: unknown): string {
    return (message as { markdown?: string }).markdown ?? "";
  }

  it("finishes agent streams with an active session status", async () => {
    const { adapter } = createAdapter({ agentView: true });
    const append = vi.fn().mockResolvedValue({ ok: true });
    const stop = vi.fn().mockResolvedValue({ ts: "stream-ts" });
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop, ts: undefined })
    );

    await adapter.stream("slack:D123:1234567890.000000", textStream("hello"));

    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({ session_status: "active" })
    );
  });

  it("returns null before consuming the stream when nativeStreaming is false", async () => {
    const { adapter } = createAdapter({ nativeStreaming: false });
    const chatStream = vi.fn();
    mockClientMethod(adapter, "chatStream", chatStream);

    const next = vi.fn();
    const stream = { [Symbol.asyncIterator]: () => ({ next }) };

    await expect(
      adapter.stream("slack:D123:1234567890.000000", stream)
    ).resolves.toBeNull();
    expect(next).not.toHaveBeenCalled();
    expect(chatStream).not.toHaveBeenCalled();
  });

  it("falls back to post-and-edit when the first native call fails", async () => {
    const { adapter, postSpy, editSpy } = createAdapter();
    const append = vi.fn().mockRejectedValue(new Error("no streaming here"));
    const stop = vi.fn();
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop, ts: undefined })
    );

    const result = await adapter.stream(
      "slack:D123:1234567890.000000",
      textStream("hello ", "world")
    );

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      id: "fallback-ts",
      messageIds: ["fallback-ts"],
    });
    // Whatever the throttle did mid-stream, the final forced flush must have
    // delivered the full text — via the initial post or a closing edit.
    const lastPosted = editSpy.mock.calls.length
      ? editSpy.mock.calls.at(-1)?.[2]
      : postSpy.mock.calls.at(-1)?.[1];
    expect(markdownOf(lastPosted)).toContain("world");
  });

  it("streams fallback updates through markdown, not plain text", async () => {
    const { adapter, postSpy, editSpy } = createAdapter();
    const append = vi.fn().mockRejectedValue(new Error("no streaming here"));
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop: vi.fn(), ts: undefined })
    );

    await adapter.stream(
      "slack:D123:1234567890.000000",
      textStream("**bold** ", "and `code`")
    );

    // A bare string resolves to Slack's `text` field, which renders legacy
    // mrkdwn only — every live edit would show the raw `**`/backticks.
    for (const [, message] of postSpy.mock.calls) {
      expect(message).toEqual({ markdown: expect.any(String) });
    }
    for (const [, , message] of editSpy.mock.calls) {
      expect(message).toEqual({ markdown: expect.any(String) });
    }
    const lastPosted = editSpy.mock.calls.length
      ? editSpy.mock.calls.at(-1)?.[2]
      : postSpy.mock.calls.at(-1)?.[1];
    expect(markdownOf(lastPosted)).toContain("**bold**");
  });

  it("latches native streaming off after an unsupported-method platform error", async () => {
    const { adapter } = createAdapter();
    const platformError = Object.assign(new Error("unknown_method"), {
      code: "slack_webapi_platform_error",
      data: { error: "unknown_method" },
    });
    const chatStream = vi.fn().mockReturnValue({
      append: vi.fn().mockRejectedValue(platformError),
      stop: vi.fn(),
      ts: undefined,
    });
    mockClientMethod(adapter, "chatStream", chatStream);

    await adapter.stream("slack:D123:1234567890.000000", textStream("hello"));
    expect(chatStream).toHaveBeenCalledTimes(1);

    // Second stream skips the doomed native attempt entirely.
    const next = vi.fn();
    const stream = { [Symbol.asyncIterator]: () => ({ next }) };
    await expect(
      adapter.stream("slack:D123:1234567890.111111", stream)
    ).resolves.toBeNull();
    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
  });

  it("does not latch native streaming off after a transient error", async () => {
    const { adapter } = createAdapter();
    const chatStream = vi.fn().mockReturnValue({
      append: vi.fn().mockRejectedValue(new Error("socket hang up")),
      stop: vi.fn(),
      ts: undefined,
    });
    mockClientMethod(adapter, "chatStream", chatStream);

    await adapter.stream("slack:D123:1234567890.000000", textStream("hello"));
    await adapter.stream(
      "slack:D123:1234567890.111111",
      textStream("hello again")
    );

    // Native streaming is re-attempted on the next stream.
    expect(chatStream).toHaveBeenCalledTimes(2);
  });

  it("propagates mid-stream failures once native content has rendered", async () => {
    const { adapter, postSpy } = createAdapter();
    // First native call succeeds (content is rendering), the next fails.
    const append = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValue(new Error("mid-stream boom"));
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop: vi.fn(), ts: undefined })
    );

    async function* mixedStream() {
      // A structured chunk flushes to the native stream immediately,
      // deterministically marking native content as rendered before the
      // text append fails.
      yield {
        details: "step",
        id: "task-1",
        status: "in_progress" as const,
        title: "Task",
        type: "task_update" as const,
      };
      yield "hello";
    }

    await expect(
      adapter.stream("slack:D123:1234567890.000000", mixedStream())
    ).rejects.toThrow("mid-stream boom");
    expect(postSpy).not.toHaveBeenCalled();
  });

  it("falls back when buffered appends never hit the API and stop() fails", async () => {
    const { adapter, postSpy } = createAdapter();
    // append() returning null means the delta was only buffered in memory —
    // no API call happened, so stop() carries the first real failure.
    const append = vi.fn().mockResolvedValue(null);
    const stop = vi.fn().mockRejectedValue(new Error("no streaming here"));
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop, ts: undefined })
    );

    const result = await adapter.stream(
      "slack:D123:1234567890.000000",
      textStream("short reply")
    );

    expect(result).toMatchObject({ id: "fallback-ts" });
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(markdownOf(postSpy.mock.calls.at(-1)?.[1])).toContain("short reply");
  });

  it("propagates stop() failures once native content has rendered", async () => {
    const { adapter, postSpy } = createAdapter();
    // A non-null append response means content rendered natively.
    const append = vi.fn().mockResolvedValue({ ok: true });
    const stop = vi.fn().mockRejectedValue(new Error("stop boom"));
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop, ts: undefined })
    );

    await expect(
      adapter.stream("slack:D123:1234567890.000000", textStream("hello"))
    ).rejects.toThrow("stop boom");
    expect(postSpy).not.toHaveBeenCalled();
  });

  it("skips structured chunks in fallback mode without failing the stream", async () => {
    const { adapter, postSpy } = createAdapter();
    const append = vi.fn().mockRejectedValue(new Error("no streaming here"));
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop: vi.fn(), ts: undefined })
    );

    async function* mixedStream() {
      yield "hello";
      yield {
        details: "step",
        id: "task-1",
        status: "in_progress" as const,
        title: "Task",
        type: "task_update" as const,
      };
      yield " world";
    }

    const result = await adapter.stream(
      "slack:D123:1234567890.000000",
      mixedStream()
    );

    expect(result).toMatchObject({ id: "fallback-ts" });
    // The structured chunk didn't fail the stream, and the text still
    // arrived via the post-and-edit fallback.
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(markdownOf(postSpy.mock.calls.at(-1)?.[1])).toContain("hello");
  });
});

describe("native streaming outgoing mention resolution", () => {
  function createMentionStreamAdapter() {
    const state = createMockState();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    (adapter as unknown as { chat: ChatInstance | null }).chat =
      createMockChatInstance({ state });
    const append = vi.fn().mockResolvedValue({ ok: true });
    const stop = vi.fn().mockResolvedValue({
      ok: true,
      ts: "1234567890.111111",
    });
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop })
    );
    return { adapter, append, state };
  }

  function appendedText(append: ReturnType<typeof vi.fn>): string {
    return append.mock.calls
      .map(
        (call) => (call[0] as { markdown_text?: string }).markdown_text ?? ""
      )
      .join("");
  }

  it("resolves cached @name mentions on the native streaming path", async () => {
    const { adapter, append, state } = createMentionStreamAdapter();
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_1");

    async function* stream() {
      yield "Thanks, @alice";
    }

    await adapter.stream("slack:D123:1234567890.000000", stream());

    expect(appendedText(append)).toBe("Thanks, <@U_ALICE_1>");
  });

  it("mentions bare user IDs on the native streaming path", async () => {
    const { adapter, append } = createMentionStreamAdapter();

    async function* stream() {
      yield "Hi @U098E8E5WRZ, @W01";
      yield "23ABCD-san and `@U098E8E5WRZ`\n";
      yield "```\n@U098E8E5WRZ\n```\n";
    }

    await adapter.stream("slack:D123:1234567890.000000", stream());

    expect(appendedText(append)).toBe(
      "Hi <@U098E8E5WRZ>, <@W0123ABCD>-san and `@U098E8E5WRZ`\n```\n@U098E8E5WRZ\n```\n"
    );
  });

  it("resolves mentions that span source chunks", async () => {
    const { adapter, append, state } = createMentionStreamAdapter();
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_1");

    async function* stream() {
      yield "Thanks, @ali";
      yield "ce";
    }

    await adapter.stream("slack:D123:1234567890.000000", stream());

    expect(appendedText(append)).toBe("Thanks, <@U_ALICE_1>");
  });

  it("resolves mentions on lines committed mid-stream", async () => {
    const { adapter, append, state } = createMentionStreamAdapter();
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_1");

    async function* stream() {
      yield "Hi @alice\nmore ";
      yield "text";
    }

    await adapter.stream("slack:D123:1234567890.000000", stream());

    // The completed line flushes before the stream ends, already resolved.
    expect(
      (append.mock.calls[0][0] as { markdown_text?: string }).markdown_text
    ).toBe("Hi <@U_ALICE_1>\n");
    expect(appendedText(append)).toBe("Hi <@U_ALICE_1>\nmore text");
  });

  it("leaves ambiguous mentions as plain text", async () => {
    const { adapter, append, state } = createMentionStreamAdapter();
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_1");
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_2");

    async function* stream() {
      yield "hey @alice";
    }

    await adapter.stream("slack:D123:1234567890.000000", stream());

    expect(appendedText(append)).toBe("hey @alice");
  });

  it("disambiguates ambiguous mentions using thread participants", async () => {
    const { adapter, append, state } = createMentionStreamAdapter();
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_1");
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_2");
    await state.appendToList(
      "slack:thread-participants:slack:D123:1234567890.000000",
      "U_ALICE_2"
    );

    async function* stream() {
      yield "hey @alice";
    }

    await adapter.stream("slack:D123:1234567890.000000", stream());

    expect(appendedText(append)).toBe("hey <@U_ALICE_2>");
  });

  it("keeps mentions literal inside code fences", async () => {
    const { adapter, append, state } = createMentionStreamAdapter();
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_1");

    async function* stream() {
      yield "```\n@alice\n```\nping @alice";
    }

    await adapter.stream("slack:D123:1234567890.000000", stream());

    expect(appendedText(append)).toBe("```\n@alice\n```\nping <@U_ALICE_1>");
  });
});

describe("reply footers", () => {
  const threadId = "slack:D123:123.456";
  function setup(footer: SlackAdapterConfig["footer"]) {
    return createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "test",
      footer,
      logger: mockLogger,
      feedbackButtons: true,
    });
  }

  it("keeps the message body and notification text on posts and edits", async () => {
    const adapter = setup("View logs");
    const post = vi.fn().mockResolvedValue({ ok: true, ts: "1" });
    const update = vi.fn().mockResolvedValue({ ok: true, ts: "1" });
    mockClientMethod(adapter, "chat.postMessage", post);
    mockClientMethod(adapter, "chat.update", update);
    await adapter.postMessage(threadId, "*Starting*");
    await adapter.editMessage(threadId, "1", { markdown: "**Done**" });
    const footer = {
      type: "context",
      elements: [{ type: "mrkdwn", text: "View logs" }],
    };
    expect(post.mock.calls[0][0]).toMatchObject({
      text: "*Starting*",
      blocks: [{ type: "section", text: { text: "*Starting*" } }, footer],
    });
    expect(update.mock.calls[0][0]).toMatchObject({
      text: "**Done**",
      blocks: [{ type: "markdown", text: "**Done**" }, footer],
    });
  });

  it("places the footer between caller blocks and feedback on the final segment only", async () => {
    const adapter = setup(async ({ threadId: id }) => id);
    const stop = vi.fn().mockResolvedValue({ ok: true, ts: "1" });
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn(() => ({
        ts: "1",
        append: vi.fn().mockResolvedValue({ ok: true }),
        stop,
      }))
    );
    async function* stream() {
      yield "first\n\n".repeat(1800);
      yield "done";
    }
    const divider = { type: "divider" };
    await adapter.stream(threadId, stream(), { stopBlocks: [divider] });
    expect(stop).toHaveBeenCalledTimes(2);
    expect(stop.mock.calls[0][0].blocks).toBeUndefined();
    expect(stop.mock.calls[1][0].blocks).toMatchObject([
      divider,
      { type: "context", elements: [{ text: threadId }] },
      { type: "context_actions" },
    ]);
  });

  it("keeps the full Markdown block when the notification preview must be shorter", async () => {
    const adapter = setup("Details");
    const update = vi.fn().mockResolvedValue({ ok: true, ts: "1" });
    mockClientMethod(adapter, "chat.update", update);
    const markdown = "x".repeat(12000);
    await adapter.editMessage(threadId, "1", { markdown });
    const [body] = update.mock.calls[0];
    expect(body.text.length).toBeLessThanOrEqual(4000);
    expect(body.blocks).toMatchObject([
      { type: "markdown", text: markdown },
      { type: "context" },
    ]);
  });

  it("preserves raw text too long for a section", async () => {
    const adapter = setup("Details");
    const post = vi.fn().mockResolvedValue({ ok: true, ts: "1" });
    mockClientMethod(adapter, "chat.postMessage", post);
    const text = "a".repeat(3001);
    await adapter.postMessage(threadId, text);
    expect(post.mock.calls[0][0].text).toBe(text);
    expect(post.mock.calls[0][0].blocks).toBeUndefined();
  });

  it("doesn't report partial usage when a fallback stream is interrupted", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test",
      signingSecret: "test",
      footer: ({ model }) => model ?? null,
      nativeStreaming: false,
      logger: mockLogger,
    });
    const post = vi.fn().mockResolvedValue({ ok: true, ts: "1" });
    const update = vi.fn().mockResolvedValue({ ok: true, ts: "1" });
    mockClientMethod(adapter, "chat.postMessage", post);
    mockClientMethod(adapter, "chat.update", update);
    const controller = new AbortController();
    const thread = new ThreadImpl({
      adapter,
      id: threadId,
      channelId: "slack:D123",
      stateAdapter: createMockState(),
      signal: controller.signal,
    });
    async function* stream() {
      yield "First step";
      yield { type: "finish-step", response: { modelId: "test" } };
      controller.abort();
      yield "Second step";
    }
    await thread.post(stream());
    expect(update.mock.calls.at(-1)?.[0]).toMatchObject({
      markdown_text: "First step",
    });
    expect(update.mock.calls.at(-1)?.[0].blocks).toBeUndefined();
  });

  it("sends the original message if Slack rejects footer blocks", async () => {
    const adapter = setup("Details");
    const post = vi
      .fn()
      .mockRejectedValueOnce({
        code: "slack_webapi_platform_error",
        data: { error: "invalid_blocks" },
      })
      .mockResolvedValue({ ok: true, ts: "1" });
    mockClientMethod(adapter, "chat.postMessage", post);
    await adapter.postMessage(threadId, { markdown: "**Hello**" });
    expect(post.mock.calls[0][0].blocks.at(-1)).toMatchObject({
      type: "context",
    });
    expect(post.mock.calls[1][0]).toMatchObject({ markdown_text: "**Hello**" });
    expect(post.mock.calls[1][0].blocks).toBeUndefined();
  });
});

describe("feedbackButtons", () => {
  function createStreamAdapter(
    feedbackButtons?: SlackAdapterConfig["feedbackButtons"]
  ) {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
      ...(feedbackButtons !== undefined ? { feedbackButtons } : {}),
    });
    const append = vi.fn().mockResolvedValue({ ok: true });
    const stop = vi
      .fn()
      .mockResolvedValue({ ok: true, ts: "1234567890.111111" });
    mockClientMethod(
      adapter,
      "chatStream",
      vi.fn().mockReturnValue({ append, stop, ts: undefined })
    );
    return { adapter, append, stop };
  }

  async function* helloStream() {
    yield "hello";
  }

  it("appends a feedback context_actions block on stream stop", async () => {
    const { adapter, stop } = createStreamAdapter(true);

    await adapter.stream("slack:D123:1234567890.000000", helloStream());

    const [arg] = stop.mock.calls[0];
    expect(arg.blocks).toEqual([
      expect.objectContaining({
        type: "context_actions",
        elements: [
          expect.objectContaining({
            type: "feedback_buttons",
            action_id: "message_feedback",
            positive_button: expect.objectContaining({ value: "positive" }),
            negative_button: expect.objectContaining({ value: "negative" }),
          }),
        ],
      }),
    ]);
  });

  it("honors custom labels, values, and action id", async () => {
    const { adapter, stop } = createStreamAdapter({
      actionId: "ai_feedback",
      negativeLabel: "Nope",
      negativeValue: "down",
      positiveLabel: "Nice",
      positiveValue: "up",
    });

    await adapter.stream("slack:D123:1234567890.000000", helloStream());

    const [arg] = stop.mock.calls[0];
    const element = arg.blocks[0].elements[0];
    expect(element.action_id).toBe("ai_feedback");
    expect(element.positive_button).toEqual({
      text: { type: "plain_text", text: "Nice" },
      value: "up",
    });
    expect(element.negative_button).toEqual({
      text: { type: "plain_text", text: "Nope" },
      value: "down",
    });
  });

  it("places feedback buttons after caller stopBlocks", async () => {
    const { adapter, stop } = createStreamAdapter(true);
    const endWith = { type: "actions", elements: [] };

    await adapter.stream("slack:D123:1234567890.000000", helloStream(), {
      stopBlocks: [endWith],
    });

    const [arg] = stop.mock.calls[0];
    expect(arg.blocks).toHaveLength(2);
    expect(arg.blocks[0]).toEqual(endWith);
    expect(arg.blocks[1].type).toBe("context_actions");
  });

  it("attaches no blocks when unconfigured", async () => {
    const { adapter, stop } = createStreamAdapter();

    await adapter.stream("slack:D123:1234567890.000000", helloStream());

    const [arg] = stop.mock.calls[0];
    expect(arg.blocks).toBeUndefined();
  });

  it("routes feedback button clicks through onAction", async () => {
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    const mockChat = createMockChatInstance({ state: createMockState() });
    await adapter.initialize(mockChat);

    const payload = {
      type: "block_actions",
      user: { id: "U1", username: "user" },
      trigger_id: "trigger-1",
      channel: { id: "D123", name: "dm" },
      container: {
        type: "message",
        message_ts: "1234567890.111111",
        channel_id: "D123",
      },
      message: { ts: "1234567890.111111", thread_ts: "1234567890.000000" },
      actions: [
        {
          type: "feedback_buttons",
          action_id: "message_feedback",
          value: "positive",
          action_ts: "1234567891.000000",
        },
      ],
    };
    const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const response = await adapter.handleWebhook(
      createWebhookRequest(body, "test-signing-secret", {
        contentType: "application/x-www-form-urlencoded",
      })
    );

    expect(response.status).toBe(200);
    expect(mockChat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "message_feedback",
        value: "positive",
        threadId: "slack:D123:1234567890.000000",
      }),
      undefined
    );
  });

  it("exposes buildFeedbackButtonsBlock defaults", () => {
    expect(buildFeedbackButtonsBlock()).toEqual({
      type: "context_actions",
      elements: [
        {
          type: "feedback_buttons",
          action_id: "message_feedback",
          positive_button: {
            text: { type: "plain_text", text: "Good response" },
            value: "positive",
          },
          negative_button: {
            text: { type: "plain_text", text: "Bad response" },
            value: "negative",
          },
        },
      ],
    });
  });
});

describe("scheduleMessage with empty threadTs", () => {
  it("normalizes empty threadTs to undefined", async () => {
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });

    mockClientMethod(
      adapter,
      "chat.scheduleMessage",
      vi.fn().mockResolvedValue({
        ok: true,
        scheduled_message_id: "Q123",
        post_at: Math.floor(Date.now() / 1000) + 3600,
      })
    );

    const futureDate = new Date(Date.now() + 3600 * 1000);
    await adapter.scheduleMessage("slack:C123:", "Scheduled msg", {
      postAt: futureDate,
    });

    const client = getClient(adapter);
    expect(client.chat.scheduleMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        thread_ts: undefined,
      })
    );
  });
});
describe("getUser", () => {
  it("should return user info with email and avatar", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: {
          is_bot: false,
          name: "alice",
          real_name: "Alice Smith",
          profile: {
            display_name: "Alice",
            real_name: "Alice Smith",
            email: "alice@example.com",
            image_192: "https://example.com/alice.png",
          },
        },
      })
    );

    const user = await adapter.getUser("U123456");
    expect(user).not.toBeNull();
    expect(user?.fullName).toBe("Alice Smith");
    expect(user?.userName).toBe("Alice");
    expect(user?.email).toBe("alice@example.com");
    expect(user?.avatarUrl).toBe("https://example.com/alice.png");
    expect(user?.isBot).toBe(false);
    expect(user?.userId).toBe("U123456");
  });

  it("should return null when API fails", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockRejectedValue(new Error("API error"))
    );

    const user = await adapter.getUser("U_UNKNOWN");
    expect(user).toBeNull();
  });

  it("should return null when user not found", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockRejectedValue(new Error("user_not_found"))
    );

    const user = await adapter.getUser("U_NOTFOUND");
    expect(user).toBeNull();
  });

  it("should return isBot true for bot users", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: {
          is_bot: true,
          name: "mybot",
          real_name: "My Bot",
          profile: {
            display_name: "Bot",
            real_name: "My Bot",
            image_192: "https://example.com/bot.png",
          },
        },
      })
    );

    const user = await adapter.getUser("UBOT123");
    expect(user).not.toBeNull();
    expect(user?.isBot).toBe(true);
  });

  it("should fall through to real_name when display_name is empty", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: {
          is_bot: false,
          name: "alice",
          real_name: "Alice Smith",
          profile: {
            display_name: "",
            real_name: "Alice Smith",
            email: "alice@example.com",
            image_192: "https://example.com/alice.png",
          },
        },
      })
    );

    const user = await adapter.getUser("U_PARTIAL");
    expect(user).not.toBeNull();
    expect(user?.fullName).toBe("Alice Smith");
    expect(user?.userName).toBe("Alice Smith");
  });

  it("should call users.info with correct user ID", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    const usersInfoMock = vi.fn().mockResolvedValue({
      ok: true,
      user: {
        is_bot: false,
        name: "alice",
        real_name: "Alice",
        profile: {
          display_name: "Alice",
          real_name: "Alice",
        },
      },
    });
    mockClientMethod(adapter, "users.info", usersInfoMock);

    await adapter.getUser("U_VERIFY");
    expect(usersInfoMock).toHaveBeenCalledWith(
      expect.objectContaining({ user: "U_VERIFY" })
    );
  });

  it("should return cached user without hitting API", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);

    state.cache.set("slack:user:U_CACHED", {
      avatarUrl: "https://example.com/cached.png",
      displayName: "Cached User",
      email: "cached@example.com",
      isBot: false,
      realName: "Cached User Full",
    });

    const usersInfoMock = vi.fn();
    mockClientMethod(adapter, "users.info", usersInfoMock);

    const user = await adapter.getUser("U_CACHED");
    expect(user).not.toBeNull();
    expect(user?.fullName).toBe("Cached User Full");
    expect(user?.userName).toBe("Cached User");
    expect(user?.email).toBe("cached@example.com");
    expect(usersInfoMock).not.toHaveBeenCalled();
  });
});
describe("link unfurl enrichment", () => {
  const secret = "test-signing-secret";

  it("should enrich links with metadata from attachments", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );

    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        channel: "C123",
        ts: "1234567890.123456",
        text: "Check out <https://example.com/article>",
        user: "U_USER",
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "Check out " },
                  { type: "link", url: "https://example.com/article" },
                ],
              },
            ],
          },
        ],
        attachments: [
          {
            from_url: "https://example.com/article",
            title: "Example Article",
            text: "An interesting article about testing",
            image_url: "https://example.com/og-image.png",
            service_name: "Example",
          },
        ],
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance).toHaveDispatched("processMessage");
    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2] as () => Promise<{
      links: Array<{
        url: string;
        title?: string;
        description?: string;
        imageUrl?: string;
        siteName?: string;
      }>;
    }>;
    const msg = await factory();

    expect(msg.links).toHaveLength(1);
    expect(msg.links[0].url).toBe("https://example.com/article");
    expect(msg.links[0].title).toBe("Example Article");
    expect(msg.links[0].description).toBe(
      "An interesting article about testing"
    );
    expect(msg.links[0].imageUrl).toBe("https://example.com/og-image.png");
    expect(msg.links[0].siteName).toBe("Example");
  });

  it("should extract links from attachments even without blocks", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );

    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        channel: "C123",
        ts: "1234567890.123456",
        text: "https://github.com/vercel/chat",
        user: "U_USER",
        attachments: [
          {
            from_url: "https://github.com/vercel/chat",
            title: "vercel/chat",
            text: "Chat SDK for building bots",
            service_name: "GitHub",
            service_icon: "https://github.githubassets.com/favicon.ico",
          },
        ],
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2] as () => Promise<{
      links: Array<{ url: string; title?: string; siteName?: string }>;
    }>;
    const msg = await factory();

    expect(msg.links).toHaveLength(1);
    expect(msg.links[0].title).toBe("vercel/chat");
    expect(msg.links[0].siteName).toBe("GitHub");
  });

  it("should return bare links when no attachments present", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      unfurlWaitMs: 0,
    });
    await adapter.initialize(chatInstance);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );

    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        channel: "C123",
        ts: "1234567890.123456",
        text: "Check out <https://example.com>",
        user: "U_USER",
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "link", url: "https://example.com" }],
              },
            ],
          },
        ],
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2] as () => Promise<{
      links: Array<{ url: string; title?: string }>;
    }>;
    const msg = await factory();

    expect(msg.links).toHaveLength(1);
    expect(msg.links[0].url).toBe("https://example.com");
    expect(msg.links[0].title).toBeUndefined();
  });

  it("parses bracketed links from text and bounds their length", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      unfurlWaitMs: 0,
    });
    await adapter.initialize(chatInstance);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );

    const overLong = `https://example.com/${"a".repeat(4000)}`;
    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        channel: "C123",
        ts: "1234567890.123456",
        text: `ok <https://example.com/x> and <${overLong}>`,
        user: "U_USER",
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2] as () => Promise<{
      links: Array<{ url: string }>;
    }>;
    const msg = await factory();

    const urls = msg.links.map((l) => l.url);
    expect(urls).toContain("https://example.com/x");
    expect(urls).not.toContain(overLong);
  });

  it("should match unfurl metadata with trailing slash differences", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({ ok: true, user: { name: "testuser" } })
    );

    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        channel: "C123",
        ts: "1234567890.123456",
        text: "<https://example.com>",
        user: "U_USER",
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "link", url: "https://example.com" }],
              },
            ],
          },
        ],
        attachments: [
          {
            from_url: "https://example.com/",
            title: "Example",
            text: "Welcome",
          },
        ],
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    const factory = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0][2] as () => Promise<{
      links: Array<{ url: string; title?: string }>;
    }>;
    const msg = await factory();

    const mainLink = msg.links.find(
      (l: { url: string }) => l.url === "https://example.com"
    );
    expect(mainLink?.title).toBe("Example");
  });

  it("should not re-dispatch message_changed as a new message", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        subtype: "message_changed",
        hidden: true,
        channel: "C123",
        ts: "1234567891.000000",
        message: {
          type: "message",
          user: "U_USER",
          text: "https://example.com",
          ts: "1234567890.123456",
          attachments: [
            {
              from_url: "https://example.com",
              title: "Example Site",
              text: "Welcome to Example",
            },
          ],
        },
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance).not.toHaveDispatched("processMessage");
    expect(chatInstance.processMessageUpdated).not.toHaveBeenCalled();
  });

  it("should ignore hidden message_changed without unfurl attachments", async () => {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);

    const body = JSON.stringify({
      type: "event_callback",
      event: {
        type: "message",
        subtype: "message_changed",
        hidden: true,
        channel: "C123",
        ts: "1234567891.000000",
        message: {
          type: "message",
          user: "U_USER",
          text: "edited text",
          ts: "1234567890.123456",
          edited: { user: "U_USER", ts: "1234567891.000000" },
        },
      },
    });

    const request = createWebhookRequest(body, secret);
    await adapter.handleWebhook(request);

    expect(chatInstance).not.toHaveDispatched("processMessage");
    expect(chatInstance.processMessageUpdated).not.toHaveBeenCalled();
  });
});

describe("subclass extensibility", () => {
  it("exposes protected members and methods to subclasses", () => {
    class TestSubclass extends SlackAdapter {
      checkAccess() {
        // Compile-time check: if any of these revert to `private`, this fails to type-check.
        return [
          this.logger,
          this.formatConverter,
          this.verifySignature,
        ] as const;
      }
    }
    expect(TestSubclass.prototype.checkAccess).toBeInstanceOf(Function);
  });
});

// ============================================================================
// Enterprise Grid: socket mode token resolution
// ============================================================================

describe("socket mode - multi-workspace token resolution", () => {
  const messageEvent = {
    type: "message",
    user: "U_USER",
    channel: "C123",
    text: "hello from socket",
    ts: "1234567890.123456",
  };

  interface SocketRoutingAdapter {
    resolveTokenForTeam(
      installationId: string,
      isEnterpriseInstall?: boolean
    ): Promise<unknown>;
    routeSocketEvent(
      body: Record<string, unknown>,
      eventType: string,
      ack: (response?: Record<string, unknown>) => Promise<void>
    ): Promise<void>;
  }

  async function createMultiWorkspaceAdapter() {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);
    const routing = adapter as unknown as SocketRoutingAdapter;
    const resolveSpy = vi.spyOn(
      routing as {
        resolveTokenForTeam: SocketRoutingAdapter["resolveTokenForTeam"];
      },
      "resolveTokenForTeam"
    );
    return { adapter, chatInstance, routing, resolveSpy };
  }

  it("resolves the per-workspace token for events_api", async () => {
    const { adapter, chatInstance, routing, resolveSpy } =
      await createMultiWorkspaceAdapter();
    await adapter.setInstallation("T_SOCK_1", {
      botToken: "xoxb-sock-token",
      botUserId: "U_BOT_SOCK",
    });

    await routing.routeSocketEvent(
      { team_id: "T_SOCK_1", event: messageEvent },
      "events_api",
      vi.fn().mockResolvedValue(undefined)
    );

    expect(resolveSpy).toHaveBeenCalledWith("T_SOCK_1", false);
    expect(chatInstance).toHaveDispatched("processMessage");
  });

  it("resolves org-wide installs by enterprise_id for events_api", async () => {
    const { adapter, chatInstance, routing, resolveSpy } =
      await createMultiWorkspaceAdapter();
    await adapter.setInstallation("E_ORG_1", {
      botToken: "xoxb-org-token",
      botUserId: "U_BOT_ORG",
      isEnterpriseInstall: true,
    });

    await routing.routeSocketEvent(
      {
        team_id: "T_ANY",
        enterprise_id: "E_ORG_1",
        is_enterprise_install: true,
        event: messageEvent,
      },
      "events_api",
      vi.fn().mockResolvedValue(undefined)
    );

    expect(resolveSpy).toHaveBeenCalledWith("E_ORG_1", true);
    expect(chatInstance).toHaveDispatched("processMessage");
  });

  it("drops events_api events when no installation is found", async () => {
    const { chatInstance, routing } = await createMultiWorkspaceAdapter();

    await routing.routeSocketEvent(
      { team_id: "T_UNKNOWN", event: messageEvent },
      "events_api",
      vi.fn().mockResolvedValue(undefined)
    );

    expect(chatInstance).not.toHaveDispatched("processMessage");
  });

  it("resolves tokens for slash_commands with boolean is_enterprise_install", async () => {
    const { adapter, chatInstance, routing, resolveSpy } =
      await createMultiWorkspaceAdapter();
    mockUserLookup(adapter);
    await adapter.setInstallation("E_ORG_1", {
      botToken: "xoxb-org-token",
      isEnterpriseInstall: true,
    });

    await routing.routeSocketEvent(
      {
        command: "/test",
        text: "arg1",
        user_id: "U_USER",
        channel_id: "C123",
        team_id: "T_ANY",
        enterprise_id: "E_ORG_1",
        // Socket mode delivers form fields as JSON, so this arrives boolean
        is_enterprise_install: true,
      },
      "slash_commands",
      vi.fn().mockResolvedValue(undefined)
    );

    await vi.waitFor(() => {
      expect(chatInstance).toHaveDispatched("processSlashCommand");
    });
    expect(resolveSpy).toHaveBeenCalledWith("E_ORG_1", true);
  });

  it("resolves tokens for interactive payloads", async () => {
    const { adapter, chatInstance, routing, resolveSpy } =
      await createMultiWorkspaceAdapter();
    await adapter.setInstallation("T_SOCK_2", {
      botToken: "xoxb-sock-token-2",
    });

    await routing.routeSocketEvent(
      {
        type: "block_actions",
        team: { id: "T_SOCK_2" },
        actions: [{ type: "button", action_id: "test_action", value: "v" }],
        channel: { id: "C123", name: "test" },
        container: {
          type: "message",
          message_ts: "1234567890.123456",
          channel_id: "C123",
        },
        message: { ts: "1234567890.123456" },
        trigger_id: "trigger123",
        user: { id: "U_USER", username: "testuser" },
      },
      "interactive",
      vi.fn().mockResolvedValue(undefined)
    );

    expect(resolveSpy).toHaveBeenCalledWith("T_SOCK_2", false);
    expect(chatInstance).toHaveDispatched("processAction");
  });

  it("runs a Slack Connect view_submission under the installation the view names", async () => {
    const { adapter, chatInstance, routing } =
      await createMultiWorkspaceAdapter();
    await adapter.setInstallation("T00FAKE00AA", {
      botToken: "xoxb-installed",
    });
    await adapter.setInstallation("T00FAKE00BB", {
      botToken: "xoxb-submitter",
    });
    const observed = vi.fn();
    chatInstance.processModalSubmit = vi.fn(async () => {
      observed(adapter.currentInstallation);
      return undefined;
    });

    await routing.routeSocketEvent(
      slackConnectViewSubmission,
      "interactive",
      vi.fn().mockResolvedValue(undefined)
    );

    expect(observed).toHaveBeenCalledExactlyOnceWith({
      installationId: "T00FAKE00AA",
      botToken: "xoxb-installed",
    });
  });

  it("falls back to the team without a warning when the view's ID isn't stored", async () => {
    const logger = createMockLogger();
    const chatInstance = createMockChatInstance({ state: createMockState() });
    const adapter = createSlackAdapter({
      signingSecret: "test-signing-secret",
      logger,
    });
    await adapter.initialize(chatInstance);
    await adapter.setInstallation("T00FAKE00BB", {
      botToken: "xoxb-submitter",
    });
    const observed = vi.fn();
    chatInstance.processModalSubmit = vi.fn(async () => {
      observed(adapter.currentInstallation);
      return undefined;
    });

    await (adapter as unknown as SocketRoutingAdapter).routeSocketEvent(
      slackConnectViewSubmission,
      "interactive",
      vi.fn().mockResolvedValue(undefined)
    );

    expect(observed).toHaveBeenCalledExactlyOnceWith({
      installationId: "T00FAKE00BB",
      botToken: "xoxb-submitter",
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("drops a Slack Connect view_submission when the lookup for the view's ID fails", async () => {
    const { adapter, chatInstance, routing } =
      await createMultiWorkspaceAdapter();
    await adapter.setInstallation("T00FAKE00BB", {
      botToken: "xoxb-submitter",
    });
    const getInstallation = adapter.getInstallation.bind(adapter);
    const lookups = vi
      .spyOn(adapter, "getInstallation")
      .mockImplementation((teamId) =>
        teamId === "T00FAKE00AA"
          ? Promise.reject(new Error("state read timed out"))
          : getInstallation(teamId)
      );
    const ack = vi.fn().mockResolvedValue(undefined);

    await routing.routeSocketEvent(
      slackConnectViewSubmission,
      "interactive",
      ack
    );

    expect(lookups.mock.calls).toEqual([["T00FAKE00AA"]]);
    expect(chatInstance).not.toHaveDispatched("processModalSubmit");
    expect(ack).toHaveBeenCalledOnce();
  });

  it("drops socket interactive payloads with no installation", async () => {
    const { chatInstance, routing, resolveSpy } =
      await createMultiWorkspaceAdapter();
    const ack = vi.fn().mockResolvedValue(undefined);

    await routing.routeSocketEvent(
      {
        type: "block_actions",
        team: { id: "T_UNKNOWN" },
        actions: [{ type: "button", action_id: "test_action", value: "v" }],
        channel: { id: "C123", name: "test" },
        message: { ts: "1234567890.123456" },
        user: { id: "U_USER", username: "testuser" },
      },
      "interactive",
      ack
    );

    expect(resolveSpy).toHaveBeenCalledWith("T_UNKNOWN", false);
    expect(chatInstance).not.toHaveDispatched("processAction");
    expect(ack).toHaveBeenCalledOnce();
  });
});

// ============================================================================
// Enterprise Grid: installation-scoped caches
// ============================================================================

describe("installation-scoped caches", () => {
  interface CacheTestAdapter {
    _client: {
      conversations: { info: unknown };
      users: { info: unknown };
    };
    enrichLinks(
      links: Array<{ url: string; title?: string }>,
      channelId?: string,
      messageTs?: string
    ): Promise<Array<{ url: string; title?: string }>>;
    handleMessageChanged(event: SlackEvent): void;
    handleUserChange(event: {
      type: string;
      user: { id: string };
    }): Promise<void>;
    lookupChannel(channelId: string): Promise<string>;
    lookupUser(userId: string): Promise<{ displayName: string } | null>;
    requestContext: {
      run<T>(ctx: { token: string; installationId?: string }, fn: () => T): T;
    };
    resolveOutgoingMentions(text: string, threadId: string): Promise<string>;
    withBotToken<T>(
      token: string,
      fn: () => T,
      options?: { installationId?: string }
    ): T;
  }

  async function createCacheAdapter() {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);
    const internals = adapter as unknown as CacheTestAdapter;
    const usersInfoMock = vi.fn().mockResolvedValue({
      user: {
        name: "alice",
        profile: { display_name: "Alice", real_name: "Alice Example" },
        real_name: "Alice Example",
      },
    });
    internals._client.users.info = usersInfoMock;
    const conversationsInfoMock = vi.fn().mockResolvedValue({
      channel: { name: "general" },
    });
    internals._client.conversations.info = conversationsInfoMock;
    return { conversationsInfoMock, internals, state, usersInfoMock };
  }

  it("shares concurrent profile lookups only for the same installation and user", async () => {
    const { internals, usersInfoMock } = await createCacheAdapter();
    usersInfoMock.mockImplementation(({ token, user }) => ({
      user: { name: `${token === "xoxb-a" ? "A" : "B"}-${user}` },
    }));
    const lookup = (team: string, user: string) =>
      internals.withBotToken(`xoxb-${team}`, () => internals.lookupUser(user), {
        installationId: team,
      });

    const profiles = await Promise.all([
      lookup("a", "U1"),
      lookup("a", "U1"),
      lookup("b", "U1"),
      lookup("a", "U2"),
    ]);

    expect(profiles.map((profile) => profile?.displayName)).toEqual([
      "A-U1",
      "A-U1",
      "B-U1",
      "A-U2",
    ]);
    expect(usersInfoMock).toHaveBeenCalledTimes(3);
  });

  it("does not share unscoped withBotToken lookups across callbacks", async () => {
    const { internals, usersInfoMock } = await createCacheAdapter();
    await Promise.all([
      internals.withBotToken("xoxb-a", () => internals.lookupUser("U1")),
      internals.withBotToken("xoxb-b", () => internals.lookupUser("U1")),
    ]);
    expect(usersInfoMock).toHaveBeenCalledTimes(2);
  });

  it("retries after a shared users.info call fails", async () => {
    const { internals, usersInfoMock } = await createCacheAdapter();
    usersInfoMock.mockRejectedValueOnce(new Error("unavailable"));
    await internals.withBotToken(
      "xoxb-a",
      async () => {
        const lookup = () => internals.lookupUser("U1");
        await expect(Promise.all([lookup(), lookup()])).resolves.toEqual([
          null,
          null,
        ]);
        await expect(lookup()).resolves.toMatchObject({ displayName: "Alice" });
        expect(usersInfoMock).toHaveBeenCalledTimes(2);
      },
      { installationId: "T_A" }
    );
  });

  it("drops a pending lookup on user_change without caching the old profile", async () => {
    const { internals, usersInfoMock, state } = await createCacheAdapter();
    const stale = Promise.withResolvers<{ user: { name: string } }>();
    usersInfoMock.mockReturnValueOnce(stale.promise);
    await internals.withBotToken(
      "xoxb-a",
      async () => {
        const first = internals.lookupUser("U1");
        await vi.waitFor(() => expect(usersInfoMock).toHaveBeenCalledOnce());
        await internals.handleUserChange({
          type: "user_change",
          user: { id: "U1" },
        });
        const second = internals.lookupUser("U1");
        stale.resolve({ user: { name: "Old" } });
        await expect(first).resolves.toMatchObject({ displayName: "Old" });
        await expect(second).resolves.toMatchObject({ displayName: "Alice" });
        expect(await state.getList("slack:user-by-name:T_A:old")).toEqual([]);
        expect(await state.get("slack:user:T_A:U1")).toMatchObject({
          displayName: "Alice",
        });
      },
      { installationId: "T_A" }
    );
  });

  it("scopes the user profile cache by installation", async () => {
    const { internals, state, usersInfoMock } = await createCacheAdapter();

    await internals.requestContext.run(
      { token: "xoxb-team-a", installationId: "T_A" },
      () => internals.lookupUser("U1")
    );
    await internals.requestContext.run(
      { token: "xoxb-team-b", installationId: "T_B" },
      () => internals.lookupUser("U1")
    );

    // Each installation fetched and cached independently
    expect(usersInfoMock).toHaveBeenCalledTimes(2);
    expect(await state.get("slack:user:T_A:U1")).not.toBeNull();
    expect(await state.get("slack:user:T_B:U1")).not.toBeNull();
    expect(await state.get("slack:user:U1")).toBeNull();
  });

  it("scopes the channel-name cache by installation", async () => {
    const { conversationsInfoMock, internals, state } =
      await createCacheAdapter();
    conversationsInfoMock
      .mockResolvedValueOnce({ channel: { name: "team-a-private" } })
      .mockResolvedValueOnce({ channel: { name: "team-b-general" } });

    await expect(
      internals.requestContext.run(
        { token: "xoxb-team-a", installationId: "T_A" },
        () => internals.lookupChannel("C1")
      )
    ).resolves.toBe("team-a-private");
    await expect(
      internals.requestContext.run(
        { token: "xoxb-team-b", installationId: "T_B" },
        () => internals.lookupChannel("C1")
      )
    ).resolves.toBe("team-b-general");

    expect(conversationsInfoMock).toHaveBeenCalledTimes(2);
    expect(await state.get("slack:channel:T_A:C1")).toEqual({
      name: "team-a-private",
    });
    expect(await state.get("slack:channel:T_B:C1")).toEqual({
      name: "team-b-general",
    });
    expect(await state.get("slack:channel:C1")).toBeNull();
  });

  it("uses unscoped keys without a request context (single-workspace)", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-single-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));
    const internals = adapter as unknown as CacheTestAdapter;
    internals._client.users.info = vi.fn().mockResolvedValue({
      user: {
        name: "alice",
        profile: { display_name: "Alice", real_name: "Alice Example" },
        real_name: "Alice Example",
      },
    });

    const users = await Promise.all([
      adapter.getUser("U1"),
      adapter.getUser("U1"),
    ]);
    expect(users.map((user) => user?.userName)).toEqual(["Alice", "Alice"]);
    expect(internals._client.users.info).toHaveBeenCalledOnce();
    expect(await state.get("slack:user:U1")).not.toBeNull();
  });

  it("scopes the cache under withBotToken when installationId is passed", async () => {
    const { internals, state, usersInfoMock } = await createCacheAdapter();

    await internals.withBotToken(
      "xoxb-team-a",
      () => internals.lookupUser("U1"),
      { installationId: "T_A" }
    );

    expect(usersInfoMock).toHaveBeenCalledTimes(1);
    expect(await state.get("slack:user:T_A:U1")).not.toBeNull();
    expect(await state.get("slack:user:U1")).toBeNull();
  });

  it("uses unscoped keys under withBotToken without installationId", async () => {
    const { internals, state } = await createCacheAdapter();

    await internals.withBotToken("xoxb-token", () =>
      internals.lookupUser("U1")
    );

    expect(await state.get("slack:user:U1")).not.toBeNull();
  });

  it("scopes the display-name reverse index by installation", async () => {
    const { internals, state } = await createCacheAdapter();

    await internals.requestContext.run(
      { token: "xoxb-team-a", installationId: "T_A" },
      () => internals.lookupUser("U1")
    );

    expect(await state.getList("slack:user-by-name:T_A:alice")).toContain("U1");
    expect(await state.getList("slack:user-by-name:alice")).toHaveLength(0);
  });

  it("scopes unfurl metadata by installation and channel", async () => {
    const { internals, state } = await createCacheAdapter();
    const message = {
      type: "message",
      subtype: "message_changed",
      hidden: true,
      channel: "C1",
      ts: "1234567890.123456",
      message: {
        type: "message",
        channel: "C1",
        ts: "1111111111.111111",
        attachments: [
          {
            from_url: "https://example.com/shared",
            title: "Team A",
          },
        ],
      },
    } satisfies SlackEvent;

    internals.requestContext.run(
      { token: "xoxb-team-a", installationId: "T_A" },
      () => internals.handleMessageChanged(message)
    );
    internals.requestContext.run(
      { token: "xoxb-team-b", installationId: "T_B" },
      () =>
        internals.handleMessageChanged({
          ...message,
          channel: "C2",
          message: {
            ...message.message,
            channel: "C2",
            attachments: [
              {
                from_url: "https://example.com/shared",
                title: "Team B",
              },
            ],
          },
        })
    );

    await vi.waitFor(async () => {
      expect(
        await state.get("slack:unfurls:T_A:C1:1111111111.111111")
      ).not.toBeNull();
      expect(
        await state.get("slack:unfurls:T_B:C2:1111111111.111111")
      ).not.toBeNull();
    });
    expect(await state.get("slack:unfurls:1111111111.111111")).toBeNull();

    await expect(
      internals.requestContext.run(
        { token: "xoxb-team-a", installationId: "T_A" },
        () =>
          internals.enrichLinks(
            [{ url: "https://example.com/shared" }],
            "C1",
            "1111111111.111111"
          )
      )
    ).resolves.toEqual([expect.objectContaining({ title: "Team A" })]);
    await expect(
      internals.requestContext.run(
        { token: "xoxb-team-b", installationId: "T_B" },
        () =>
          internals.enrichLinks(
            [{ url: "https://example.com/shared" }],
            "C2",
            "1111111111.111111"
          )
      )
    ).resolves.toEqual([expect.objectContaining({ title: "Team B" })]);
  });

  it("resolves outgoing mentions from the installation-scoped index", async () => {
    const { internals, state } = await createCacheAdapter();
    await state.appendToList("slack:user-by-name:T_A:alice", "U_ALICE_A");
    await state.appendToList("slack:user-by-name:alice", "U_ALICE_GLOBAL");

    const resolved = await internals.requestContext.run(
      { token: "xoxb-team-a", installationId: "T_A" },
      () => internals.resolveOutgoingMentions("hi @alice", "slack:C1:1.1")
    );

    expect(resolved).toBe("hi <@U_ALICE_A>");
  });

  it("invalidates the scoped cache entry on user_change", async () => {
    const { internals, state } = await createCacheAdapter();
    await internals.requestContext.run(
      { token: "xoxb-team-a", installationId: "T_A" },
      () => internals.lookupUser("U1")
    );
    expect(await state.get("slack:user:T_A:U1")).not.toBeNull();

    await internals.requestContext.run(
      { token: "xoxb-team-a", installationId: "T_A" },
      () =>
        internals.handleUserChange({
          type: "user_change",
          user: { id: "U1" },
        })
    );

    expect(await state.get("slack:user:T_A:U1")).toBeNull();
  });
});

// ============================================================================
// Enterprise Grid: org-token team_id injection + context echo
// ============================================================================

describe("withToken enterprise context injection", () => {
  interface TokenTestAdapter {
    requestContext: {
      run<T>(
        ctx: {
          token: string;
          isEnterpriseInstall?: boolean;
          teamId?: string;
          contextTeamId?: string;
          contextChannel?: string;
        },
        fn: () => T
      ): T;
    };
    withToken<T extends Record<string, unknown>>(
      options: T
    ): Promise<T & { token: string }>;
  }

  function createContextAdapter() {
    const adapter = createSlackAdapter({
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    return adapter as unknown as TokenTestAdapter;
  }

  it("injects team_id on org-wide install calls", async () => {
    const internals = createContextAdapter();

    const result = await internals.requestContext.run(
      { token: "xoxb-org", isEnterpriseInstall: true, teamId: "T_EVENT_1" },
      () => internals.withToken({ channel: "C1" })
    );

    expect(result).toEqual({
      channel: "C1",
      team_id: "T_EVENT_1",
      token: "xoxb-org",
    });
  });

  it("does not inject team_id for workspace installs", async () => {
    const internals = createContextAdapter();

    const result = await internals.requestContext.run(
      { token: "xoxb-team", isEnterpriseInstall: false, teamId: "T_EVENT_1" },
      () => internals.withToken({ channel: "C1" })
    );

    expect(result).toEqual({ channel: "C1", token: "xoxb-team" });
  });

  it("does not override a caller-specified team_id", async () => {
    const internals = createContextAdapter();

    const result = await internals.requestContext.run(
      { token: "xoxb-org", isEnterpriseInstall: true, teamId: "T_EVENT_1" },
      () => internals.withToken({ channel: "C1", team_id: "T_EXPLICIT" })
    );

    expect(result.team_id).toBe("T_EXPLICIT");
  });

  it("echoes context_team_id as client_context_team_id on calls to the originating channel", async () => {
    const internals = createContextAdapter();

    const result = await internals.requestContext.run(
      {
        token: "xoxb-team",
        contextTeamId: "T_AWAY_HOST",
        contextChannel: "C1",
      },
      () => internals.withToken({ channel: "C1", text: "hi" })
    );

    expect(result.client_context_team_id).toBe("T_AWAY_HOST");
  });

  it("does not echo client_context_team_id to a different channel", async () => {
    const internals = createContextAdapter();

    const result = await internals.requestContext.run(
      {
        token: "xoxb-team",
        contextTeamId: "T_AWAY_HOST",
        contextChannel: "C1",
      },
      () => internals.withToken({ channel: "C_OTHER", text: "hi" })
    );

    expect(result).toEqual({
      channel: "C_OTHER",
      text: "hi",
      token: "xoxb-team",
    });
  });

  it("does not add client_context_team_id to non-channel calls", async () => {
    const internals = createContextAdapter();

    const result = await internals.requestContext.run(
      {
        token: "xoxb-team",
        contextTeamId: "T_AWAY_HOST",
        contextChannel: "C1",
      },
      () => internals.withToken({ user: "U1" })
    );

    expect(result).toEqual({ user: "U1", token: "xoxb-team" });
  });

  it("captures teamId and contextTeamId in the event request context", async () => {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));
    await adapter.setInstallation("E_ORG_1", {
      botToken: "xoxb-org",
      isEnterpriseInstall: true,
    });

    const resolved = await (
      adapter as unknown as {
        resolveEventRequestContext(payload: {
          type: string;
          team_id?: string;
          enterprise_id?: string;
          is_enterprise_install?: boolean;
          context_team_id?: string;
          event?: Record<string, unknown>;
        }): Promise<Record<string, unknown> | string>;
      }
    ).resolveEventRequestContext({
      type: "event_callback",
      team_id: "T_GRID_1",
      enterprise_id: "E_ORG_1",
      is_enterprise_install: true,
      // context_team_id is a top-level envelope field, not inside `event`.
      context_team_id: "T_AWAY_HOST",
      event: {
        type: "message",
        channel: "C1",
        ts: "1.1",
      },
    });

    expect(resolved).toMatchObject({
      installationId: "E_ORG_1",
      isEnterpriseInstall: true,
      teamId: "T_GRID_1",
      contextTeamId: "T_AWAY_HOST",
    });
  });
});

// ============================================================================
// Enterprise Grid: event_id retry deduplication
// ============================================================================

describe("event delivery deduplication", () => {
  const secret = "test-signing-secret";

  function eventBody(eventId: string) {
    return JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event_id: eventId,
      event: {
        type: "message",
        user: "U_USER",
        channel: "C123",
        text: "hello",
        ts: "1234567890.123456",
      },
    });
  }

  async function createDedupeAdapter() {
    const state = createMockState();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
    });
    await adapter.initialize(chatInstance);
    return { adapter, chatInstance, state };
  }

  it("drops a retried delivery of an already-dispatched event", async () => {
    const { adapter, chatInstance } = await createDedupeAdapter();

    await adapter.handleWebhook(createWebhookRequest(eventBody("Ev1"), secret));
    // Fire-and-forget marker write
    await vi.waitFor(async () => {
      expect(chatInstance).toHaveDispatched("processMessage");
    });

    const retry = createWebhookRequest(eventBody("Ev1"), secret, {
      headers: { "x-slack-retry-num": "1" },
    });
    const response = await adapter.handleWebhook(retry);

    expect(response.status).toBe(200);
    const dispatches = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls.length;
    expect(dispatches).toBe(1);
  });

  it("processes a retry when the original delivery was never dispatched", async () => {
    const { adapter, chatInstance } = await createDedupeAdapter();

    const retry = createWebhookRequest(eventBody("Ev_missed"), secret, {
      headers: { "x-slack-retry-num": "2" },
    });
    const response = await adapter.handleWebhook(retry);

    expect(response.status).toBe(200);
    expect(chatInstance).toHaveDispatched("processMessage");
  });

  it("does not consult state on first deliveries", async () => {
    const { adapter, chatInstance, state } = await createDedupeAdapter();
    const getSpy = vi.spyOn(state, "get");

    await adapter.handleWebhook(createWebhookRequest(eventBody("Ev2"), secret));

    expect(chatInstance).toHaveDispatched("processMessage");
    expect(getSpy).not.toHaveBeenCalledWith("slack:event-delivered:Ev2");
  });

  it("dedupes retried socket deliveries by event_id", async () => {
    const { adapter, chatInstance } = await createDedupeAdapter();
    const routing = adapter as unknown as {
      routeSocketEvent(
        body: Record<string, unknown>,
        eventType: string,
        ack: () => Promise<void>,
        options?: undefined,
        retryNum?: number
      ): Promise<void>;
    };
    const body = {
      team_id: "T123",
      event_id: "Ev_sock",
      event: {
        type: "message",
        user: "U_USER",
        channel: "C123",
        text: "hello",
        ts: "1234567890.123456",
      },
    };

    await routing.routeSocketEvent(body, "events_api", async () => {});
    await vi.waitFor(() => {
      expect(chatInstance).toHaveDispatched("processMessage");
    });

    await routing.routeSocketEvent(
      body,
      "events_api",
      async () => {},
      undefined,
      1
    );

    const dispatches = (chatInstance.processMessage as ReturnType<typeof vi.fn>)
      .mock.calls.length;
    expect(dispatches).toBe(1);
  });
});

// ============================================================================
// Enterprise Grid: W-prefixed user IDs
// ============================================================================

describe("W-prefixed enterprise user IDs", () => {
  interface WPrefixAdapter {
    _client: { users: { info: unknown } };
    chat: ChatInstance | null;
    parseSlackMessage(
      event: Record<string, unknown>,
      threadId: string
    ): Promise<{ text: string }>;
    resolveOutgoingMentions(text: string, threadId: string): Promise<string>;
  }

  async function createWAdapter() {
    const state = createMockState();
    const adapter = createSlackAdapter({
      botUserId: "U_BOT",
      botToken: "xoxb-test-token",
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));
    return { internals: adapter as unknown as WPrefixAdapter, state };
  }

  it("treats bare @W… mentions as raw user IDs, not display names", async () => {
    const { internals, state } = await createWAdapter();
    const getListSpy = vi.spyOn(state, "getList");

    const result = await internals.resolveOutgoingMentions(
      "Hey @W012345AB, ping",
      "slack:C1:1.1"
    );

    // Left for the markdown layer to render as <@W012345AB>, with no
    // reverse-index lookup attempted for "w012345ab"
    expect(result).toBe("Hey @W012345AB, ping");
    expect(getListSpy).not.toHaveBeenCalledWith("slack:user-by-name:w012345ab");
  });

  it("resolves incoming <@W…> mentions like U-prefixed ones", async () => {
    const { internals } = await createWAdapter();
    internals._client.users.info = vi.fn().mockResolvedValue({
      user: {
        name: "wanda",
        profile: { display_name: "Wanda", real_name: "Wanda Grid" },
        real_name: "Wanda Grid",
      },
    });

    const message = await internals.parseSlackMessage(
      {
        type: "message",
        user: "W_SENDER_1",
        username: "sender",
        text: "hello <@W012345AB>",
        ts: "1234567890.123456",
        channel: "C123",
      },
      "slack:C123:1234567890.123456"
    );

    expect(message.text).toContain("Wanda");
  });
});

// ============================================================================
// Enterprise Grid: authorizations[] event routing
// ============================================================================

describe("event routing via authorizations[]", () => {
  interface ResolvingAdapter {
    resolveEventRequestContext(
      payload: Record<string, unknown>
    ): Promise<Record<string, unknown> | string>;
  }

  async function createResolvingAdapter() {
    const state = createMockState();
    const adapter = createSlackAdapter({
      signingSecret: "test-signing-secret",
      logger: mockLogger,
    });
    await adapter.initialize(createMockChatInstance({ state }));
    return { adapter, internals: adapter as unknown as ResolvingAdapter };
  }

  const event = {
    type: "message",
    user: "U_USER",
    channel: "C123",
    text: "hi",
    ts: "1234567890.123456",
  };

  it("prefers authorizations[0] over top-level fields for org installs", async () => {
    const { adapter, internals } = await createResolvingAdapter();
    await adapter.setInstallation("E_ORG_1", {
      botToken: "xoxb-org",
      isEnterpriseInstall: true,
    });

    // Envelope where the org identity lives only in authorizations —
    // the documented location; top-level omits is_enterprise_install
    const resolved = await internals.resolveEventRequestContext({
      type: "event_callback",
      team_id: "T_GRID_1",
      event,
      authorizations: [
        {
          enterprise_id: "E_ORG_1",
          team_id: null,
          is_enterprise_install: true,
        },
      ],
    });

    expect(resolved).toMatchObject({
      installationId: "E_ORG_1",
      isEnterpriseInstall: true,
      token: "xoxb-org",
      teamId: "T_GRID_1",
    });
  });

  it("uses the authorization's team over a Slack Connect top-level team", async () => {
    const { adapter, internals } = await createResolvingAdapter();
    await adapter.setInstallation("T_RECIPIENT", {
      botToken: "xoxb-recipient",
    });

    // Shared-channel envelope: top-level names the other org's workspace,
    // authorizations[0] names the actual recipient installation
    const resolved = await internals.resolveEventRequestContext({
      type: "event_callback",
      team_id: "T_OTHER_ORG",
      enterprise_id: "E_OTHER_ORG",
      event,
      authorizations: [
        {
          enterprise_id: null,
          team_id: "T_RECIPIENT",
          is_enterprise_install: false,
        },
      ],
    });

    expect(resolved).toMatchObject({
      installationId: "T_RECIPIENT",
      isEnterpriseInstall: false,
      token: "xoxb-recipient",
    });
  });

  it("falls back to top-level fields when authorizations is absent", async () => {
    const { adapter, internals } = await createResolvingAdapter();
    await adapter.setInstallation("E_ORG_1", {
      botToken: "xoxb-org",
      isEnterpriseInstall: true,
    });

    const resolved = await internals.resolveEventRequestContext({
      type: "event_callback",
      team_id: "T_GRID_1",
      enterprise_id: "E_ORG_1",
      is_enterprise_install: true,
      event,
    });

    expect(resolved).toMatchObject({
      installationId: "E_ORG_1",
      isEnterpriseInstall: true,
      token: "xoxb-org",
    });
  });
});

// ============================================================================
// Inbound markdown budget Tests
// ============================================================================

describe("inbound markdown budget", { timeout: 20_000 }, () => {
  const secret = "test-signing-secret";
  const { emphasis, blockquotes } = markdownFallbackCases;
  const [, EMPHASIS] = emphasis;
  const ESCAPED_NESTED = "&gt;".repeat(4000);
  const channel = "C456";
  const ts = "1234567890.424242";
  const converter = new SlackFormatConverter();

  function unparsed(value: string) {
    return { type: "paragraph", children: [{ type: "text", value }] };
  }

  /** The content the adapter builds when it parses each mrkdwn part. */
  function parsed(...parts: string[]) {
    return {
      type: "root",
      children: parts.flatMap((part) => converter.toAst(part).children),
    };
  }

  function unparsedTable(rows: string[][]) {
    return {
      type: "table",
      children: rows.map((row) => ({
        type: "tableRow",
        children: row.map((value) => ({
          type: "tableCell",
          children: [{ type: "text", value }],
        })),
      })),
    };
  }

  async function createAdapter() {
    const state = createMockState();
    // A cached (empty) unfurl result skips the wait for Slack's unfurls.
    await state.set(`slack:unfurls:${channel}:${ts}`, {});
    const chatInstance = createMockChatInstance({ state });
    chatInstance.processMessage = vi.fn();
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger: mockLogger,
      botUserId: "U_BOT",
    });
    mockClientMethod(
      adapter,
      "users.info",
      vi.fn().mockResolvedValue({
        ok: true,
        user: { name: "alice", profile: { display_name: "alice" } },
      })
    );
    mockClientMethod(
      adapter,
      "conversations.info",
      vi.fn().mockResolvedValue({ ok: true, channel: { name: "general" } })
    );
    await adapter.initialize(chatInstance);
    return { adapter, chatInstance };
  }

  /**
   * Parse `event` through a signed webhook and through `parseMessage`, which
   * build content on the async and sync paths respectively.
   */
  async function parseBoth(
    event: Record<string, unknown>
  ): Promise<Message<unknown>[]> {
    const { adapter, chatInstance } = await createAdapter();
    const message = { type: "message", user: "U123", channel, ts, ...event };
    const response = await adapter.handleWebhook(
      createWebhookRequest(
        JSON.stringify({
          type: "event_callback",
          team_id: "T123",
          event: message,
        }),
        secret
      )
    );
    const processMessage = chatInstance.processMessage as ReturnType<
      typeof vi.fn
    >;
    if (response.status !== 200 || processMessage.mock.calls.length !== 1) {
      throw new Error("Expected the webhook to dispatch one message");
    }
    const factory = processMessage.mock.calls[0][2] as () => Promise<
      Message<unknown>
    >;
    return [await factory(), adapter.parseMessage(message as SlackEvent)];
  }

  describe("message text", () => {
    it("parses Slack mrkdwn into formatting nodes", async () => {
      const input = "*bold* _it_ <https://example.com|label>";
      for (const message of await parseBoth({ text: input })) {
        expect(message.text).toBe("bold it label");
        expect(message.formatted).toEqual(parsed(input));
      }
    });

    it.each([
      ...Object.values(markdownFallbackCases).map(
        ([label, body]) => [label, body, body] as const
      ),
      ["entity-escaped deep nesting", ESCAPED_NESTED, ">".repeat(4000)],
    ])("keeps text with %s unparsed", async (_case, input, value) => {
      for (const message of await parseBoth({ text: input })) {
        expect(message).toBeMarkdownFallback(value);
      }
    });

    it("preserves link destinations above the emphasis limit on both incoming paths", async () => {
      const prefix = "*".repeat(2049);
      for (const message of await parseBoth({
        text: `${prefix} <https://example.com/a|receipt> _tail_`,
      })) {
        expect(message.text).toBe(`${prefix} receipt _tail_`);
        expect(message.formatted).toEqual({
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [
                { type: "text", value: `${prefix} ` },
                {
                  type: "link",
                  url: "https://example.com/a",
                  children: [{ type: "text", value: "receipt" }],
                },
                { type: "text", value: " _tail_" },
              ],
            },
          ],
        });
      }
    });

    it("keeps oversized history messages unparsed", async () => {
      const { adapter } = await createAdapter();
      mockClientMethod(
        adapter,
        "conversations.replies",
        vi.fn().mockResolvedValue({
          ok: true,
          messages: [
            { type: "message", user: "U123", text: EMPHASIS, ts },
            { type: "message", user: "U123", text: "*bold*", ts: "1.2" },
          ],
        })
      );

      const { messages } = await adapter.fetchMessages(
        `slack:${channel}:${ts}`,
        { direction: "forward" }
      );

      expect(messages[0]?.formatted).toEqual({
        type: "root",
        children: [unparsed(EMPHASIS)],
      });
      expect(messages[0]?.text).toBe(EMPHASIS);
      expect(messages[1]?.formatted).toEqual(parsed("*bold*"));
    });
  });

  describe("layout block text", () => {
    function sectionEvent(mrkdwn: string) {
      return {
        text: "fallback",
        blocks: [{ type: "section", text: { type: "mrkdwn", text: mrkdwn } }],
      };
    }

    it("parses section mrkdwn into formatting nodes", async () => {
      const mrkdwn = "*Deploy* <https://example.com|done>";
      for (const message of await parseBoth(sectionEvent(mrkdwn))) {
        expect(message.text).toBe("Deploy done");
        expect(message.formatted).toEqual(parsed(mrkdwn));
      }
    });

    it.each([
      emphasis,
      blockquotes,
    ])("keeps section text with %s unparsed", async (_case, value) => {
      for (const message of await parseBoth(sectionEvent(value))) {
        expect(message).toBeMarkdownFallback(value);
      }
    });
  });

  describe("attachment text", () => {
    function attachmentEvent(mrkdwn: string) {
      return {
        text: "See attachment",
        attachments: [{ text: mrkdwn, mrkdwn_in: ["text"] }],
      };
    }

    it("parses mrkdwn attachment text into formatting nodes", async () => {
      for (const message of await parseBoth(
        attachmentEvent("_Alert_ ~resolved~")
      )) {
        expect(message.text).toBe("See attachment\n\nAlert resolved");
        expect(message.formatted).toEqual(
          parsed("See attachment", "_Alert_ ~resolved~")
        );
      }
    });

    it.each([
      emphasis,
      blockquotes,
    ])("keeps attachment text with %s unparsed", async (_case, value) => {
      for (const message of await parseBoth(attachmentEvent(value))) {
        expect(message.formatted).toEqual({
          type: "root",
          children: [unparsed("See attachment"), unparsed(value)],
        });
        expect(message.text).toBe(`See attachment\n\n${value}`);
        expect(() => JSON.stringify(message.formatted)).not.toThrow();
      }
    });
  });

  describe("table cells", () => {
    function tableEvent(cell: Record<string, unknown>) {
      return {
        text: "",
        blocks: [
          {
            type: "data_table",
            rows: [[{ type: "raw_text", text: "Header" }], [cell]],
          },
        ],
      };
    }

    function bodyCell(message: Message<unknown>) {
      const [table, ...rest] = message.formatted.children;
      if (table?.type !== "table" || rest.length > 0) {
        throw new Error("Expected a message containing only a table");
      }
      return table.children[1]?.children[0];
    }

    it("parses rich text cells into formatting nodes", async () => {
      for (const message of await parseBoth(
        tableEvent({
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "*Strong* " },
                { type: "link", text: "docs", url: "https://example.com" },
              ],
            },
          ],
        })
      )) {
        const [cellParagraph] = converter.toAst(
          "*Strong* <https://example.com|docs>"
        ).children;
        expect(cellParagraph?.type).toBe("paragraph");
        expect(bodyCell(message)).toEqual({
          type: "tableCell",
          children:
            cellParagraph && "children" in cellParagraph
              ? cellParagraph.children
              : [],
        });
      }
    });

    it.each([
      [...emphasis, EMPHASIS],
      ["entity-escaped deep nesting", ">".repeat(4000), ">".repeat(4000)],
    ])("keeps a cell with %s unparsed", async (_case, cell, value) => {
      for (const message of await parseBoth(
        tableEvent({ type: "raw_text", text: cell })
      )) {
        expect(bodyCell(message)).toEqual({
          type: "tableCell",
          children: [{ type: "text", value }],
        });
        expect(() => JSON.stringify(message.formatted)).not.toThrow();
      }
    });
  });

  describe("per-message budget", () => {
    const SECTION = "*a".repeat(1000);

    function sectionsEvent(sections: string[]) {
      return {
        text: "fallback",
        blocks: sections.map((mrkdwn) => ({
          type: "section",
          text: { type: "mrkdwn", text: mrkdwn },
        })),
      };
    }

    it("keeps every part unparsed when the parts together exceed the budget", async () => {
      const sections = Array.from({ length: 50 }, () => SECTION);
      for (const message of await parseBoth(sectionsEvent(sections))) {
        expect(message.formatted).toEqual({
          type: "root",
          children: sections.map(unparsed),
        });
        expect(message.text).toBe(sections.join("\n\n"));
        expect(() => JSON.stringify(message.formatted)).not.toThrow();
      }
    });

    it("counts text, table cells, and attachments toward one budget", async () => {
      // Each part is within the budget alone, and only all four exceed it.
      const part = "*a".repeat(600);
      const table = (cell: string) => ({
        type: "data_table",
        rows: [
          [{ type: "raw_text", text: "Header" }],
          [{ type: "raw_text", text: cell }],
        ],
      });
      for (const message of await parseBoth({
        text: part,
        blocks: [table(part)],
        attachments: [
          { text: part, mrkdwn_in: ["text"] },
          { blocks: [table(part)] },
        ],
      })) {
        expect(message.formatted).toEqual({
          type: "root",
          children: [
            unparsedTable([["Header"], [part]]),
            unparsed(part),
            unparsed(part),
            unparsedTable([["Header"], [part]]),
          ],
        });
      }
    });

    it("parses each part when the parts together are within the budget", async () => {
      const section = "*bold* _it_ ".repeat(10).trim();
      const sections = Array.from({ length: 10 }, () => section);
      for (const message of await parseBoth(sectionsEvent(sections))) {
        expect(message.formatted).toEqual(parsed(...sections));
      }
    });

    it("applies the budget to history messages", async () => {
      const { adapter } = await createAdapter();
      const sections = Array.from({ length: 50 }, () => SECTION);
      mockClientMethod(
        adapter,
        "conversations.replies",
        vi.fn().mockResolvedValue({
          ok: true,
          messages: [
            { type: "message", user: "U123", ts, ...sectionsEvent(sections) },
          ],
        })
      );

      const { messages } = await adapter.fetchMessages(
        `slack:${channel}:${ts}`,
        { direction: "forward" }
      );

      expect(messages[0]?.formatted).toEqual({
        type: "root",
        children: sections.map(unparsed),
      });
    });
  });

  describe("unparsed text", () => {
    const FILLER = " and more words".repeat(1100);

    it("renders control tokens and entities as plain text", async () => {
      const input =
        "Tom &amp; Jerry <@U123|alice> joined <#C789|general>, see " +
        `<https://example.com|the docs> &lt;now&gt; *as typed*${FILLER}`;
      const expected =
        "Tom & Jerry @alice joined #general (C789), see the docs <now> " +
        `*as typed*${FILLER}`;
      expect(input.length).toBeGreaterThan(DEFAULT_MAX_INCOMING_PARSE_LENGTH);

      for (const message of await parseBoth({ text: input })) {
        expect(message.formatted).toEqual({
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [
                {
                  type: "text",
                  value: "Tom & Jerry @alice joined #general (C789), see ",
                },
                {
                  type: "link",
                  url: "https://example.com",
                  children: [{ type: "text", value: "the docs" }],
                },
                { type: "text", value: ` <now> *as typed*${FILLER}` },
              ],
            },
          ],
        });
        expect(message.text).toBe(expected);
      }
    });

    it("renders control tokens in unparsed history messages", async () => {
      const { adapter } = await createAdapter();
      mockClientMethod(
        adapter,
        "conversations.replies",
        vi.fn().mockResolvedValue({
          ok: true,
          messages: [
            {
              type: "message",
              user: "U123",
              ts,
              text: `<!subteam^S123|@devs> <mailto:a@example.com|mail> <https://example.com> *as typed*${FILLER}`,
            },
          ],
        })
      );

      const { messages } = await adapter.fetchMessages(
        `slack:${channel}:${ts}`,
        { direction: "forward" }
      );

      const expected = `@devs mail https://example.com *as typed*${FILLER}`;
      expect(messages[0]?.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: "@devs " },
              {
                type: "link",
                url: "mailto:a@example.com",
                children: [{ type: "text", value: "mail" }],
              },
              { type: "text", value: " " },
              {
                type: "link",
                url: "https://example.com",
                children: [{ type: "text", value: "https://example.com" }],
              },
              { type: "text", value: ` *as typed*${FILLER}` },
            ],
          },
        ],
      });
      expect(messages[0]?.text).toBe(expected);
    });

    it("keeps over-length text as typed apart from control tokens", async () => {
      const input =
        "Plain *bold* words and <https://example.com|a link>.\n".repeat(330);
      const expected = "Plain *bold* words and a link.\n".repeat(330);
      expect(input.length).toBeGreaterThan(DEFAULT_MAX_INCOMING_PARSE_LENGTH);

      for (const message of await parseBoth({ text: input })) {
        expect(message.formatted).toEqual({
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [
                { type: "text", value: "Plain *bold* words and " },
                ...Array.from({ length: 330 }, (_, index) => [
                  {
                    type: "link",
                    url: "https://example.com",
                    children: [{ type: "text", value: "a link" }],
                  },
                  {
                    type: "text",
                    value: index === 329 ? ".\n" : ".\nPlain *bold* words and ",
                  },
                ]).flat(),
              ],
            },
          ],
        });
        expect(message.text).toBe(expected);
      }
    });
  });

  describe("entity-escaped containers", () => {
    it.each([
      ["a run of escaped blockquote markers", ESCAPED_NESTED, ">".repeat(4000)],
      [
        "one line opening too many escaped blockquotes",
        "&gt; ".repeat(129),
        "> ".repeat(129),
      ],
    ])("keeps %s unparsed without parsing", async (_case, input, value) => {
      const toAst = vi.spyOn(SlackFormatConverter.prototype, "toAst");
      try {
        for (const message of await parseBoth({ text: input })) {
          expect(message.formatted).toEqual({
            type: "root",
            children: [unparsed(value)],
          });
          expect(message.text).toBe(value);
          expect(() => JSON.stringify(message.formatted)).not.toThrow();
        }
        expect(toAst).not.toHaveBeenCalled();
      } finally {
        toAst.mockRestore();
      }
    });

    it("parses an escaped blockquote within the limit", async () => {
      for (const message of await parseBoth({ text: "&gt; quote" })) {
        expect(message.text).toBe("quote");
        expect(message.formatted).toEqual(parsed("&gt; quote"));
        expect(message.formatted.children[0]?.type).toBe("blockquote");
      }
    });
  });

  describe("Slack code fences", () => {
    const markers = "_a".repeat(2100);

    it("counts text after a fence closed inline", async () => {
      const input = `\`\`\`\ncode\`\`\`\n${markers}`;
      const toAst = vi.spyOn(SlackFormatConverter.prototype, "toAst");
      try {
        for (const message of await parseBoth({ text: input })) {
          expect(message.formatted).toEqual({
            type: "root",
            children: [unparsed(input)],
          });
          expect(message.text).toBe(input);
        }
        expect(toAst).not.toHaveBeenCalled();
      } finally {
        toAst.mockRestore();
      }
    });

    it("skips text inside a fence closed inline", async () => {
      const input = `\`\`\`\n${markers}\`\`\``;
      for (const message of await parseBoth({ text: input })) {
        expect(message.formatted).toEqual(parsed(input));
        expect(message.formatted.children).toEqual([
          expect.objectContaining({ type: "code", value: markers }),
        ]);
      }
    });
  });
});

// ============================================================================
// User group mention resolution
// ============================================================================

describe("user group mention resolution", () => {
  const secret = "test-signing-secret";
  const DAY_MS = 24 * 60 * 60 * 1000;
  const STATE_TTL_MS = 8 * DAY_MS;
  const RETRY_MS = 5 * 60 * 1000;

  interface UsergroupRequestContext {
    enterpriseId?: string;
    installationId?: string;
    isEnterpriseInstall?: boolean;
    teamId?: string;
    token: string;
  }

  interface UsergroupTestAdapter {
    _client: {
      conversations: { info: unknown };
      usergroups: { list: unknown };
      users: { info: unknown };
    };
    handleSubteamChange(event: {
      subteam?: { handle?: string; id?: string };
      type: "subteam_created" | "subteam_updated";
    }): Promise<void>;
    requestContext: {
      run<T>(ctx: UsergroupRequestContext, fn: () => T): T;
    };
    resolveInlineMentions(text: string): Promise<string>;
  }

  interface ListedGroup {
    date_delete?: number;
    handle?: string;
    id: string;
  }

  interface ListArgs {
    include_disabled?: boolean;
    include_users?: boolean;
    team_id?: string;
    token?: string;
  }

  /** Answers like Slack: disabled groups only with `include_disabled`. */
  function listResponse(groups: ListedGroup[], args: ListArgs) {
    return {
      ok: true,
      usergroups: groups.filter(
        (group) => args.include_disabled || !group.date_delete
      ),
    };
  }

  /** A mock state whose entries expire after their TTL, like a real one. */
  function createExpiringState() {
    const state = createMockState();
    const expiries = new Map<string, number>();
    vi.mocked(state.set).mockImplementation(
      async (key: string, value: unknown, ttlMs?: number) => {
        state.cache.set(key, value);
        if (ttlMs === undefined) {
          expiries.delete(key);
        } else {
          expiries.set(key, Date.now() + ttlMs);
        }
      }
    );
    vi.mocked(state.get).mockImplementation(async (key: string) => {
      const expiresAt = expiries.get(key);
      if (expiresAt !== undefined && expiresAt <= Date.now()) {
        expiries.delete(key);
        state.cache.delete(key);
      }
      return state.cache.get(key) ?? null;
    });
    return state;
  }

  async function createUsergroupAdapter() {
    const state = createExpiringState();
    const logger = createMockLogger();
    const chatInstance = createMockChatInstance({ state });
    const adapter = createSlackAdapter({
      botToken: "xoxb-test-token",
      signingSecret: secret,
      logger,
      botUserId: "U_BOT",
    });
    await adapter.initialize(chatInstance);
    const internals = adapter as unknown as UsergroupTestAdapter;
    const groups: ListedGroup[] = [
      { id: "S111", handle: "composer-dev" },
      { id: "S222", handle: "oncall" },
    ];
    const listMock = vi.fn(async (args: ListArgs) =>
      listResponse(groups, args)
    );
    internals._client.usergroups.list = listMock;
    return {
      adapter,
      chatInstance,
      groups,
      internals,
      listMock,
      logger,
      state,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("labels a bare user group token with its handle and keeps the ID", async () => {
    const { internals, listMock } = await createUsergroupAdapter();

    await expect(
      internals.resolveInlineMentions("ping <!subteam^S111>")
    ).resolves.toBe("ping <!subteam^S111|@composer-dev>");
    expect(listMock).toHaveBeenCalledWith(
      expect.objectContaining({ include_users: false })
    );
  });

  it("resolves a disabled group", async () => {
    const { groups, internals } = await createUsergroupAdapter();
    groups.push({ id: "S333", handle: "retired", date_delete: 1_700_000_000 });

    await expect(
      internals.resolveInlineMentions("<!subteam^S333>")
    ).resolves.toBe("<!subteam^S333|@retired>");
  });

  it("lists groups once for several groups in one message", async () => {
    const { internals, listMock } = await createUsergroupAdapter();

    await expect(
      internals.resolveInlineMentions("<!subteam^S111> and <!subteam^S222>")
    ).resolves.toBe(
      "<!subteam^S111|@composer-dev> and <!subteam^S222|@oncall>"
    );
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight list call between concurrent messages", async () => {
    const { groups, internals, listMock } = await createUsergroupAdapter();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    listMock.mockImplementation(async (args) => {
      await gate;
      return listResponse(groups, args);
    });

    const pending = Promise.all([
      internals.resolveInlineMentions("<!subteam^S111>"),
      internals.resolveInlineMentions("<!subteam^S222>"),
      internals.resolveInlineMentions("<!subteam^S111> <!subteam^S222>"),
    ]);
    await vi.waitFor(() => expect(listMock).toHaveBeenCalled());
    release();

    await expect(pending).resolves.toEqual([
      "<!subteam^S111|@composer-dev>",
      "<!subteam^S222|@oncall>",
      "<!subteam^S111|@composer-dev> <!subteam^S222|@oncall>",
    ]);
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it("does not share an in-flight list call between installations", async () => {
    const { internals, listMock } = await createUsergroupAdapter();
    listMock.mockImplementation(async ({ token }) => ({
      ok: true,
      usergroups: [
        { id: "S111", handle: token === "xoxb-team-a" ? "a-devs" : "b-devs" },
      ],
    }));

    const results = await Promise.all([
      internals.requestContext.run(
        { token: "xoxb-team-a", installationId: "T_A" },
        () => internals.resolveInlineMentions("<!subteam^S111>")
      ),
      internals.requestContext.run(
        { token: "xoxb-team-b", installationId: "T_B" },
        () => internals.resolveInlineMentions("<!subteam^S111>")
      ),
    ]);

    expect(results).toEqual([
      "<!subteam^S111|@a-devs>",
      "<!subteam^S111|@b-devs>",
    ]);
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it("reuses the cached handles on later messages", async () => {
    const { internals, listMock } = await createUsergroupAdapter();

    await internals.resolveInlineMentions("<!subteam^S111>");
    await expect(
      internals.resolveInlineMentions("<!subteam^S222>")
    ).resolves.toBe("<!subteam^S222|@oncall>");

    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it("stores every listed group in one state entry", async () => {
    const { internals, state } = await createUsergroupAdapter();
    vi.mocked(state.set).mockClear();

    await internals.resolveInlineMentions("<!subteam^S111>");

    expect(state.set).toHaveBeenCalledTimes(1);
    expect(state.set).toHaveBeenCalledWith(
      "slack:usergroups",
      {
        fetchedAt: Date.now(),
        handles: { S111: "composer-dev", S222: "oncall" },
      },
      STATE_TTL_MS
    );
  });

  it("scopes the cached handles by installation", async () => {
    const { internals, listMock, state } = await createUsergroupAdapter();

    await internals.requestContext.run(
      { token: "xoxb-team-a", installationId: "T_A" },
      () => internals.resolveInlineMentions("<!subteam^S111>")
    );
    await internals.requestContext.run(
      { token: "xoxb-team-b", installationId: "T_B" },
      () => internals.resolveInlineMentions("<!subteam^S111>")
    );

    expect(listMock).toHaveBeenCalledTimes(2);
    expect(await state.get("slack:usergroups:T_A")).toMatchObject({
      handles: { S111: "composer-dev" },
    });
    expect(await state.get("slack:usergroups:T_B")).toMatchObject({
      handles: { S111: "composer-dev" },
    });
    expect(await state.get("slack:usergroups")).toBeNull();
  });

  it("keeps each workspace's groups apart on an org-wide install", async () => {
    const { internals, listMock } = await createUsergroupAdapter();
    listMock.mockImplementation(async ({ team_id }) => ({
      ok: true,
      usergroups:
        team_id === "T_B"
          ? [{ id: "S9", handle: "team-b-group" }]
          : [{ id: "S1", handle: "team-a-group" }],
    }));
    const orgContext = (teamId: string): UsergroupRequestContext => ({
      token: "xoxb-org",
      installationId: "E1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
      teamId,
    });

    await expect(
      internals.requestContext.run(orgContext("T_A"), () =>
        internals.resolveInlineMentions("<!subteam^S9>")
      )
    ).resolves.toBe("<!subteam^S9>");
    await expect(
      internals.requestContext.run(orgContext("T_B"), () =>
        internals.resolveInlineMentions("<!subteam^S9>")
      )
    ).resolves.toBe("<!subteam^S9|@team-b-group>");
    await expect(
      internals.requestContext.run(orgContext("T_A"), () =>
        internals.resolveInlineMentions("<!subteam^S1>")
      )
    ).resolves.toBe("<!subteam^S1|@team-a-group>");

    expect(listMock.mock.calls.map(([args]) => args.team_id)).toEqual([
      "T_A",
      "T_B",
    ]);
  });

  it("leaves labeled group tokens untouched", async () => {
    const { internals, listMock } = await createUsergroupAdapter();

    await expect(
      internals.resolveInlineMentions("<!subteam^S111|@custom> <!here>")
    ).resolves.toBe("<!subteam^S111|@custom> <!here>");
    expect(listMock).not.toHaveBeenCalled();
  });

  it("keeps a supplied label next to a resolved token for the same group", async () => {
    const { internals } = await createUsergroupAdapter();

    await expect(
      internals.resolveInlineMentions("<!subteam^S111|@custom> <!subteam^S111>")
    ).resolves.toBe("<!subteam^S111|@custom> <!subteam^S111|@composer-dev>");
  });

  it("leaves the token of a listed group without a handle untouched", async () => {
    const { groups, internals, state } = await createUsergroupAdapter();
    groups.push({ id: "S444" });

    await expect(
      internals.resolveInlineMentions("<!subteam^S444> <!subteam^S111>")
    ).resolves.toBe("<!subteam^S444> <!subteam^S111|@composer-dev>");
    expect(await state.get("slack:usergroups")).toMatchObject({
      handles: { S111: "composer-dev", S222: "oncall" },
    });
  });

  it("renders an unresolved group as its ID in message.text", async () => {
    const { adapter, chatInstance, internals, listMock } =
      await createUsergroupAdapter();
    const processMessage = vi.fn();
    chatInstance.processMessage = processMessage;
    internals._client.users.info = vi.fn().mockResolvedValue({
      user: { name: "sender", profile: { display_name: "Sender" } },
    });
    listMock.mockRejectedValue(new Error("missing_scope"));

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "message",
        user: "U_SENDER",
        channel: "C456",
        text: "hey <!subteam^S111> look",
        ts: "1234567890.999999",
      },
    });
    await adapter.handleWebhook(createWebhookRequest(body, secret));
    const message = await processMessage.mock.calls[0][2]();

    expect(listMock).toHaveBeenCalledTimes(1);
    expect(message.text).toBe("hey @S111 look");
  });

  it("leaves an unknown group token untouched and resolves the known ones", async () => {
    const { internals } = await createUsergroupAdapter();

    await expect(
      internals.resolveInlineMentions("<!subteam^S999> <!subteam^S111>")
    ).resolves.toBe("<!subteam^S999> <!subteam^S111|@composer-dev>");
  });

  it("waits five minutes before listing again for an unknown group", async () => {
    const { groups, internals, listMock } = await createUsergroupAdapter();

    await internals.resolveInlineMentions("<!subteam^S999>");
    groups.push({ id: "S999", handle: "new-team" });

    vi.setSystemTime(Date.now() + RETRY_MS - 1);
    await expect(
      internals.resolveInlineMentions("<!subteam^S999>")
    ).resolves.toBe("<!subteam^S999>");
    expect(listMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1);
    await expect(
      internals.resolveInlineMentions("<!subteam^S999>")
    ).resolves.toBe("<!subteam^S999|@new-team>");
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it("lists again after 24 hours and picks up a renamed handle", async () => {
    const { groups, internals, listMock } = await createUsergroupAdapter();

    await internals.resolveInlineMentions("<!subteam^S222>");
    groups[1].handle = "oncall-emea";

    vi.setSystemTime(Date.now() + DAY_MS - 1);
    await expect(
      internals.resolveInlineMentions("<!subteam^S222>")
    ).resolves.toBe("<!subteam^S222|@oncall>");
    expect(listMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1);
    await expect(
      internals.resolveInlineMentions("<!subteam^S222>")
    ).resolves.toBe("<!subteam^S222|@oncall-emea>");
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it("leaves the token untouched and warns once while usergroups.list fails", async () => {
    const { groups, internals, listMock, logger } =
      await createUsergroupAdapter();
    const failure = new Error("missing_scope");
    listMock.mockRejectedValue(failure);

    for (const _attempt of [1, 2, 3]) {
      await expect(
        internals.resolveInlineMentions("<!subteam^S111>")
      ).resolves.toBe("<!subteam^S111>");
    }
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls).toEqual([
      ["Could not fetch user group handles", { error: failure }],
    ]);

    listMock.mockImplementation(async (args) => listResponse(groups, args));
    vi.setSystemTime(Date.now() + RETRY_MS);
    await expect(
      internals.resolveInlineMentions("<!subteam^S111>")
    ).resolves.toBe("<!subteam^S111|@composer-dev>");
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the cached handles when a refresh fails", async () => {
    const { internals, listMock } = await createUsergroupAdapter();
    await internals.resolveInlineMentions("<!subteam^S111>");

    listMock.mockRejectedValue(new Error("ratelimited"));
    vi.setSystemTime(Date.now() + DAY_MS);

    await expect(
      internals.resolveInlineMentions("<!subteam^S111>")
    ).resolves.toBe("<!subteam^S111|@composer-dev>");
    expect(listMock).toHaveBeenCalledTimes(2);

    await internals.resolveInlineMentions("<!subteam^S111>");
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it("returns the fetched handle when the state write fails", async () => {
    const { internals, logger, state } = await createUsergroupAdapter();
    const failure = new Error("state unavailable");
    vi.mocked(state.set).mockRejectedValue(failure);

    await expect(
      internals.resolveInlineMentions("<!subteam^S111>")
    ).resolves.toBe("<!subteam^S111|@composer-dev>");
    expect(vi.mocked(logger.warn).mock.calls).toEqual([
      ["Could not cache user group handles", { error: failure }],
    ]);
  });

  it.each([
    "subteam_updated",
    "subteam_created",
  ])("drops the cached handles on a %s event", async (type) => {
    const { adapter, groups, internals, listMock, state } =
      await createUsergroupAdapter();
    await internals.resolveInlineMentions("<!subteam^S222>");
    expect(await state.get("slack:usergroups")).not.toBeNull();
    groups[1].handle = "oncall-emea";

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: { type, subteam: { id: "S222", handle: "oncall-emea" } },
    });
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
    const response = await adapter.handleWebhook(
      createWebhookRequest(body, secret),
      { waitUntil }
    );
    expect(response.status).toBe(200);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await waitUntil.mock.calls[0][0];
    expect(await state.get("slack:usergroups")).toBeNull();

    await expect(
      internals.resolveInlineMentions("<!subteam^S222>")
    ).resolves.toBe("<!subteam^S222|@oncall-emea>");
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it.each<[string, UsergroupRequestContext, string]>([
    [
      "installation",
      { token: "xoxb-team-a", installationId: "T_A" },
      "slack:usergroups:T_A",
    ],
    [
      "org-wide workspace",
      {
        token: "xoxb-org",
        installationId: "E1",
        enterpriseId: "E1",
        isEnterpriseInstall: true,
        teamId: "T_A",
      },
      "slack:usergroups:E1:T_A",
    ],
  ])("drops only the %s's cached handles on a subteam event", async (_label, context, key) => {
    const { internals, state } = await createUsergroupAdapter();
    await internals.resolveInlineMentions("<!subteam^S111>");
    await internals.requestContext.run(context, () =>
      internals.resolveInlineMentions("<!subteam^S111>")
    );
    expect(await state.get(key)).not.toBeNull();

    await internals.requestContext.run(context, () =>
      internals.handleSubteamChange({
        type: "subteam_updated",
        subteam: { id: "S111" },
      })
    );

    expect(await state.get(key)).toBeNull();
    expect(await state.get("slack:usergroups")).not.toBeNull();
  });

  it("keeps the cached handles on a subteam_updated event with the cached handle", async () => {
    const { adapter, internals, listMock, state } =
      await createUsergroupAdapter();
    await internals.resolveInlineMentions("<!subteam^S222>");
    vi.mocked(state.get).mockClear();

    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T123",
      event: {
        type: "subteam_updated",
        subteam: { id: "S222", handle: "oncall", users: ["U1", "U2"] },
      },
    });
    await adapter.handleWebhook(createWebhookRequest(body, secret));
    await vi.waitFor(() =>
      expect(state.get).toHaveBeenCalledWith("slack:usergroups")
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(state.delete).not.toHaveBeenCalledWith("slack:usergroups");
    await internals.resolveInlineMentions("<!subteam^S222>");
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it("does not cache a list call that was in flight when a subteam event arrived", async () => {
    const { groups, internals, listMock, state } =
      await createUsergroupAdapter();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    listMock.mockImplementationOnce(async (args) => {
      const stale = listResponse(structuredClone(groups), args);
      await gate;
      return stale;
    });

    const pending = internals.resolveInlineMentions("<!subteam^S222>");
    await vi.waitFor(() => expect(listMock).toHaveBeenCalled());
    groups[1].handle = "oncall-emea";
    await internals.handleSubteamChange({
      type: "subteam_updated",
      subteam: { id: "S222" },
    });
    release();
    await pending;

    expect(await state.get("slack:usergroups")).toBeNull();
    await expect(
      internals.resolveInlineMentions("<!subteam^S222>")
    ).resolves.toBe("<!subteam^S222|@oncall-emea>");
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it("keeps sharing the newer list call after a dropped one settles", async () => {
    const { groups, internals, listMock } = await createUsergroupAdapter();
    const releases: Array<() => void> = [];
    listMock.mockImplementation(async (args) => {
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      return listResponse(groups, args);
    });

    const first = internals.resolveInlineMentions("<!subteam^S111>");
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    await internals.handleSubteamChange({
      type: "subteam_updated",
      subteam: { id: "S111" },
    });
    const second = internals.resolveInlineMentions("<!subteam^S111>");
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[0]();
    await first;

    const third = internals.resolveInlineMentions("<!subteam^S222>");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listMock).toHaveBeenCalledTimes(2);

    releases[1]();
    await expect(Promise.all([second, third])).resolves.toEqual([
      "<!subteam^S111|@composer-dev>",
      "<!subteam^S222|@oncall>",
    ]);
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it("warns without throwing when the cached handles cannot be dropped", async () => {
    const { internals, logger, state } = await createUsergroupAdapter();
    const failure = new Error("state unavailable");
    vi.mocked(state.delete).mockRejectedValue(failure);

    await expect(
      internals.handleSubteamChange({
        type: "subteam_updated",
        subteam: { id: "S111" },
      })
    ).resolves.toBeUndefined();
    expect(vi.mocked(logger.warn).mock.calls).toEqual([
      [
        "Failed to invalidate user group cache",
        { usergroupId: "S111", error: failure },
      ],
    ]);
  });

  it("resolves users, channels, and groups in the same message", async () => {
    const { internals } = await createUsergroupAdapter();
    internals._client.users.info = vi.fn().mockResolvedValue({
      user: { name: "alice", profile: { display_name: "Alice" } },
    });
    internals._client.conversations.info = vi
      .fn()
      .mockResolvedValue({ channel: { name: "general" } });

    await expect(
      internals.resolveInlineMentions("<@U1> in <#C1> cc <!subteam^S222>")
    ).resolves.toBe("<@U1|Alice> in <#C1|general> cc <!subteam^S222|@oncall>");
  });

  it.each([
    ["x <! y <@U1>", "x <! y <@U1|Alice>"],
    ["x <! y <#C1>", "x <! y <#C1|general>"],
    ["x <! y <!subteam^S111>", "x <! y <!subteam^S111|@composer-dev>"],
    ["a <@ b <# c <@U1> d", "a <@ b <# c <@U1|Alice> d"],
    ["<!here> then <@U1>", "<!here> then <@U1|Alice>"],
    ["<@U1> then <! unclosed", "<@U1|Alice> then <! unclosed"],
  ])("resolves the mention in %j around a literal opener", async (text, expected) => {
    const { internals } = await createUsergroupAdapter();
    internals._client.users.info = vi.fn().mockResolvedValue({
      user: { name: "alice", profile: { display_name: "Alice" } },
    });
    internals._client.conversations.info = vi
      .fn()
      .mockResolvedValue({ channel: { name: "general" } });

    await expect(internals.resolveInlineMentions(text)).resolves.toBe(expected);
  });
});
