import type { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { ValidationError } from "@chat-adapter/shared";
import { createMemoryState } from "@chat-adapter/state-memory";
import {
  connectWebhookContract,
  createMockChatInstance,
  createMockLogger,
  createMockState,
  markdownFallbackCases,
  threadIdContract,
} from "@chat-adapter/tests";
import {
  InvalidInputLinearError,
  type LinearClient,
  RatelimitedLinearError,
} from "@linear/sdk";
import { Chat, type Message, parseMarkdown, type Thread } from "chat";
import { createChatTools } from "chat/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import stopEvent from "../fixtures/agent-session-stop.json";
import type {
  LinearAgentSessionCommentRawMessage,
  LinearCommentRawMessage,
  LinearInstallation,
  LinearThreadId,
} from "./index";
import { createLinearAdapter, LinearAdapter } from "./index";

const WEBHOOK_SECRET = "test-webhook-secret";
const BYTES_32_PATTERN = /32 bytes/;
const NO_LINEAR_TOKEN_PATTERN = /No Linear access token available/;
const NO_INSTALLATION_CONTEXT_PATTERN =
  /No Linear installation context available/;
const ISSUE_UUID = "2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createRawCommentMessage(
  overrides?: Partial<LinearCommentRawMessage["comment"]> & {
    user?: Partial<LinearCommentRawMessage["comment"]["user"]>;
  }
): LinearCommentRawMessage {
  const user = overrides?.user ?? {};
  return {
    kind: "comment",
    organizationId: "org-123",
    comment: {
      id: overrides?.id ?? "comment-abc123",
      body: overrides?.body ?? "Hello from Linear!",
      issueId: overrides?.issueId ?? "issue-123",
      user: {
        id: user.id ?? "user-456",
        displayName: user.displayName ?? "Test User",
        fullName: user.fullName ?? "Test User",
        email: user.email,
        avatarUrl: user.avatarUrl,
        type: user.type ?? "user",
      },
      parentId: overrides?.parentId,
      createdAt: overrides?.createdAt ?? "2025-01-29T12:00:00.000Z",
      updatedAt: overrides?.updatedAt ?? "2025-01-29T12:00:00.000Z",
      url: overrides?.url,
    },
  };
}

function attachLegacyClientAlias(adapter: LinearAdapter): LinearAdapter {
  Object.defineProperty(adapter, "linearClient", {
    configurable: true,
    get() {
      return (adapter as unknown as { defaultClient: unknown }).defaultClient;
    },
    set(value: unknown) {
      (adapter as unknown as { defaultClient: unknown }).defaultClient = value;
    },
  });

  return adapter;
}

function setDefaultClient(adapter: LinearAdapter, client: unknown): void {
  (adapter as unknown as { defaultClient: unknown }).defaultClient = client;
}

function setBotUserId(adapter: LinearAdapter, botUserId: string): void {
  (adapter as unknown as { defaultBotUserId: string }).defaultBotUserId =
    botUserId;
}

function setDefaultOrganizationId(
  adapter: LinearAdapter,
  organizationId: string
): void {
  (
    adapter as unknown as {
      defaultOrganizationId: string;
    }
  ).defaultOrganizationId = organizationId;
}

function setClientCredentialsState(
  adapter: LinearAdapter,
  clientCredentials: {
    clientId: string;
    clientSecret: string;
    scopes?: string[];
  },
  accessTokenExpiry?: number | null
): void {
  (
    adapter as unknown as {
      clientCredentials: {
        clientId: string;
        clientSecret: string;
        scopes: string[];
      };
      accessTokenExpiry: number | null;
    }
  ).clientCredentials = {
    clientId: clientCredentials.clientId,
    clientSecret: clientCredentials.clientSecret,
    scopes: clientCredentials.scopes ?? [
      "read",
      "write",
      "comments:create",
      "issues:create",
    ],
  };

  if (accessTokenExpiry !== undefined) {
    (
      adapter as unknown as {
        accessTokenExpiry: number | null;
      }
    ).accessTokenExpiry = accessTokenExpiry;
  }
}

function expectCommentRawMessage(raw: {
  kind: string;
}): LinearCommentRawMessage {
  if (raw.kind !== "comment") {
    throw new Error(`Expected a comment raw message, got ${raw.kind}`);
  }

  return raw as LinearCommentRawMessage;
}

function expectAgentSessionCommentRawMessage(raw: {
  kind: string;
}): LinearAgentSessionCommentRawMessage {
  if (raw.kind !== "agent_session_comment") {
    throw new Error(
      `Expected an agent session comment raw message, got ${raw.kind}`
    );
  }

  return raw as LinearAgentSessionCommentRawMessage;
}

/**
 * Create a minimal LinearAdapter for testing thread ID methods.
 * We pass a dummy apiKey - it won't be used for encoding/decoding.
 */
function createTestAdapter(
  mode?: "agent-sessions" | "comments"
): LinearAdapter {
  const adapter = attachLegacyClientAlias(
    new LinearAdapter({
      apiKey: "test-api-key",
      webhookSecret: "test-secret",
      userName: "test-bot",
      ...(mode ? { mode } : {}),
      logger: {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      },
    })
  );

  setBotUserId(adapter, "bot-user-id");
  return adapter;
}

function createMultiTenantAdapter(
  logger = createMockLogger(),
  mode?: "agent-sessions" | "comments"
): LinearAdapter {
  const adapter = attachLegacyClientAlias(
    new LinearAdapter({
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      webhookSecret: WEBHOOK_SECRET,
      userName: "test-bot",
      ...(mode ? { mode } : {}),
      logger,
    })
  );

  setBotUserId(adapter, "bot-user-id");
  return adapter;
}

function createClientCredentialsAdapter(
  logger = createMockLogger(),
  scopes?: string[]
): LinearAdapter {
  const adapter = attachLegacyClientAlias(
    new LinearAdapter({
      clientCredentials: {
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
        scopes,
      },
      webhookSecret: WEBHOOK_SECRET,
      userName: "test-bot",
      logger,
    })
  );

  setBotUserId(adapter, "bot-user-id");
  return adapter;
}

function createInstallation(
  overrides?: Partial<LinearInstallation>
): LinearInstallation {
  return {
    organizationId: "org-123",
    accessToken: "org-token",
    refreshToken: "refresh-token",
    expiresAt: Date.now() + 600_000,
    botUserId: "bot-user-id",
    ...overrides,
  };
}

function createMockAgentActivityPayload(
  id: string,
  content: Record<string, unknown>,
  createdAt = "2025-06-01T12:00:01.000Z"
) {
  return {
    success: true,
    agentActivity: Promise.resolve({
      id,
      agentSessionId: "session-789",
      createdAt,
      updatedAt: createdAt,
      content,
      sourceComment: Promise.resolve({
        id: `comment-${id}`,
        body: typeof content.body === "string" ? content.body : "",
        parentId: "comment-root",
        createdAt: new Date(createdAt),
        updatedAt: new Date(createdAt),
        url: `https://linear.app/comment/${id}`,
        user: Promise.resolve(undefined),
        botActor: Promise.resolve({
          id: "bot-user-id",
          name: "Test Bot",
          userDisplayName: "Test Bot",
        }),
      }),
    }),
  };
}

function buildOAuthCallbackRequest(
  params: Record<string, string | undefined>
): Request {
  const url = new URL("https://example.com/api/linear/install/callback");
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }

  return new Request(url, { method: "GET" });
}

/**
 * Create an adapter with the known webhook secret and a mock logger.
 */
function createWebhookAdapter(
  logger = createMockLogger(),
  mode?: "agent-sessions" | "comments"
): LinearAdapter {
  const adapter = attachLegacyClientAlias(
    new LinearAdapter({
      apiKey: "test-api-key",
      webhookSecret: WEBHOOK_SECRET,
      userName: "test-bot",
      ...(mode ? { mode } : {}),
      logger,
    })
  );

  setBotUserId(adapter, "bot-user-id");
  return adapter;
}

/**
 * Generate a valid HMAC-SHA256 signature for a body.
 */
function signPayload(body: string, secret = WEBHOOK_SECRET): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/**
 * Build a mock Request for webhook testing.
 */
function buildWebhookRequest(body: string, signature?: string | null): Request {
  const headers = new Headers({
    "content-type": "application/json",
  });
  if (signature !== null && signature !== undefined) {
    headers.set("linear-signature", signature);
  }
  return new Request("https://example.com/webhook/linear", {
    method: "POST",
    headers,
    body,
  });
}

/**
 * Create a valid comment webhook payload.
 */
function createCommentPayload(overrides?: {
  action?: string;
  userId?: string;
  issueId?: string;
  commentId?: string;
  parentId?: string;
  body?: string;
  actorType?: "user" | "application" | "integration";
}) {
  return {
    type: "Comment",
    action: overrides?.action ?? "create",
    createdAt: "2025-06-01T12:00:00.000Z",
    organizationId: "org-123",
    url: "https://linear.app/test/issue/TEST-1#comment-abc",
    webhookId: "webhook-1",
    webhookTimestamp: Date.now(),
    data: {
      id: overrides?.commentId ?? "comment-abc",
      body: overrides?.body ?? "Hello from webhook",
      issueId: overrides?.issueId ?? "issue-123",
      userId: overrides?.userId ?? "user-456",
      user: {
        id: overrides?.userId ?? "user-456",
        name: "Test User",
        email: undefined,
        avatarUrl: undefined,
        url: "https://linear.app/gitbook-x/profiles/Test User",
      },
      createdAt: "2025-06-01T12:00:00.000Z",
      updatedAt: "2025-06-01T12:00:00.000Z",
      parentId: overrides?.parentId,
    },
    actor: {
      id: overrides?.userId ?? "user-456",
      name: "Test User",
      type: overrides?.actorType ?? "user",
    },
  };
}

/**
 * Create a valid reaction webhook payload.
 */
function createReactionPayload(overrides?: {
  action?: string;
  emoji?: string;
  commentId?: string;
}) {
  return {
    type: "Reaction",
    action: overrides?.action ?? "create",
    createdAt: "2025-06-01T12:00:00.000Z",
    organizationId: "org-123",
    url: "https://linear.app/test/issue/TEST-1",
    webhookId: "webhook-2",
    webhookTimestamp: Date.now(),
    data: {
      id: "reaction-1",
      emoji: overrides?.emoji ?? "\u{1F44D}",
      commentId: overrides?.commentId ?? "comment-abc",
      userId: "user-456",
    },
    actor: {
      id: "user-456",
      name: "Test User",
      type: "user" as const,
    },
  };
}

function createAgentSessionPayload(overrides?: {
  action?: "created" | "prompted";
  activityBody?: string;
  activityId?: string;
  appUserId?: string;
  commentId?: string;
  comment?: null;
  creator?: {
    avatarUrl?: string;
    email?: string;
    id: string;
    name: string;
    url: string;
  } | null;
  creatorId?: string;
  creatorName?: string;
  issueId?: string;
  promptContext?: string;
  sessionId?: string;
  sourceCommentBody?: string;
  sourceCommentId?: string | null;
}) {
  const sourceCommentId =
    overrides && "sourceCommentId" in overrides
      ? overrides.sourceCommentId
      : "comment-source";
  const creator =
    overrides && "creator" in overrides
      ? overrides.creator
      : {
          id: overrides?.creatorId ?? "user-456",
          name: overrides?.creatorName ?? "Test User",
          email: undefined,
          avatarUrl: undefined,
          url: "https://linear.app/test/profiles/test-user",
        };

  return {
    type: "AgentSessionEvent",
    action: overrides?.action ?? "created",
    createdAt: "2025-06-01T12:00:00.000Z",
    appUserId: overrides?.appUserId ?? "bot-user-id",
    oauthClientId: "oauth-client-123",
    organizationId: "org-123",
    webhookId: "webhook-agent-1",
    webhookTimestamp: Date.now(),
    promptContext:
      overrides?.promptContext ?? "Issue TEST-1\n\n@get-bot Hello there",
    agentSession: {
      id: overrides?.sessionId ?? "agent-session-1",
      appUserId: overrides?.appUserId ?? "bot-user-id",
      createdAt: "2025-06-01T12:00:00.000Z",
      issueId: overrides?.issueId ?? "issue-123",
      commentId: overrides?.commentId ?? "comment-root",
      sourceCommentId,
      comment:
        overrides?.comment === null
          ? null
          : {
              id: overrides?.commentId ?? "comment-root",
              body: overrides?.sourceCommentBody ?? "@test-bot Hello there",
              userId: creator?.id,
            },
      creator,
      sourceMetadata: {
        type: "comment",
        agentSessionMetadata: {
          sourceCommentId:
            sourceCommentId ?? overrides?.commentId ?? "comment-source",
        },
      },
      status: "active",
      summary: "Help with the issue",
    },
    agentActivity: {
      id: overrides?.activityId ?? "agent-activity-1",
      sourceCommentId,
      body: overrides?.activityBody ?? "Hello from app actor",
      createdAt: "2025-06-01T12:00:00.000Z",
      updatedAt: "2025-06-01T12:00:00.000Z",
      content: {
        type: overrides?.action === "prompted" ? "prompt" : "prompt",
        body: overrides?.activityBody ?? "Hello from app actor",
      },
      user: {
        id: "user-456",
        name: "Test User",
        email: undefined,
        avatarUrl: undefined,
        url: "https://linear.app/test/profiles/test-user",
      },
    },
    previousComments: [
      {
        id: "previous-comment-1",
        body: "Previous discussion",
      },
    ],
    guidance: [{ body: "Be concise" }],
    actor: {
      id: "user-456",
      name: "Test User",
      type: "user" as const,
    },
  };
}

// The thread-id round-trip/encode/decode assertions live in the shared
// `threadIdContract`. encode/decode are pure string ops, so one adapter
// instance (no init/network) covers every Linear thread-id shape:
// issue-level, comment-level, agent-session issue, and agent-session comment.
const threadIdAdapter = createTestAdapter();

threadIdContract<LinearThreadId>({
  name: "linear",
  encode: (decoded) => threadIdAdapter.encodeThreadId(decoded),
  decode: (id) => threadIdAdapter.decodeThreadId(id),
  cases: [
    {
      decoded: { issueId: "abc123-def456-789" },
      encoded: "linear:abc123-def456-789",
    },
    {
      decoded: { issueId: "2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9" },
      encoded: "linear:2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9",
    },
    {
      decoded: { issueId: "issue-123", commentId: "comment-456" },
      encoded: "linear:issue-123:c:comment-456",
    },
    {
      decoded: {
        issueId: "2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9",
        commentId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      },
      encoded:
        "linear:2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9:c:a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    },
    {
      decoded: { issueId: "issue-123", agentSessionId: "session-789" },
      encoded: "linear:issue-123:s:session-789",
    },
    {
      decoded: {
        issueId: "issue-123",
        commentId: "comment-456",
        agentSessionId: "session-789",
      },
      encoded: "linear:issue-123:c:comment-456:s:session-789",
    },
  ],
});

describe("decodeThreadId errors", () => {
  it("should throw on invalid prefix", () => {
    const adapter = createTestAdapter();
    expect(() => adapter.decodeThreadId("slack:C123:ts123")).toThrow(
      "Invalid Linear thread ID"
    );
  });

  it("should throw on empty issue ID", () => {
    const adapter = createTestAdapter();
    expect(() => adapter.decodeThreadId("linear:")).toThrow(
      "Invalid Linear thread ID format"
    );
  });

  it("should throw on completely wrong format", () => {
    const adapter = createTestAdapter();
    expect(() => adapter.decodeThreadId("nonsense")).toThrow(
      "Invalid Linear thread ID"
    );
  });
});

describe("renderFormatted", () => {
  it("should render markdown from AST", () => {
    const adapter = createTestAdapter();
    // Create a simple AST manually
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
    expect(result).toContain("Hello world");
  });
});

describe("parseMessage", () => {
  it("should parse a raw Linear message", () => {
    const adapter = createTestAdapter();
    const raw = createRawCommentMessage();
    const message = adapter.parseMessage(raw);
    expect(message.id).toBe("comment-abc123");
    expect(message.text).toBe("Hello from Linear!");
    expect(message.author.userId).toBe("user-456");
  });

  it("should detect edited messages", () => {
    const adapter = createTestAdapter();
    const raw = createRawCommentMessage({
      body: "Edited message",
      updatedAt: "2025-01-29T13:00:00.000Z",
    });
    const message = adapter.parseMessage(raw);
    expect(message.metadata.edited).toBe(true);
  });

  it("should handle empty body", () => {
    const adapter = createTestAdapter();
    const raw = createRawCommentMessage({
      id: "comment-empty",
      body: "",
      issueId: "issue-1",
      user: { id: "user-1" },
    });
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("");
    expect(message.metadata.edited).toBe(false);
  });

  it("should set editedAt when message is edited", () => {
    const adapter = createTestAdapter();
    const raw = createRawCommentMessage({
      id: "comment-edited",
      body: "Updated text",
      issueId: "issue-1",
      user: { id: "user-1" },
      updatedAt: "2025-01-29T14:30:00.000Z",
    });
    const message = adapter.parseMessage(raw);
    expect(message.metadata.edited).toBe(true);
    expect(message.metadata.editedAt).toEqual(
      new Date("2025-01-29T14:30:00.000Z")
    );
  });

  it("should not set editedAt when message is not edited", () => {
    const adapter = createTestAdapter();
    const raw = createRawCommentMessage({
      id: "comment-unedited",
      body: "Original text",
      issueId: "issue-1",
      user: { id: "user-1" },
    });
    const message = adapter.parseMessage(raw);
    expect(message.metadata.editedAt).toBeUndefined();
  });

  it("should set isBot to false and isMe to false for regular users", () => {
    const adapter = createTestAdapter();
    const raw = createRawCommentMessage({
      id: "comment-1",
      body: "test",
      issueId: "issue-1",
      user: { id: "user-1" },
    });
    const message = adapter.parseMessage(raw);
    expect(message.author.isBot).toBe(false);
    expect(message.author.isMe).toBe(false);
  });

  it("should parse an agent session comment raw message like a comment", () => {
    const adapter = createTestAdapter("agent-sessions");
    const raw = {
      kind: "agent_session_comment" as const,
      organizationId: "org-123",
      agentSessionId: "session-123",
      comment: {
        ...createRawCommentMessage({
          body: "Hello from an agent session",
        }).comment,
      },
    };

    const message = adapter.parseMessage(raw);

    expect(message.id).toBe("comment-abc123");
    expect(message.text).toBe("Hello from an agent session");
    expect(message.author.userId).toBe("user-456");
    expect(message.raw.kind).toBe("agent_session_comment");
  });

  it("should mark an agent session comment as a mention", () => {
    const adapter = createTestAdapter("agent-sessions");
    const raw = {
      kind: "agent_session_comment" as const,
      organizationId: "org-123",
      agentSessionId: "session-123",
      comment: {
        ...createRawCommentMessage({ body: "Hello" }).comment,
      },
    };

    const message = adapter.parseMessage(raw);

    expect(message.isMention).toBe(true);
  });

  it("should leave isMention undetermined for an ordinary comment", () => {
    const adapter = createTestAdapter();
    const raw = createRawCommentMessage({
      id: "comment-mention",
      body: "Hey @testbot could you take a look?",
      issueId: "issue-1",
      user: { id: "user-1" },
    });

    const message = adapter.parseMessage(raw);

    // Undetermined so the SDK still detects the @mention in the comment body.
    expect(message.isMention).toBeUndefined();
  });
});

// =============================================================================
// Constructor / auth modes
// =============================================================================

describe("constructor", () => {
  it("should create adapter with apiKey auth", () => {
    const adapter = new LinearAdapter({
      apiKey: "lin_api_key_123",
      webhookSecret: "secret",
      userName: "my-bot",
      logger: createMockLogger(),
    });
    expect(adapter.name).toBe("linear");
    expect(adapter.userName).toBe("my-bot");
  });

  it("should create adapter with accessToken auth", () => {
    const adapter = new LinearAdapter({
      accessToken: "lin_oauth_token_123",
      webhookSecret: "secret",
      userName: "my-bot",
      logger: createMockLogger(),
    });
    expect(adapter.name).toBe("linear");
  });

  it("should create adapter with clientId/clientSecret auth", () => {
    const adapter = new LinearAdapter({
      clientId: "client-id",
      clientSecret: "client-secret",
      webhookSecret: "secret",
      userName: "my-bot",
      logger: createMockLogger(),
    });
    expect(adapter.name).toBe("linear");
  });

  it("should throw when no auth method provided", () => {
    expect(
      () =>
        new LinearAdapter({
          webhookSecret: "secret",
          userName: "my-bot",
          logger: createMockLogger(),
        } as never)
    ).toThrow("Authentication is required");
  });

  it("should throw when botUserId is accessed before initialization", () => {
    const adapter = new LinearAdapter({
      apiKey: "test-api-key",
      webhookSecret: "test-secret",
      userName: "test-bot",
      logger: createMockLogger(),
    });

    expect(() => adapter.botUserId).toThrow(
      "No bot user ID available in context"
    );
  });
});

// =============================================================================
// linearClient getter
// =============================================================================

describe("linearClient getter", () => {
  it("should return the underlying LinearClient in apiKey mode", () => {
    const adapter = new LinearAdapter({
      apiKey: "lin_api_key_123",
      webhookSecret: "secret",
      userName: "my-bot",
      logger: createMockLogger(),
    });

    const client = adapter.linearClient;
    expect(client).toBeDefined();
    expect(typeof client.issue).toBe("function");
  });

  it("should return the same instance across calls in single-tenant mode", () => {
    const adapter = new LinearAdapter({
      apiKey: "lin_api_key_123",
      webhookSecret: "secret",
      userName: "my-bot",
      logger: createMockLogger(),
    });

    expect(adapter.linearClient).toBe(adapter.linearClient);
  });

  it("should expose the same instance via the deprecated `client` alias", () => {
    const adapter = new LinearAdapter({
      apiKey: "lin_api_key_123",
      webhookSecret: "secret",
      userName: "my-bot",
      logger: createMockLogger(),
    });

    expect(adapter.client).toBe(adapter.linearClient);
  });

  it("should throw in multi-tenant OAuth mode when called outside a webhook", () => {
    const adapter = new LinearAdapter({
      clientId: "client-id",
      clientSecret: "client-secret",
      webhookSecret: "secret",
      userName: "my-bot",
      logger: createMockLogger(),
    });

    expect(() => adapter.linearClient).toThrow(NO_LINEAR_TOKEN_PATTERN);
    expect(() => adapter.client).toThrow(NO_LINEAR_TOKEN_PATTERN);
  });

  it("should resolve the per-org LinearClient when accessed inside a webhook context", () => {
    const adapter = new LinearAdapter({
      clientId: "client-id",
      clientSecret: "client-secret",
      webhookSecret: "secret",
      userName: "my-bot",
      logger: createMockLogger(),
    });
    const requestContext = (
      adapter as unknown as {
        requestContext: AsyncLocalStorage<{
          client: LinearClient;
          installation: unknown;
        }>;
      }
    ).requestContext;

    const orgClient = {} as LinearClient;
    let captured: LinearClient | undefined;
    let capturedAlias: LinearClient | undefined;
    requestContext.run(
      { client: orgClient, installation: { organizationId: "org-123" } },
      () => {
        captured = adapter.linearClient;
        capturedAlias = adapter.client;
      }
    );
    expect(captured).toBe(orgClient);
    expect(capturedAlias).toBe(orgClient);

    // Outside the context, access throws again — context isn't sticky.
    expect(() => adapter.linearClient).toThrow(NO_LINEAR_TOKEN_PATTERN);
  });
});

// =============================================================================
// channelIdFromThreadId
// =============================================================================

describe("channelIdFromThreadId", () => {
  it("should return issue-level channel for issue-level thread", () => {
    const adapter = createTestAdapter();
    const result = adapter.channelIdFromThreadId("linear:issue-123");
    expect(result).toBe("linear:issue-123");
  });

  it("should strip comment part for comment-level thread", () => {
    const adapter = createTestAdapter();
    const result = adapter.channelIdFromThreadId(
      "linear:issue-123:c:comment-456"
    );
    expect(result).toBe("linear:issue-123");
  });

  it("should throw for invalid thread ID", () => {
    const adapter = createTestAdapter();
    expect(() => adapter.channelIdFromThreadId("slack:C123:ts")).toThrow(
      "Invalid Linear thread ID"
    );
  });
});

// =============================================================================
// Webhook signature verification
// =============================================================================

describe("handleWebhook - signature verification", () => {
  it("should reject requests without a signature", async () => {
    const adapter = createWebhookAdapter();
    const body = JSON.stringify(createCommentPayload());
    const request = buildWebhookRequest(body, null);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Missing webhook signature");
  });

  it("should reject requests with an invalid signature", async () => {
    const adapter = createWebhookAdapter();
    const body = JSON.stringify(createCommentPayload());
    const request = buildWebhookRequest(body, "invalid-hex-signature");
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid webhook");
  });

  it("should reject requests with wrong signature (different secret)", async () => {
    const adapter = createWebhookAdapter();
    const body = JSON.stringify(createCommentPayload());
    const wrongSig = signPayload(body, "wrong-secret");
    const request = buildWebhookRequest(body, wrongSig);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid webhook");
  });

  it("should accept requests with a valid signature", async () => {
    const adapter = createWebhookAdapter();
    const body = JSON.stringify(createCommentPayload());
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
  });
});

// =============================================================================
// Webhook - timestamp validation
// =============================================================================

describe("handleWebhook - timestamp validation", () => {
  it("should reject webhooks with timestamps older than 1 minute", async () => {
    const adapter = createWebhookAdapter();
    const payload = createCommentPayload();
    // Set timestamp to 10 minutes ago
    payload.webhookTimestamp = Date.now() - 10 * 60 * 1000;
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid webhook");
  });

  it("should accept webhooks within the SDK verification window", async () => {
    const adapter = createWebhookAdapter();
    const payload = createCommentPayload();
    payload.webhookTimestamp = Date.now() - 30 * 1000;
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
  });

  it("should accept webhooks without a timestamp", async () => {
    const adapter = createWebhookAdapter();
    const payload = createCommentPayload();
    // Remove timestamp
    const { webhookTimestamp: _, ...payloadWithoutTimestamp } = payload;
    const body = JSON.stringify(payloadWithoutTimestamp);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
  });
});

// =============================================================================
// Webhook - invalid JSON
// =============================================================================

describe("handleWebhook - invalid JSON", () => {
  it("should return 400 for invalid JSON body", async () => {
    const adapter = createWebhookAdapter();
    const body = "not-valid-json{{{";
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid webhook");
  });
});

// =============================================================================
// Webhook - comment created handling
// =============================================================================

connectWebhookContract({
  name: "linear",
  createAdapter: ({ webhookVerifier }) => {
    const adapter = new LinearAdapter({
      accessToken: () => Promise.resolve("t"),
      webhookVerifier,
      userName: "test-bot",
      logger: createMockLogger(),
    });
    setBotUserId(adapter, "bot-user-id");
    setDefaultOrganizationId(adapter, "org-123");
    // initialize() resolves Connect identity over the network; stub it since the
    // contract only exercises inbound verification.
    vi.spyOn(
      adapter as unknown as { resolveConnectIdentity: () => Promise<void> },
      "resolveConnectIdentity"
    ).mockResolvedValue(undefined);
    return adapter;
  },
  makeWebhookRequest: () =>
    buildWebhookRequest(JSON.stringify(createCommentPayload())),
});

describe("Vercel Connect mode", () => {
  it.each([
    { mode: undefined, resolver: true, verifier: true, recommends: true },
    { mode: "comments", resolver: true, verifier: true, recommends: false },
    {
      mode: "agent-sessions",
      resolver: true,
      verifier: true,
      recommends: false,
    },
    { mode: undefined, resolver: false, verifier: true, recommends: false },
    { mode: undefined, resolver: true, verifier: false, recommends: false },
    { mode: undefined, resolver: false, verifier: false, recommends: false },
  ] as const)("recommends agent sessions only once for implicit Connect mode: %j", async ({
    mode,
    resolver,
    verifier,
    recommends,
  }) => {
    const logger = createMockLogger();
    const adapter = createLinearAdapter({
      accessToken: resolver
        ? () => Promise.resolve("connect-token")
        : "static-token",
      ...(verifier
        ? { webhookVerifier: () => true }
        : { webhookSecret: "secret" }),
      mode,
      logger,
    });
    vi.spyOn(
      adapter as unknown as { resolveConnectIdentity: () => Promise<void> },
      "resolveConnectIdentity"
    ).mockResolvedValue(undefined);
    const recommendation =
      'Agent sessions are recommended for Linear bots. Set mode: "agent-sessions" to enable them.';
    expect(logger.info).not.toHaveBeenCalledWith(recommendation);
    const chat = createMockChatInstance({ state: createMockState(), logger });
    await Promise.all([adapter.initialize(chat), adapter.initialize(chat)]);
    await adapter.initialize(chat);
    expect(
      logger.info.mock.calls.filter(([message]) => message === recommendation)
    ).toHaveLength(recommends ? 1 : 0);
  });

  it.each([
    undefined,
    "agent-sessions",
    "comments",
  ] as const)("routes Connect webhooks with mode %s", async (mode) => {
    const logger = createMockLogger();
    const verifier = vi.fn(() => true);
    const adapter = createLinearAdapter({
      accessToken: () => Promise.resolve("connect-token"),
      webhookVerifier: verifier,
      ...(mode ? { mode } : {}),
      logger,
    });
    setBotUserId(adapter, "bot-user-id");
    setDefaultOrganizationId(adapter, "org-123");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    for (const payload of [
      createCommentPayload(),
      createAgentSessionPayload(),
    ]) {
      const response = await adapter.handleWebhook(
        buildWebhookRequest(JSON.stringify(payload))
      );
      expect(response.status).toBe(200);
    }

    expect(verifier).toHaveBeenCalledTimes(2);
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const message = chat.processMessage.mock.calls[0][2];
    expect(message.threadId).toBe(
      mode === "agent-sessions"
        ? "linear:issue-123:s:agent-session-1"
        : "linear:issue-123:c:comment-abc"
    );
  });

  it.each([
    { accessToken: "static-token" },
    { apiKey: "api-key" },
  ])("keeps comments as the default with a custom verifier and static credentials %j", async (auth) => {
    const logger = createMockLogger();
    const adapter = createLinearAdapter({
      ...auth,
      webhookVerifier: () => true,
      logger,
    });
    setBotUserId(adapter, "bot-user-id");
    setDefaultOrganizationId(adapter, "org-123");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    for (const payload of [
      createCommentPayload(),
      createAgentSessionPayload(),
    ]) {
      expect(
        (
          await adapter.handleWebhook(
            buildWebhookRequest(JSON.stringify(payload))
          )
        ).status
      ).toBe(200);
    }
    expect(chat.processMessage).toHaveBeenCalledOnce();
    expect(chat.processMessage.mock.calls[0][2].threadId).toBe(
      "linear:issue-123:c:comment-abc"
    );
  });
  it("verifies via webhookVerifier and dispatches explicitly enabled comment events", async () => {
    const logger = createMockLogger();
    const verifier = vi.fn(() => true);
    const resolver = vi.fn(() => Promise.resolve("lin_connect_token"));
    const adapter = new LinearAdapter({
      accessToken: resolver,
      webhookVerifier: verifier,
      mode: "comments",
      userName: "test-bot",
      logger,
    });
    setBotUserId(adapter, "bot-user-id");
    setDefaultOrganizationId(adapter, "org-123");
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload();
    const body = JSON.stringify(payload);
    // No linear-signature header — the verifier is the only gate.
    const request = buildWebhookRequest(body);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(verifier).toHaveBeenCalledTimes(1);
    // The Connect token resolver is invoked to bind a client for the handler.
    expect(resolver).toHaveBeenCalled();
    expect(mockChat.processMessage).toHaveBeenCalledWith(
      adapter,
      "linear:issue-123:c:comment-abc",
      expect.objectContaining({
        id: "comment-abc",
        text: "Hello from webhook",
      }),
      undefined
    );
  });

  it("returns 400 when the verified body is not valid JSON", async () => {
    const adapter = new LinearAdapter({
      accessToken: () => Promise.resolve("t"),
      webhookVerifier: () => true,
      userName: "test-bot",
      logger: createMockLogger(),
    });
    const request = buildWebhookRequest("not-json{{{");
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
  });

  it("rejects mixing a Connect accessToken with apiKey at the type level", () => {
    const adapter = new LinearAdapter({
      accessToken: () => Promise.resolve("t"),
      webhookVerifier: () => true,
      // @ts-expect-error accessToken is mutually exclusive with apiKey
      apiKey: "key",
      userName: "test-bot",
      logger: createMockLogger(),
    });
    expect(adapter.name).toBe("linear");
  });

  it("binds a request-scoped client for out-of-webhook calls via withInstallation", async () => {
    const resolver = vi.fn(() => Promise.resolve("lin_connect_token"));
    const adapter = new LinearAdapter({
      accessToken: resolver,
      webhookVerifier: () => true,
      userName: "test-bot",
      logger: createMockLogger(),
    });
    setBotUserId(adapter, "bot-user-id");
    setDefaultOrganizationId(adapter, "org-123");

    const internal = adapter as unknown as { getClient(): unknown };
    let clientInside: unknown;
    await adapter.withInstallation("org-123", () => {
      clientInside = internal.getClient();
    });

    expect(resolver).toHaveBeenCalled();
    expect(clientInside).toBeDefined();
  });

  it("lazily resolves bot identity on the first webhook when init was skipped", async () => {
    const logger = createMockLogger();
    const adapter = new LinearAdapter({
      accessToken: () => Promise.resolve("lin_connect_token"),
      webhookVerifier: () => true,
      userName: "test-bot",
      logger,
    });
    const internal = adapter as unknown as {
      resolveConnectIdentity: () => Promise<void>;
      defaultBotUserId: string | null;
      defaultOrganizationId: string | null;
    };
    const resolveSpy = vi
      .spyOn(internal, "resolveConnectIdentity")
      .mockImplementation(() => {
        internal.defaultBotUserId = "lazy-bot";
        internal.defaultOrganizationId = "org-123";
        return Promise.resolve();
      });
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const request = buildWebhookRequest(JSON.stringify(createCommentPayload()));
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(resolveSpy).toHaveBeenCalled();
    expect(mockChat).toHaveDispatched("processMessage");
  });

  it("returns 500 when bot identity cannot be resolved (no silent empty id)", async () => {
    const logger = createMockLogger();
    const adapter = new LinearAdapter({
      accessToken: () => Promise.resolve("lin_connect_token"),
      webhookVerifier: () => true,
      userName: "test-bot",
      logger,
    });
    // Identity resolution stays a no-op, so defaultBotUserId remains null.
    const internal = adapter as unknown as {
      resolveConnectIdentity: () => Promise<void>;
    };
    vi.spyOn(internal, "resolveConnectIdentity").mockResolvedValue(undefined);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const request = buildWebhookRequest(JSON.stringify(createCommentPayload()));
    const response = await adapter.handleWebhook(request);

    // M1 guard turns the thrown identity error into a clean 500 (not an
    // unhandled rejection), and no message is dispatched with an empty id.
    expect(response.status).toBe(500);
    expect(mockChat).not.toHaveDispatched("processMessage");
  });
});

describe("handleWebhook - comment created", () => {
  it("should process comment create events via chat.processMessage", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload();
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockChat.processMessage).toHaveBeenCalledWith(
      adapter,
      "linear:issue-123:c:comment-abc",
      expect.objectContaining({
        id: "comment-abc",
        text: "Hello from webhook",
      }),
      undefined
    );
  });

  it("should use parentId as root comment when present (threaded reply)", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload({
      commentId: "reply-1",
      parentId: "root-comment-id",
    });
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockChat.processMessage).toHaveBeenCalledWith(
      adapter,
      "linear:issue-123:c:root-comment-id",
      expect.objectContaining({ id: "reply-1" }),
      undefined
    );
  });

  it("should skip non-create comment actions", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = {
      getLogger: () => logger,
      getState: vi.fn(),
      getUserName: () => "test-bot",
      handleIncomingMessage: vi.fn(),
      processMessage: vi.fn(),
    };
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload({ action: "update" });
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockChat).not.toHaveDispatched("processMessage");
  });

  it("should skip comments without issueId", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = {
      getLogger: () => logger,
      getState: vi.fn(),
      getUserName: () => "test-bot",
      handleIncomingMessage: vi.fn(),
      processMessage: vi.fn(),
    };
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload();
    // Remove issueId to simulate project update comment
    (payload.data as Record<string, unknown>).issueId = undefined;
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockChat).not.toHaveDispatched("processMessage");
    expect(logger.debug).toHaveBeenCalledWith(
      "Ignoring non-issue comment",
      expect.any(Object)
    );
  });

  it("should mark bot-authored comments as self", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;
    setBotUserId(adapter, "bot-user-id");

    const payload = createCommentPayload({ userId: "bot-user-id" });
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(mockChat.processMessage).toHaveBeenCalledTimes(1);
    const message = mockChat.processMessage.mock.calls[0][2];
    expect(message.author.userId).toBe("bot-user-id");
    expect(message.author.isMe).toBe(true);
  });

  it("should ignore comments when chat is not initialized", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    // chat is null by default (not initialized)

    const payload = createCommentPayload();
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(logger.warn).toHaveBeenCalledWith(
      "Chat instance not initialized, ignoring comment"
    );
  });
});

describe("handleWebhook - agent session events", () => {
  it("ignores agent session events in comment mode", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "comments");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    const payload = createAgentSessionPayload();
    const body = JSON.stringify(payload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(body, signPayload(body))
    );

    expect(response.status).toBe(200);
    expect(chat).not.toHaveDispatched("processMessage");
    expect(logger.warn).toHaveBeenCalledWith(
      "Received AgentSessionEvent webhook but adapter is not in agent-sessions mode, ignoring"
    );
  });

  it("dispatches created events in agent-session mode when owned by this bot", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    const payload = createAgentSessionPayload();
    const body = JSON.stringify(payload);
    const request = buildWebhookRequest(body, signPayload(body));
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const message = chat.processMessage.mock.calls[0][2];
    expect(message.threadId).toBe("linear:issue-123:s:agent-session-1");
    expect(message.author.userId).toBe("user-456");
    expect(message.author.userName).toBe("test-user");
    expect(message.author.isBot).toBe(false);
    expect(message.author.isMe).toBe(false);
  });

  it("routes prompted events to the same stable session thread", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    const payload = createAgentSessionPayload({
      action: "prompted",
      activityBody: "Can you elaborate?",
    });
    const body = JSON.stringify(payload);
    const request = buildWebhookRequest(body, signPayload(body));
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const message = chat.processMessage.mock.calls[0][2];
    expect(message.threadId).toBe("linear:issue-123:s:agent-session-1");
    expect(message.text).toBe("Can you elaborate?");
  });

  it("routes prompted events without a source comment", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    const payload = createAgentSessionPayload({
      action: "prompted",
      activityBody: "Can you elaborate?",
      activityId: "agent-activity-without-comment",
      sourceCommentId: null,
    });
    const body = JSON.stringify(payload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(body, signPayload(body))
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const message = chat.processMessage.mock.calls[0][2];
    expect(message.id).toBe("agent-activity-without-comment");
    expect(message.text).toBe("Can you elaborate?");
    expect(message.threadId).toBe("linear:issue-123:s:agent-session-1");
  });

  it("uses an automation author when a created session has no creator", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    const payload = createAgentSessionPayload({
      creator: null,
    });
    const body = JSON.stringify(payload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(body, signPayload(body))
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const message = chat.processMessage.mock.calls[0][2];
    expect(message.author.userId).toBe("linear-automation");
    expect(message.author.userName).toBe("Linear automation");
    expect(message.author.isBot).toBe(true);
    expect(message.author.isMe).toBe(false);
  });

  it("dispatches created sessions without a root comment", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    const payload = createAgentSessionPayload({ comment: null });
    const body = JSON.stringify(payload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(body, signPayload(body))
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const message = chat.processMessage.mock.calls[0][2];
    expect(message.id).toBe("agent-session-agent-session-1");
    expect(message.text).toBe("Issue TEST-1\n\n@get-bot Hello there");
    expect(message.threadId).toBe("linear:issue-123:s:agent-session-1");
  });

  it("ignores comment webhooks in agent-session mode", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    const commentPayload = createCommentPayload({
      commentId: "comment-source",
      body: "@test-bot hello",
    });
    const commentBody = JSON.stringify(commentPayload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(commentBody, signPayload(commentBody))
    );

    expect(response.status).toBe(200);
    expect(chat).not.toHaveDispatched("processMessage");
  });

  it("does not emit an automatic acknowledgement for created events", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;
    setDefaultOrganizationId(adapter, "org-123");

    const mockRawRequest = vi.fn();
    setDefaultClient(adapter, {
      client: {
        rawRequest: mockRawRequest,
      },
    });

    const payload = createAgentSessionPayload();
    const body = JSON.stringify(payload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(body, signPayload(body))
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    expect(mockRawRequest).not.toHaveBeenCalled();
  });

  it("ignores created events that belong to another bot", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance({ state: createMockState(), logger });
    (adapter as unknown as { chat: typeof chat }).chat = chat;

    const payload = createAgentSessionPayload({
      appUserId: "other-bot-id",
    });
    const body = JSON.stringify(payload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(body, signPayload(body))
    );

    expect(response.status).toBe(200);
    expect(chat).not.toHaveDispatched("processMessage");
    expect(logger.warn).toHaveBeenCalledWith(
      "Ignoring agent session event from another bot",
      expect.objectContaining({
        agentSessionId: "agent-session-1",
        appUserId: "other-bot-id",
      })
    );
  });

  it("dispatches created events in multi-tenant agent-session mode", async () => {
    const logger = createMockLogger();
    const adapter = createMultiTenantAdapter(logger, "agent-sessions");
    const state = createMockState();
    const chat = createMockChatInstance({ state, logger });
    await adapter.initialize(chat);
    await adapter.setInstallation("org-123", createInstallation());

    const sessionPayload = createAgentSessionPayload({
      commentId: "comment-abc",
      sourceCommentBody: "@test-bot hello",
      sourceCommentId: null,
    });
    const sessionBody = JSON.stringify(sessionPayload);
    const sessionResponse = await adapter.handleWebhook(
      buildWebhookRequest(sessionBody, signPayload(sessionBody))
    );

    expect(sessionResponse.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const message = chat.processMessage.mock.calls[0][2];
    expect(message.threadId).toBe("linear:issue-123:s:agent-session-1");
  });

  it("ignores comment webhooks in multi-tenant agent-session mode", async () => {
    const logger = createMockLogger();
    const adapter = createMultiTenantAdapter(logger, "agent-sessions");
    const state = createMockState();
    const chat = createMockChatInstance({ state, logger });
    await adapter.initialize(chat);
    await adapter.setInstallation("org-123", createInstallation());

    const commentPayload = createCommentPayload({
      body: "@test-bot hello",
      commentId: "comment-abc",
    });
    const commentBody = JSON.stringify(commentPayload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(commentBody, signPayload(commentBody))
    );

    expect(response.status).toBe(200);
    expect(chat).not.toHaveDispatched("processMessage");
  });

  it("ignores comment webhooks in agent-session mode even if they mention chat userName", async () => {
    const logger = createMockLogger();
    const adapter = attachLegacyClientAlias(
      new LinearAdapter({
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
        mode: "agent-sessions",
        webhookSecret: WEBHOOK_SECRET,
        logger,
      })
    );
    const state = createMockState();
    const chat = createMockChatInstance({
      state,
      logger,
      userName: "getsquad-dev-samy",
    });
    await adapter.initialize(chat);
    await adapter.setInstallation("org-123", createInstallation());

    const commentPayload = createCommentPayload({
      body: "@getsquad-dev-samy hello",
      commentId: "comment-abc",
    });
    const commentBody = JSON.stringify(commentPayload);
    const response = await adapter.handleWebhook(
      buildWebhookRequest(commentBody, signPayload(commentBody))
    );

    expect(response.status).toBe(200);
    expect(chat).not.toHaveDispatched("processMessage");
  });
});

// =============================================================================
// Webhook - reaction handling
// =============================================================================

describe("agent session stop requests", () => {
  const SESSION_THREAD = "linear:issue-123:s:agent-session-1";
  const OTHER_SESSION_THREAD = "linear:issue-999:s:other-session";
  // Logged by Chat when it drops a queued prompt that a stop cancelled.
  const QUEUED_PROMPT_CANCELLED = "message-cancelled";
  // Logged by the adapter when a cancelled prompt reaches its turn.
  const PROMPT_SKIPPED =
    "Linear prompt skipped because the session was stopped after it was sent";

  /**
   * Chat instances that share one state adapter, as separate serverless
   * instances do. Each adapter writes to the same recorded Linear client.
   */
  function createStopHarness(
    config: {
      concurrency?: ConstructorParameters<typeof Chat>[0]["concurrency"];
      installation?: Partial<LinearInstallation>;
      state?: ReturnType<typeof createMemoryState>;
    } = {}
  ) {
    const state = config.state ?? createMemoryState();
    const enqueue = vi.spyOn(state, "enqueue");
    const logger = createMockLogger();
    const createAgentActivity = vi.fn(
      async (input: { content: Record<string, unknown> }) =>
        createMockAgentActivityPayload("activity-1", input.content)
    );
    const updateAgentSession = vi.fn(async () => ({ success: true }));
    const bots: Chat[] = [];
    const tasks: Promise<unknown>[] = [];
    const options = { waitUntil: (task: Promise<unknown>) => tasks.push(task) };

    const createBot = async (
      mode: "agent-sessions" | "comments" = "agent-sessions"
    ) => {
      const adapter = createMultiTenantAdapter(logger, mode);
      vi.spyOn(adapter as never, "getClient" as never).mockReturnValue({
        createAgentActivity,
        updateAgentSession,
      } as never);
      const bot = new Chat({
        adapters: { linear: adapter },
        state,
        logger,
        userName: "test-bot",
        ...(config.concurrency ? { concurrency: config.concurrency } : {}),
      });
      await bot.initialize();
      if (bots.length === 0) {
        await adapter.setInstallation(
          "org-123",
          createInstallation(config.installation)
        );
      }
      bots.push(bot);
      return bot;
    };

    const deliver = async (
      bot: Chat,
      payload: object,
      webhookOptions: Record<string, unknown> = {},
      expectedStatus = 200
    ) => {
      const body = JSON.stringify({ ...payload, webhookTimestamp: Date.now() });
      const response = await bot.webhooks.linear(
        buildWebhookRequest(body, signPayload(body)),
        { ...options, ...webhookOptions }
      );
      if (response.status !== expectedStatus) {
        throw new Error(
          `Expected HTTP ${expectedStatus}, received ${response.status}`
        );
      }
    };

    const settle = async () => {
      let settled = 0;
      while (settled < tasks.length) {
        settled = tasks.length;
        await Promise.allSettled(tasks);
      }
    };

    const shutdown = async () => {
      await settle();
      for (const bot of bots) {
        await bot.shutdown();
      }
    };

    /** Bodies of the `response` activities written to the session. */
    const responses = () =>
      createAgentActivity.mock.calls
        .map(([input]) => input.content)
        .filter((content) => content.type === "response")
        .map((content) => content.body);

    return {
      createAgentActivity,
      createBot,
      deliver,
      enqueue,
      logger,
      responses,
      settle,
      shutdown,
      state,
      tasks,
      updateAgentSession,
    };
  }

  /** A follow-up prompt in the session, created at the given Linear time. */
  function promptAt(id: string, createdAt: string) {
    const payload = createAgentSessionPayload({
      action: "prompted",
      activityId: id,
      sourceCommentId: null,
    });
    return {
      ...payload,
      createdAt,
      agentActivity: {
        ...payload.agentActivity,
        createdAt,
        updatedAt: createdAt,
      },
    };
  }

  /** Resolves when the signal aborts, with the abort reason as the rejection. */
  function untilAborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  }

  it("stops a locked turn from another Chat instance without starting a new mention", async () => {
    const harness = createStopHarness();
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    const stopped = vi.fn();
    receiver.onAgentSessionStopped(stopped);
    const mention = vi.fn();
    receiver.onNewMention(mention);
    let signal: AbortSignal | undefined;
    worker.onNewMention(async (thread) => {
      signal = thread.signal;
      await untilAborted(thread.signal);
    });
    try {
      await harness.deliver(worker, createAgentSessionPayload());
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));

      await harness.deliver(receiver, stopEvent);
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      expect(stopped).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          threadId: SESSION_THREAD,
          channelId: "linear:issue-123",
          streamingMessageTs: [],
          threadTs: "",
          userId: "user-456",
        })
      );
    } finally {
      await harness.shutdown();
    }
    expect(mention).not.toHaveBeenCalled();
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("skips a debounced prompt when the stop arrives before its turn starts", async () => {
    const harness = createStopHarness({
      concurrency: { strategy: "debounce", debounceMs: 200 },
    });
    const bot = await harness.createBot();
    const mention = vi.fn();
    bot.onNewMention(mention);
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    try {
      await harness.deliver(bot, createAgentSessionPayload());
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(1));
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(mention).not.toHaveBeenCalled();
    expect(harness.logger.info).toHaveBeenCalledWith(
      QUEUED_PROMPT_CANCELLED,
      expect.objectContaining({ messageId: "comment-root" })
    );
  });

  it("ends a stopped turn without an error and skips prompts queued before the stop", async () => {
    const harness = createStopHarness({ concurrency: "queue" });
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    const handled: string[] = [];
    worker.onNewMention(async (thread, message) => {
      handled.push(message.text);
      if (handled.length === 1) {
        await untilAborted(thread.signal);
      }
    });
    try {
      await harness.deliver(
        worker,
        createAgentSessionPayload({ sourceCommentBody: "first" })
      );
      await vi.waitFor(() => expect(handled).toEqual(["first"]));
      await harness.deliver(worker, {
        ...promptAt("queued", "2025-06-01T12:00:05.000Z"),
      });
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(1));

      await harness.deliver(receiver, stopEvent);
      await vi.waitFor(() =>
        expect(harness.logger.info).toHaveBeenCalledWith(
          QUEUED_PROMPT_CANCELLED,
          expect.objectContaining({ messageId: "queued" })
        )
      );

      const later = promptAt("later", "2026-01-01T12:00:02.000Z");
      later.agentActivity.content.body = "after the stop";
      await harness.deliver(worker, later);
      await vi.waitFor(() =>
        expect(handled).toEqual(["first", "after the stop"])
      );
    } finally {
      await harness.shutdown();
    }
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("skips a prompt sent before the stop when it is delivered afterwards", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const mention = vi.fn();
    bot.onNewMention(mention);
    try {
      await harness.deliver(bot, stopEvent);
      await harness.settle();
      await harness.deliver(bot, createAgentSessionPayload());
    } finally {
      await harness.shutdown();
    }
    expect(mention).not.toHaveBeenCalled();
    expect(harness.logger.info).toHaveBeenCalledWith(PROMPT_SKIPPED, {
      agentSessionId: "agent-session-1",
      messageId: "comment-root",
    });
  });

  it("keeps a stop long enough to cancel a prompt delivered an hour later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const harness = createStopHarness({
      installation: { expiresAt: Date.now() + 24 * 60 * 60 * 1000 },
    });
    const bot = await harness.createBot();
    const mention = vi.fn();
    bot.onNewMention(mention);
    try {
      await harness.deliver(bot, stopEvent);
      await harness.settle();
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      await harness.deliver(bot, createAgentSessionPayload());
      await harness.settle();
    } finally {
      vi.useRealTimers();
      await harness.shutdown();
    }
    expect(mention).not.toHaveBeenCalled();
    expect(harness.logger.info).toHaveBeenCalledWith(
      PROMPT_SKIPPED,
      expect.objectContaining({ messageId: "comment-root" })
    );
  });

  it.each([
    "before the prompts are delivered",
    "after the prompts are queued",
  ])("runs a queued prompt sent after the stop when an earlier prompt is delivered behind it and the stop arrives %s", async (stopArrives) => {
    const harness = createStopHarness({ concurrency: "queue" });
    const bot = await harness.createBot();
    const handled: { skipped: string[]; text: string }[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    bot.onNewMention(async (_thread, message, context) => {
      handled.push({
        text: message.text,
        skipped: context?.skipped.map((skipped) => skipped.id) ?? [],
      });
      if (handled.length === 1) {
        await held;
      }
    });
    const later = promptAt("later", "2026-01-01T12:00:02.000Z");
    later.agentActivity.content.body = "after the stop";
    try {
      await harness.deliver(
        bot,
        createAgentSessionPayload({ sourceCommentBody: "first" })
      );
      await vi.waitFor(() => expect(handled).toHaveLength(1));
      if (stopArrives.startsWith("before")) {
        await harness.deliver(bot, stopEvent);
      }
      await harness.deliver(bot, later);
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(1));
      await harness.deliver(
        bot,
        promptAt("earlier", "2025-06-01T12:00:05.000Z")
      );
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(2));
      if (stopArrives.startsWith("after")) {
        await harness.deliver(bot, stopEvent);
      }
      await vi.waitFor(() => expect(harness.responses()).toEqual(["Stopped."]));
      release();
      await vi.waitFor(() => expect(handled).toHaveLength(2));
    } finally {
      release();
      await harness.shutdown();
    }
    expect(handled).toEqual([
      { text: "first", skipped: [] },
      { text: "after the stop", skipped: [] },
    ]);
    expect(harness.logger.info).toHaveBeenCalledWith(
      QUEUED_PROMPT_CANCELLED,
      expect.objectContaining({ messageId: "earlier" })
    );
  });

  it.each([
    "before the prompts are delivered",
    "after the prompts are queued",
  ])("debounces to a prompt sent after the stop when an earlier prompt is delivered behind it and the stop arrives %s", async (stopArrives) => {
    const harness = createStopHarness({
      concurrency: { strategy: "debounce", debounceMs: 300 },
    });
    const bot = await harness.createBot();
    const handled: { skipped: string[]; text: string }[] = [];
    bot.onNewMention((_thread, message, context) => {
      handled.push({
        text: message.text,
        skipped: context?.skipped.map((skipped) => skipped.id) ?? [],
      });
    });
    const later = promptAt("later", "2026-01-01T12:00:02.000Z");
    later.agentActivity.content.body = "after the stop";
    try {
      if (stopArrives.startsWith("before")) {
        await harness.deliver(bot, stopEvent);
        await harness.settle();
      }
      await harness.deliver(bot, later);
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(1));
      await harness.deliver(
        bot,
        promptAt("earlier", "2025-06-01T12:00:05.000Z")
      );
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(2));
      if (stopArrives.startsWith("after")) {
        await harness.deliver(bot, stopEvent);
      }
    } finally {
      await harness.shutdown();
    }
    expect(handled).toEqual([{ text: "after the stop", skipped: [] }]);
    expect(harness.logger.info).toHaveBeenCalledWith(
      QUEUED_PROMPT_CANCELLED,
      expect.objectContaining({ messageId: "earlier" })
    );
  });

  it("runs a queued prompt sent after the stop when the stop lands as the older prompt's turn starts", async () => {
    const harness = createStopHarness({ concurrency: "queue" });
    const bot = await harness.createBot();
    const handled: { skipped: string[]; text: string }[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    bot.onNewMention(async (_thread, message, context) => {
      handled.push({
        text: message.text,
        skipped: context?.skipped.map((skipped) => skipped.id) ?? [],
      });
      if (handled.length === 1) {
        await held;
      }
    });
    const later = promptAt("later", "2026-01-01T12:00:02.000Z");
    later.agentActivity.content.body = "after the stop";
    try {
      await harness.deliver(
        bot,
        createAgentSessionPayload({ sourceCommentBody: "first" })
      );
      await vi.waitFor(() => expect(handled).toHaveLength(1));
      await harness.deliver(bot, later);
      await harness.deliver(
        bot,
        promptAt("earlier", "2025-06-01T12:00:05.000Z")
      );
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(2));

      // Deliver the stop after Chat has emptied the queue and found both
      // prompts still runnable, so only the turn's own check can see it.
      const { state } = harness;
      const setMax = vi.spyOn(state, "setMax");
      const dequeue = state.dequeue.bind(state);
      let emptied = false;
      vi.spyOn(state, "dequeue").mockImplementation(async (key) => {
        const entry = await dequeue(key);
        emptied ||= entry === null;
        return entry;
      });
      const get = state.get.bind(state);
      let checks = 0;
      vi.spyOn(state, "get").mockImplementation(async (key: string) => {
        const value = await get(key);
        if (emptied && key.startsWith("abort-scope:")) {
          checks += 1;
          if (checks === 2) {
            await harness.deliver(bot, stopEvent);
            await vi.waitFor(() => expect(setMax).toHaveBeenCalled());
          }
        }
        return value;
      });
      release();
      await vi.waitFor(() => expect(handled).toHaveLength(2));
    } finally {
      release();
      await harness.shutdown();
    }
    expect(handled).toEqual([
      { text: "first", skipped: [] },
      { text: "after the stop", skipped: [] },
    ]);
    expect(harness.logger.info).toHaveBeenCalledWith(
      PROMPT_SKIPPED,
      expect.objectContaining({ messageId: "earlier" })
    );
  });

  it("leaves a prompt running when the stop was sent before it", async () => {
    const harness = createStopHarness();
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    const stopped = vi.fn();
    receiver.onAgentSessionStopped(stopped);
    let signal: AbortSignal | undefined;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    worker.onNewMention(async (thread) => {
      signal = thread.signal;
      await held;
    });
    try {
      // The stop fixture's activity was created at 2026-01-01T12:00:01.000Z.
      await harness.deliver(
        worker,
        promptAt("newer", "2026-01-01T12:00:02.000Z")
      );
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));

      // Linear built this delivery after the prompt. The activity time decides.
      await harness.deliver(receiver, {
        ...stopEvent,
        createdAt: "2026-01-01T12:00:05.000Z",
      });
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
      // Longer than two of Chat's 250 ms cancellation polls.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(signal?.aborted).toBe(false);
      // Every stop request is acknowledged, including one that cancels nothing.
      expect(harness.responses()).toEqual(["Stopped."]);
    } finally {
      release();
      await harness.shutdown();
    }
  });

  it("stops every turn running in the session from another Chat instance", async () => {
    const harness = createStopHarness({ concurrency: "concurrent" });
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    const signals: AbortSignal[] = [];
    worker.onNewMention(async (thread) => {
      signals.push(thread.signal);
      await untilAborted(thread.signal);
    });
    try {
      await harness.deliver(worker, createAgentSessionPayload());
      await harness.deliver(
        worker,
        promptAt("second", "2025-06-01T12:00:05.000Z")
      );
      await vi.waitFor(() => expect(signals).toHaveLength(2));

      await harness.deliver(receiver, stopEvent);
      await vi.waitFor(() =>
        expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
      );
    } finally {
      await harness.shutdown();
    }
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("handles a redelivered stop once and a second stop separately", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    try {
      await harness.deliver(bot, stopEvent);
      await harness.deliver(bot, stopEvent);
      await harness.settle();
      expect(stopped).toHaveBeenCalledTimes(1);
      expect(harness.responses()).toEqual(["Stopped."]);

      await harness.deliver(bot, {
        ...stopEvent,
        agentActivity: { ...stopEvent.agentActivity, id: "stop-2" },
      });
    } finally {
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(2);
  });

  it("requests a retry for a redelivery while the first delivery is still being handled", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stopped = vi.fn(() => held);
    bot.onAgentSessionStopped(stopped);
    const first = harness.deliver(bot, stopEvent);
    try {
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
      await harness.deliver(bot, stopEvent, {}, 500);
      expect(harness.responses()).toEqual([]);
    } finally {
      release();
      await first;
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(harness.responses()).toEqual(["Stopped."]);
  });

  it("does not repeat a successful stop response when the activity cannot be read", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const receiver = await harness.createBot();
    harness.createAgentActivity.mockResolvedValueOnce({
      success: true,
      get agentActivity(): never {
        throw new Error("Linear returned 503 on the activity lookup");
      },
    });
    try {
      await harness.deliver(bot, stopEvent);
      await harness.settle();
      await harness.deliver(receiver, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Stopped."]);
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it.each([
    "default",
    "post",
    "stream",
  ] as const)("does not count an unsuccessful %s mutation as a stop response", async (kind) => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    harness.createAgentActivity.mockResolvedValueOnce({
      ...createMockAgentActivityPayload("failed", {}),
      success: false,
    });
    if (kind !== "default") {
      bot.onAgentSessionStopped(async ({ threadId }) => {
        async function* stream() {
          yield "Cancelled.";
        }
        await bot
          .thread(threadId)
          .post(kind === "stream" ? stream() : "Cancelled.");
      });
    }
    try {
      await harness.deliver(bot, stopEvent, {}, kind === "default" ? 500 : 200);
      await harness.settle();
      await harness.deliver(bot, stopEvent);
      await harness.settle();
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual([
      kind === "default" ? "Stopped." : "Cancelled.",
      "Stopped.",
    ]);
  });

  it("returns a retryable failure without waitUntil and only retries the response", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    harness.createAgentActivity.mockRejectedValueOnce(
      new Error("Linear returned 503")
    );
    const body = JSON.stringify({ ...stopEvent, webhookTimestamp: Date.now() });
    const deliver = () =>
      bot.webhooks.linear(buildWebhookRequest(body, signPayload(body)));
    try {
      expect((await deliver()).status).toBe(500);
      expect((await deliver()).status).toBe(200);
      expect((await deliver()).status).toBe(200);
    } finally {
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(harness.createAgentActivity).toHaveBeenCalledTimes(2);
  });

  it("retries only the final response when a stop is redelivered after the response failed", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    const failure = new Error("Linear returned 503");
    harness.createAgentActivity.mockRejectedValueOnce(failure);
    try {
      await harness.deliver(bot, stopEvent, {}, 500);
      await harness.settle();
      expect(harness.logger.error).toHaveBeenCalledExactlyOnceWith(
        "Failed to process Linear stop event",
        expect.objectContaining({ error: failure })
      );

      await harness.deliver(bot, stopEvent);
      await harness.settle();
      expect(stopped).toHaveBeenCalledTimes(1);
      expect(harness.createAgentActivity).toHaveBeenCalledTimes(2);
      await expect(
        harness.createAgentActivity.mock.results[1]?.value
      ).resolves.toBeDefined();

      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(harness.responses()).toEqual(["Stopped.", "Stopped."]);
    expect(harness.logger.error).toHaveBeenCalledTimes(1);
  });

  it("does not cancel a newer turn when a stop without a recorded time is redelivered", async () => {
    const state = createMemoryState();
    Object.defineProperty(state, "setMax", { value: undefined });
    const harness = createStopHarness({ state });
    const bot = await harness.createBot();
    harness.createAgentActivity.mockRejectedValueOnce(
      new Error("Linear returned 503")
    );
    let signal: AbortSignal | undefined;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    bot.onNewMention(async (thread) => {
      signal = thread.signal;
      await held;
    });
    try {
      await harness.deliver(bot, stopEvent, {}, 500);
      await harness.settle();
      await harness.deliver(bot, promptAt("newer", "2026-01-01T12:00:02.000Z"));
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));

      await harness.deliver(bot, stopEvent);
      await vi.waitFor(() =>
        expect(harness.responses()).toEqual(["Stopped.", "Stopped."])
      );
      expect(signal?.aborted).toBe(false);
    } finally {
      release();
      await harness.shutdown();
    }
  });

  it("does not cancel a newer turn when a stop without a timestamp is redelivered later", async () => {
    const harness = createStopHarness();
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    const { createdAt: _createdAt, ...activity } = stopEvent.agentActivity;
    const undatedStop = { ...stopEvent, agentActivity: activity };
    let signal: AbortSignal | undefined;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    worker.onNewMention(async (thread) => {
      signal = thread.signal;
      await held;
    });
    try {
      await harness.deliver(receiver, undatedStop);
      await harness.settle();
      await harness.deliver(
        worker,
        promptAt("newer", "2026-01-01T12:00:02.000Z")
      );
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));

      // Linear built this delivery after the newer prompt was sent.
      await harness.deliver(receiver, {
        ...undatedStop,
        createdAt: "2026-01-01T12:00:03.000Z",
      });
      // Longer than two of Chat's 250 ms cancellation polls.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(signal?.aborted).toBe(false);
    } finally {
      release();
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Stopped."]);
  });

  it("handles a stop when its status cannot be read", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    const get = harness.state.get.bind(harness.state);
    vi.spyOn(harness.state, "get").mockImplementation(async (key: string) => {
      if (key.startsWith("linear:stop:")) {
        throw new Error("State unavailable");
      }
      return await get(key);
    });
    try {
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(harness.responses()).toEqual(["Stopped."]);
  });

  it("handles a second stop while the first is still being handled", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stopped = vi.fn(() => held);
    bot.onAgentSessionStopped(stopped);
    const first = harness.deliver(bot, stopEvent);
    let second: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
      second = harness.deliver(bot, {
        ...stopEvent,
        agentActivity: { ...stopEvent.agentActivity, id: "stop-2" },
      });
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(2));
    } finally {
      release();
      await Promise.all([first, second]);
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Stopped.", "Stopped."]);
  });

  it("ignores a stop redelivered an hour after it was acknowledged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const harness = createStopHarness({
      installation: { expiresAt: Date.now() + 24 * 60 * 60 * 1000 },
    });
    const bot = await harness.createBot();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    try {
      await harness.deliver(bot, stopEvent);
      await harness.settle();
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      await harness.deliver(bot, stopEvent);
      await harness.settle();
    } finally {
      vi.useRealTimers();
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(harness.responses()).toEqual(["Stopped."]);
  });

  it.each([
    "default",
    "post",
    "stream",
  ] as const)("prevents a late %s reply from duplicating a redelivery's response", async (kind) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const receiver = await harness.createBot();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stopped = vi.fn(async () => {
      await held;
      if (kind === "default") {
        return;
      }
      async function* stream() {
        yield "Custom.";
      }
      await bot
        .thread(SESSION_THREAD)
        .post(kind === "post" ? "Custom." : stream());
    });
    bot.onAgentSessionStopped(stopped);
    receiver.onAgentSessionStopped(stopped);
    const first = harness.deliver(bot, stopEvent);
    try {
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
      vi.setSystemTime(Date.now() + 61_000);
      await harness.deliver(receiver, stopEvent);
      expect(harness.responses()).toEqual(["Stopped."]);
    } finally {
      release();
      vi.useRealTimers();
      await first;
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(harness.responses()).toEqual(["Stopped."]);
  });

  it("lets a slow handler reclaim its expired lease when there was no redelivery", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const harness = createStopHarness();
    const bot = await harness.createBot();
    bot.onAgentSessionStopped(async ({ threadId }) => {
      vi.setSystemTime(Date.now() + 61_000);
      await bot.thread(threadId).post("Custom.");
    });
    try {
      await harness.deliver(bot, stopEvent);
      await harness.deliver(bot, stopEvent);
    } finally {
      vi.useRealTimers();
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Custom."]);
  });

  it("records a custom response before a slow handler finishes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const receiver = await harness.createBot();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sent = false;
    bot.onAgentSessionStopped(async ({ threadId }) => {
      await bot.thread(threadId).post("Custom.");
      sent = true;
      await held;
    });
    const first = harness.deliver(bot, stopEvent);
    try {
      await vi.waitFor(() => expect(sent).toBe(true));
      vi.setSystemTime(Date.now() + 61_000);
      await harness.deliver(receiver, stopEvent);
    } finally {
      release();
      vi.useRealTimers();
      await first;
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Custom."]);
  });

  it("allows the responding stop handler to keep writing without a default reply", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    bot.onAgentSessionStopped(async ({ threadId }) => {
      const thread = bot.thread(threadId);
      await thread.post("Stopped.");
      await thread.startTyping("Preparing summary");
      await thread.post("No changes saved.");
      async function* summary() {
        yield "Ready for another request.";
      }
      await thread.post(summary());
    });
    try {
      await harness.deliver(bot, stopEvent);
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(
      harness.createAgentActivity.mock.calls.map(([input]) => input.content)
    ).toEqual([
      { type: "response", body: "Stopped." },
      { type: "thought", body: "Preparing summary" },
      { type: "response", body: "No changes saved." },
      { type: "response", body: "Ready for another request." },
    ]);
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("posts a final response when no stop handler replies", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    try {
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(harness.createAgentActivity).toHaveBeenCalledExactlyOnceWith({
      agentSessionId: "agent-session-1",
      content: { type: "response", body: "Stopped." },
    });
  });

  it("leaves the final response to a stop handler that posts one", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    bot.onAgentSessionStopped(async ({ threadId }) => {
      await bot.thread(threadId).post("Cancelled at your request.");
    });
    try {
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Cancelled at your request."]);
  });

  it.each([
    ["a post", (thread: Thread) => thread.post("Late answer")],
    ["a typing update", (thread: Thread) => thread.startTyping("Working")],
    [
      "a streamed task",
      (thread: Thread) =>
        thread.post(
          (async function* () {
            yield {
              type: "task_update" as const,
              id: "task",
              title: "Search",
              status: "in_progress" as const,
            };
          })()
        ),
    ],
    [
      "a streamed failed task",
      (thread: Thread) =>
        thread.post(
          (async function* () {
            yield {
              type: "task_update" as const,
              id: "task",
              title: "Search",
              status: "error" as const,
              output: "Failed",
            };
          })()
        ),
    ],
    [
      "a streamed plan",
      (thread: Thread) =>
        thread.post(
          (async function* () {
            yield { type: "plan_update" as const, title: "Next" };
          })()
        ),
    ],
  ])("rejects %s from the stopped turn before Chat polls for the stop", async (_name, write) => {
    const harness = createStopHarness();
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    let abortedBeforeWrite: boolean | undefined;
    let outcome: Promise<unknown> | undefined;
    worker.onNewMention(async (thread) => {
      started = true;
      await held;
      abortedBeforeWrite = thread.signal.aborted;
      outcome = write(thread);
      await outcome;
    });
    try {
      await harness.deliver(worker, createAgentSessionPayload());
      await vi.waitFor(() => expect(started).toBe(true));
      await harness.deliver(receiver, stopEvent);
      await vi.waitFor(() => expect(harness.responses()).toEqual(["Stopped."]));
      release();
      await vi.waitFor(() => expect(outcome).toBeDefined());
      await expect(outcome).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release();
      await harness.shutdown();
    }
    // Chat's poll had not reached the turn, so the adapter read the stop itself.
    expect(abortedBeforeWrite).toBe(false);
    expect(harness.createAgentActivity).toHaveBeenCalledTimes(1);
    expect(harness.updateAgentSession).not.toHaveBeenCalled();
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("rejects a write the stopped turn starts after its handler returns", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    let late: Promise<unknown> | undefined;
    let started = false;
    bot.onNewMention(async (thread) => {
      started = true;
      await untilAborted(thread.signal).catch(() => undefined);
      setTimeout(() => {
        late = thread.post("Late answer");
        late.catch(() => undefined);
      }, 20);
    });
    try {
      await harness.deliver(bot, createAgentSessionPayload());
      await vi.waitFor(() => expect(started).toBe(true));
      await harness.deliver(bot, stopEvent);
      await vi.waitFor(() => expect(late).toBeDefined());
      await expect(late).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Stopped."]);
  });

  it.each([
    ["a new session", "comment-root", () => createAgentSessionPayload()],
    [
      "a follow-up prompt",
      "early",
      () => promptAt("early", "2025-06-01T12:00:05.000Z"),
    ],
  ])("stops %s whose delivery was built after the stop", async (_name, messageId, prompt) => {
    const harness = createStopHarness({
      concurrency: { strategy: "debounce", debounceMs: 200 },
    });
    const bot = await harness.createBot();
    const mention = vi.fn();
    bot.onNewMention(mention);
    try {
      // The prompt predates the stop fixture. Only the delivery is later.
      await harness.deliver(bot, {
        ...prompt(),
        createdAt: "2026-01-01T12:00:05.000Z",
      });
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(1));
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(mention).not.toHaveBeenCalled();
    expect(harness.logger.info).toHaveBeenCalledWith(
      QUEUED_PROMPT_CANCELLED,
      expect.objectContaining({ messageId })
    );
  });

  it("stops a prompt created in the same millisecond as the stop", async () => {
    const harness = createStopHarness();
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    let signal: AbortSignal | undefined;
    worker.onNewMention(async (thread) => {
      signal = thread.signal;
      await untilAborted(thread.signal);
    });
    try {
      await harness.deliver(
        worker,
        promptAt("same", stopEvent.agentActivity.createdAt)
      );
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));
      await harness.deliver(receiver, stopEvent);
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    } finally {
      await harness.shutdown();
    }
  });

  it("stops a prompt that has no usable timestamp", async () => {
    const harness = createStopHarness();
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    let signal: AbortSignal | undefined;
    let sent: number | undefined;
    worker.onNewMention(async (thread, message) => {
      signal = thread.signal;
      sent = message.metadata.dateSent.getTime();
      await untilAborted(thread.signal);
    });
    const stoppedAt = new Date(Date.now() + 60_000).toISOString();
    try {
      await harness.deliver(worker, promptAt("undated", "not a date"));
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));
      expect(sent).toBeNaN();
      await harness.deliver(receiver, {
        ...stopEvent,
        agentActivity: { ...stopEvent.agentActivity, createdAt: stoppedAt },
      });
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    } finally {
      await harness.shutdown();
    }
    expect(harness.logger.warn).not.toHaveBeenCalled();
  });

  it("dates a new session by its delivery when the session has no creation time", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    let sent: string | undefined;
    bot.onNewMention((_thread, message) => {
      sent = message.metadata.dateSent.toISOString();
    });
    const payload = createAgentSessionPayload();
    const { createdAt: _createdAt, ...agentSession } = payload.agentSession;
    try {
      await harness.deliver(bot, { ...payload, agentSession });
      await vi.waitFor(() => expect(sent).toBe("2025-06-01T12:00:00.000Z"));
    } finally {
      await harness.shutdown();
    }
  });

  it("orders a stop by its delivery time when the activity has no timestamp", async () => {
    const harness = createStopHarness({
      concurrency: { strategy: "debounce", debounceMs: 200 },
    });
    const bot = await harness.createBot();
    const mention = vi.fn();
    bot.onNewMention(mention);
    const { createdAt: _createdAt, ...activity } = stopEvent.agentActivity;
    try {
      await harness.deliver(bot, createAgentSessionPayload());
      await vi.waitFor(() => expect(harness.enqueue).toHaveBeenCalledTimes(1));
      await harness.deliver(bot, { ...stopEvent, agentActivity: activity });
    } finally {
      await harness.shutdown();
    }
    expect(mention).not.toHaveBeenCalled();
    expect(harness.logger.info).toHaveBeenCalledWith(
      QUEUED_PROMPT_CANCELLED,
      expect.objectContaining({ messageId: "comment-root" })
    );
  });

  it("ends a stopped turn quietly when its handler throws another abort error", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    let thrown: unknown;
    let started = false;
    bot.onNewMention(async (thread) => {
      started = true;
      await untilAborted(thread.signal).catch(() => undefined);
      thrown = new DOMException("The model request was aborted", "AbortError");
      throw thrown;
    });
    try {
      await harness.deliver(bot, createAgentSessionPayload());
      await vi.waitFor(() => expect(started).toBe(true));
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(thrown).toBeInstanceOf(DOMException);
    expect(harness.responses()).toEqual(["Stopped."]);
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("reports an unrelated error from a stopped turn", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const failure = new TypeError("Cannot read the tool result");
    let started = false;
    bot.onNewMention(async (thread) => {
      started = true;
      await untilAborted(thread.signal).catch(() => undefined);
      throw failure;
    });
    try {
      await harness.deliver(bot, createAgentSessionPayload());
      await vi.waitFor(() => expect(started).toBe(true));
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(harness.logger.error).toHaveBeenCalledWith(
      "Message processing error",
      expect.objectContaining({ error: failure })
    );
  });

  it("counts a streamed reply from the stop handler as the final response", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    bot.onAgentSessionStopped(async ({ threadId }) => {
      await bot.thread(threadId).post(
        (async function* () {
          yield "Cancelled at your request.";
        })()
      );
    });
    try {
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Cancelled at your request."]);
  });

  it("reports an abort error thrown by a turn that was not stopped", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const failure = new DOMException(
      "The model request was aborted",
      "AbortError"
    );
    bot.onNewMention(() => {
      throw failure;
    });
    try {
      await harness.deliver(bot, createAgentSessionPayload());
    } finally {
      await harness.shutdown();
    }
    expect(harness.logger.error).toHaveBeenCalledWith(
      "Message processing error",
      expect.objectContaining({ error: failure })
    );
  });

  it("lets a stopped turn write to a different session", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    let started = false;
    let outcome: Promise<unknown> | undefined;
    bot.onNewMention(async (thread) => {
      started = true;
      await untilAborted(thread.signal).catch(() => undefined);
      outcome = bot.thread(OTHER_SESSION_THREAD).post("Elsewhere");
      await outcome;
    });
    try {
      await harness.deliver(bot, createAgentSessionPayload());
      await vi.waitFor(() => expect(started).toBe(true));
      await harness.deliver(bot, stopEvent);
      await vi.waitFor(() => expect(outcome).toBeDefined());
      await expect(outcome).resolves.toBeDefined();
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toContain("Elsewhere");
  });

  it("still posts the final response when the stop handler replies in another session", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    bot.onAgentSessionStopped(async () => {
      await bot.thread(OTHER_SESSION_THREAD).post("Note");
    });
    try {
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Note", "Stopped."]);
  });

  it.each([
    ["post", "Cancelled." as const],
    [
      "stream",
      (async function* () {
        yield "Cancelled.";
      })(),
    ],
  ])("still posts the final response when the stop handler's %s fails", async (_name, reply) => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    harness.createAgentActivity.mockRejectedValueOnce(
      new Error("Linear is unavailable")
    );
    bot.onAgentSessionStopped(async ({ threadId }) => {
      await bot.thread(threadId).post(reply);
    });
    try {
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Cancelled.", "Stopped."]);
  });

  it("runs the handler when the turn cannot be bound to stop requests", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const mention = vi.fn();
    bot.onNewMention(mention);
    const get = harness.state.get.bind(harness.state);
    vi.spyOn(harness.state, "get").mockImplementation(async (key: string) => {
      if (key.startsWith("abort-scope:")) {
        throw new Error("State unavailable");
      }
      return await get(key);
    });
    try {
      await harness.deliver(bot, createAgentSessionPayload());
    } finally {
      await harness.shutdown();
    }
    expect(mention).toHaveBeenCalledTimes(1);
    expect(harness.logger.warn).toHaveBeenCalledWith(
      "Could not bind Linear turn to stop requests",
      expect.objectContaining({ agentSessionId: "agent-session-1" })
    );
  });

  it("writes when the stop state cannot be read", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    let fail = false;
    const get = harness.state.get.bind(harness.state);
    vi.spyOn(harness.state, "get").mockImplementation(async (key: string) => {
      if (fail && key.startsWith("abort-scope:")) {
        throw new Error("State unavailable");
      }
      return await get(key);
    });
    bot.onNewMention(async (thread) => {
      fail = true;
      await thread.post("Answer");
    });
    try {
      await harness.deliver(bot, createAgentSessionPayload());
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Answer"]);
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("preserves the stop time when retrying a failed stop write", async () => {
    const harness = createStopHarness();
    const receiver = await harness.createBot();
    const worker = await harness.createBot();
    const handled: string[] = [];
    worker.onNewMention((_thread, message) => {
      handled.push(message.id);
    });
    vi.spyOn(harness.state, "setMax").mockRejectedValueOnce(
      new Error("State unavailable")
    );
    try {
      // The stop was sent at :01, before the newer prompt but delivered after it.
      await harness.deliver(receiver, {
        ...stopEvent,
        createdAt: "2026-01-01T12:00:03.000Z",
      });
      await harness.settle();
      await harness.deliver(
        worker,
        promptAt("older", "2026-01-01T12:00:00.000Z")
      );
      await harness.settle();
      await harness.deliver(
        worker,
        promptAt("newer", "2026-01-01T12:00:02.000Z")
      );
    } finally {
      await harness.shutdown();
    }
    expect(handled).toEqual(["newer"]);
  });

  it("cancels the active turn when the stop cannot be recorded", async () => {
    const harness = createStopHarness();
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    let signal: AbortSignal | undefined;
    worker.onNewMention(async (thread) => {
      signal = thread.signal;
      await untilAborted(thread.signal);
    });
    try {
      await harness.deliver(worker, createAgentSessionPayload());
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));
      vi.spyOn(harness.state, "setMax").mockRejectedValueOnce(
        new Error("State unavailable")
      );
      await harness.deliver(receiver, stopEvent);
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    } finally {
      await harness.shutdown();
    }
    expect(harness.logger.warn).toHaveBeenCalledWith(
      "Could not record Linear stop request",
      expect.objectContaining({ threadId: SESSION_THREAD })
    );
    expect(harness.responses()).toEqual(["Stopped."]);
  });

  it("handles a stop when its delivery cannot be deduplicated", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    vi.spyOn(harness.state, "acquireLock").mockRejectedValueOnce(
      new Error("State unavailable")
    );
    try {
      await harness.deliver(bot, stopEvent);
    } finally {
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(harness.responses()).toEqual(["Stopped."]);
  });

  it.each([
    [true, "rejects"],
    [false, "resolves"],
  ] as const)("with propagateHandlerErrors %s, a failed final response %s the background task", async (propagateHandlerErrors) => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const failure = new Error("Linear is unavailable");
    harness.createAgentActivity.mockRejectedValueOnce(failure);
    await harness.deliver(bot, stopEvent, { propagateHandlerErrors }, 500);
    const [result] = await Promise.allSettled(harness.tasks);
    await harness.shutdown();
    expect(result).toEqual(
      propagateHandlerErrors
        ? { status: "rejected", reason: failure }
        : { status: "fulfilled", value: undefined }
    );
    expect(harness.logger.error).toHaveBeenCalledWith(
      "Failed to process Linear stop event",
      expect.objectContaining({ error: failure, threadId: SESSION_THREAD })
    );
  });

  it("dispatches comment mentions when the adapter is not in agent-sessions mode", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot("comments");
    const texts: string[] = [];
    bot.onNewMention((_thread, message) => {
      texts.push(message.text);
    });
    try {
      await harness.deliver(
        bot,
        createCommentPayload({ body: "@test-bot summarize this issue" })
      );
      await vi.waitFor(() =>
        expect(texts).toEqual(["@test-bot summarize this issue"])
      );
    } finally {
      await harness.shutdown();
    }
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("falls back to cancelling the active turn when the state adapter has no setMax", async () => {
    const state = createMemoryState();
    Object.defineProperty(state, "setMax", { value: undefined });
    const harness = createStopHarness({ state });
    const worker = await harness.createBot();
    const receiver = await harness.createBot();
    let signal: AbortSignal | undefined;
    worker.onNewMention(async (thread) => {
      signal = thread.signal;
      await untilAborted(thread.signal);
    });
    try {
      await harness.deliver(worker, createAgentSessionPayload());
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));
      await harness.deliver(receiver, stopEvent);
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    } finally {
      await harness.shutdown();
    }
    expect(harness.responses()).toEqual(["Stopped."]);
    expect(harness.logger.error).not.toHaveBeenCalled();
  });

  it("requires an installation to cancel a turn outside a webhook", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    let signal: AbortSignal | undefined;
    bot.onNewMention(async (thread) => {
      signal = thread.signal;
      await untilAborted(thread.signal);
    });
    try {
      await harness.deliver(bot, createAgentSessionPayload());
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));

      await expect(bot.abortTurn(SESSION_THREAD)).rejects.toThrow(
        NO_INSTALLATION_CONTEXT_PATTERN
      );
      expect(signal?.aborted).toBe(false);

      await bot
        .getAdapter("linear")
        .withInstallation("org-123", () => bot.abortTurn(SESSION_THREAD));
      expect(signal?.aborted).toBe(true);
    } finally {
      await harness.shutdown();
    }
  });

  it("still acknowledges a stop when cancellation fails", async () => {
    const logger = createMockLogger();
    const adapter = createMultiTenantAdapter(logger, "agent-sessions");
    const createAgentActivity = vi.fn(
      async (input: { content: Record<string, unknown> }) =>
        createMockAgentActivityPayload("activity-1", input.content)
    );
    vi.spyOn(adapter as never, "getClient" as never).mockReturnValue({
      createAgentActivity,
    } as never);
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    await adapter.setInstallation("org-123", createInstallation());
    vi.mocked(chat.abortTurn).mockRejectedValueOnce(
      new Error("State unavailable")
    );
    const body = JSON.stringify({ ...stopEvent, webhookTimestamp: Date.now() });
    const tasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(buildWebhookRequest(body, signPayload(body)), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);
    expect(logger.warn).toHaveBeenCalledWith(
      "Failed to abort Linear agent session",
      expect.objectContaining({ threadId: SESSION_THREAD })
    );
    expect(chat.processAgentSessionStopped).toHaveBeenCalledTimes(1);
    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(createAgentActivity).toHaveBeenCalledExactlyOnceWith({
      agentSessionId: "agent-session-1",
      content: { type: "response", body: "Stopped." },
    });
  });

  it("scopes concurrency by organization only for multi-tenant agent sessions", async () => {
    expect(
      createWebhookAdapter(
        createMockLogger(),
        "agent-sessions"
      ).getConcurrencyScope()
    ).toBeUndefined();
    expect(
      createMultiTenantAdapter(
        createMockLogger(),
        "comments"
      ).getConcurrencyScope()
    ).toBeUndefined();

    const harness = createStopHarness();
    const bot = await harness.createBot();
    const adapter = bot.getAdapter("linear");
    try {
      await expect(
        adapter.withInstallation("org-123", () => adapter.getConcurrencyScope())
      ).resolves.toBe("org-123");
    } finally {
      await harness.shutdown();
    }
  });

  it("handles a stop that carries the issue as a nested object", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    const { issueId: _issueId, ...agentSession } = stopEvent.agentSession;
    try {
      await harness.deliver(bot, {
        ...stopEvent,
        agentSession: { ...agentSession, issue: { id: "issue-123" } },
      });
    } finally {
      await harness.shutdown();
    }
    expect(stopped).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId: SESSION_THREAD })
    );
  });

  it("ignores a stop for a session without an issue", async () => {
    const harness = createStopHarness();
    const bot = await harness.createBot();
    const stopped = vi.fn();
    bot.onAgentSessionStopped(stopped);
    const { issueId: _issueId, ...agentSession } = stopEvent.agentSession;
    try {
      await harness.deliver(bot, { ...stopEvent, agentSession });
    } finally {
      await harness.shutdown();
    }
    expect(stopped).not.toHaveBeenCalled();
    expect(harness.createAgentActivity).not.toHaveBeenCalled();
    expect(harness.logger.warn).toHaveBeenCalledWith(
      "Ignoring Linear stop request without an issue",
      { agentSessionId: "agent-session-1" }
    );
  });

  it("ignores a stop and a prompt for a session that belongs to another app user", async () => {
    const logger = createMockLogger();
    const adapter = createMultiTenantAdapter(logger, "agent-sessions");
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    await adapter.setInstallation(
      "org-123",
      createInstallation({ botUserId: "another-bot" })
    );
    const events = [
      stopEvent,
      createAgentSessionPayload({ action: "prompted" }),
    ];
    for (const event of events) {
      const body = JSON.stringify({ ...event, webhookTimestamp: Date.now() });
      const response = await adapter.handleWebhook(
        buildWebhookRequest(body, signPayload(body))
      );
      expect(response.status).toBe(200);
    }
    expect(chat.abortTurn).not.toHaveBeenCalled();
    expect(chat.processAgentSessionStopped).not.toHaveBeenCalled();
    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "Ignoring agent session event from another bot",
      {
        action: "prompted",
        agentSessionId: "agent-session-1",
        appUserId: "bot-user-id",
      }
    );
  });
});

describe("handleWebhook - reaction events", () => {
  it("should log reaction events", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = {
      getLogger: () => logger,
      getState: vi.fn(),
      getUserName: () => "test-bot",
      handleIncomingMessage: vi.fn(),
      processMessage: vi.fn(),
    };
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createReactionPayload({ emoji: "\u{1F525}" });
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(logger.debug).toHaveBeenCalledWith(
      "Received reaction webhook",
      expect.objectContaining({
        emoji: "\u{1F525}",
        action: "create",
      })
    );
  });

  it("should silently return when chat is not initialized for reactions", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    // chat is null

    const payload = createReactionPayload();
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    // Should not log debug since chat is null
    expect(logger.debug).not.toHaveBeenCalledWith(
      "Received reaction webhook",
      expect.any(Object)
    );
  });
});

// =============================================================================
// Webhook - unknown event types
// =============================================================================

describe("handleWebhook - unknown event types", () => {
  it("should return 200 for unhandled event types", async () => {
    const adapter = createWebhookAdapter();
    const payload = {
      type: "Issue",
      action: "create",
      webhookTimestamp: Date.now(),
      data: { id: "issue-1" },
      actor: { id: "user-1", name: "Test", type: "user" },
    };
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("OK");
  });
});

// =============================================================================
// buildMessage (tested indirectly through webhook handling)
// =============================================================================

describe("buildMessage via webhook", () => {
  it("should set author fields from webhook comment user", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload({ actorType: "user" });
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    await adapter.handleWebhook(request);

    const message = mockChat.processMessage.mock.calls[0][2];
    expect(message.author.userName).toBe("Test User");
    expect(message.author.fullName).toBe("Test User");
    expect(message.author.isBot).toBe(false);
    expect(message.author.isMe).toBe(false);
  });

  it("should ignore application actor type for comment authors", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload({ actorType: "application" });
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    await adapter.handleWebhook(request);

    const message = mockChat.processMessage.mock.calls[0][2];
    expect(message.author.isBot).toBe(false);
  });

  it("should ignore integration actor type for comment authors", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload({ actorType: "integration" });
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    await adapter.handleWebhook(request);

    const message = mockChat.processMessage.mock.calls[0][2];
    expect(message.author.isBot).toBe(false);
  });

  it("should set dateSent from createdAt", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload();
    payload.data.createdAt = "2025-03-15T10:30:00.000Z";
    payload.data.updatedAt = "2025-03-15T10:30:00.000Z";
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    await adapter.handleWebhook(request);

    const message = mockChat.processMessage.mock.calls[0][2];
    expect(message.metadata.dateSent).toEqual(
      new Date("2025-03-15T10:30:00.000Z")
    );
    expect(message.metadata.edited).toBe(false);
  });

  it("should detect edited messages from differing createdAt/updatedAt", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload();
    payload.data.createdAt = "2025-03-15T10:30:00.000Z";
    payload.data.updatedAt = "2025-03-15T11:00:00.000Z";
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    await adapter.handleWebhook(request);

    const message = mockChat.processMessage.mock.calls[0][2];
    expect(message.metadata.edited).toBe(true);
    expect(message.metadata.editedAt).toEqual(
      new Date("2025-03-15T11:00:00.000Z")
    );
  });

  it("should include raw comment data in message", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payload = createCommentPayload({ body: "Some text" });
    const body = JSON.stringify(payload);
    const sig = signPayload(body);
    const request = buildWebhookRequest(body, sig);
    await adapter.handleWebhook(request);

    const message = mockChat.processMessage.mock.calls[0][2];
    const raw = expectCommentRawMessage(message.raw);
    expect(raw.comment.body).toBe("Some text");
    expect(raw.comment.issueId).toBe("issue-123");
    expect(raw.organizationId).toBe("org-123");
  });
});

// =============================================================================
// postMessage
// =============================================================================

describe("postMessage", () => {
  it("should create comment via linearClient.createComment", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockComment = {
      id: "new-comment-1",
      body: "Bot reply",
      createdAt: new Date("2025-06-01T12:00:00.000Z"),
      updatedAt: new Date("2025-06-01T12:00:00.000Z"),
      url: "https://linear.app/test/comment/new-comment-1",
    };
    const mockCreateComment = vi.fn().mockResolvedValue({
      comment: Promise.resolve(mockComment),
    });
    (
      adapter as unknown as {
        linearClient: { createComment: typeof mockCreateComment };
      }
    ).linearClient = {
      createComment: mockCreateComment,
    } as never;

    const result = await adapter.postMessage(
      "linear:issue-123:c:parent-comment",
      "Hello from bot"
    );

    expect(mockCreateComment).toHaveBeenCalledWith({
      issueId: "issue-123",
      body: "Hello from bot",
      parentId: "parent-comment",
    });
    expect(result.id).toBe("new-comment-1");
    expect(result.threadId).toBe("linear:issue-123:c:parent-comment");
    expect(expectCommentRawMessage(result.raw).comment.body).toBe("Bot reply");
  });

  it("should create top-level comment for issue-level threads", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockComment = {
      id: "top-comment-1",
      body: "Top-level comment",
      createdAt: new Date("2025-06-01T12:00:00.000Z"),
      updatedAt: new Date("2025-06-01T12:00:00.000Z"),
      url: "https://linear.app/test/comment/top-comment-1",
    };
    const mockCreateComment = vi.fn().mockResolvedValue({
      comment: Promise.resolve(mockComment),
    });
    (
      adapter as unknown as {
        linearClient: { createComment: typeof mockCreateComment };
      }
    ).linearClient = {
      createComment: mockCreateComment,
    } as never;

    await adapter.postMessage("linear:issue-123", "Hello");

    expect(mockCreateComment).toHaveBeenCalledWith({
      issueId: "issue-123",
      body: "Hello",
      parentId: undefined,
    });
  });

  it("should throw when comment creation returns null", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockCreateComment = vi.fn().mockResolvedValue({
      comment: Promise.resolve(null),
    });
    (
      adapter as unknown as {
        linearClient: { createComment: typeof mockCreateComment };
      }
    ).linearClient = {
      createComment: mockCreateComment,
    } as never;

    await expect(
      adapter.postMessage("linear:issue-123", "Hello")
    ).rejects.toThrow("Failed to create comment on Linear issue");
  });

  it("should handle AST message format", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockComment = {
      id: "ast-comment-1",
      body: "AST text",
      createdAt: new Date("2025-06-01T12:00:00.000Z"),
      updatedAt: new Date("2025-06-01T12:00:00.000Z"),
      url: "https://linear.app/test/comment/ast-comment-1",
    };
    const mockCreateComment = vi.fn().mockResolvedValue({
      comment: Promise.resolve(mockComment),
    });
    (
      adapter as unknown as {
        linearClient: { createComment: typeof mockCreateComment };
      }
    ).linearClient = {
      createComment: mockCreateComment,
    } as never;

    await adapter.postMessage("linear:issue-123", {
      markdown: "**bold text**",
    });

    expect(mockCreateComment).toHaveBeenCalledWith(
      expect.objectContaining({
        issueId: "issue-123",
      })
    );
    // The body should contain the markdown content
    const calledBody = mockCreateComment.mock.calls[0][0].body;
    expect(calledBody).toContain("bold text");
  });

  it("should call ensureValidToken before posting", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockComment = {
      id: "token-check-1",
      body: "test",
      createdAt: new Date(),
      updatedAt: new Date(),
      url: "https://linear.app/test",
    };
    const mockCreateComment = vi.fn().mockResolvedValue({
      comment: Promise.resolve(mockComment),
    });
    (
      adapter as unknown as {
        linearClient: { createComment: typeof mockCreateComment };
      }
    ).linearClient = {
      createComment: mockCreateComment,
    } as never;

    // Spy on ensureValidToken
    const ensureSpy = vi
      .spyOn(adapter as never, "ensureValidToken" as never)
      .mockResolvedValue(undefined as never);

    await adapter.postMessage("linear:issue-123", "test");
    expect(ensureSpy).toHaveBeenCalled();

    ensureSpy.mockRestore();
  });
});

// =============================================================================
// editMessage
// =============================================================================

describe.each([
  "edit",
  "delete",
  "reaction",
] as const)("%s comment ownership", (operation) => {
  const mutate = (
    adapter: LinearAdapter,
    threadId: string,
    messageId: string
  ) => {
    if (operation === "edit") {
      return adapter.editMessage(threadId, messageId, "Updated");
    }
    if (operation === "delete") {
      return adapter.deleteMessage(threadId, messageId);
    }
    return adapter.addReaction(threadId, messageId, "thumbs_up");
  };

  const setup = (comment: {
    id: string;
    issueId?: string;
    parentId?: string;
  }) => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const client = {
      comment: vi.fn().mockResolvedValue(comment),
      updateComment: vi.fn().mockResolvedValue({
        comment: {
          ...comment,
          body: "Updated",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      }),
      deleteComment: vi.fn().mockResolvedValue({ success: true }),
      createReaction: vi.fn().mockResolvedValue({ success: true }),
    };
    setDefaultClient(adapter, client);
    return { adapter, client };
  };

  it.each([
    { id: "comment-1", issueId: "private-issue" },
    { id: "comment-1" },
    { id: "comment-1", issueId: "issue-123", parentId: "sibling-root" },
    { id: "comment-1", issueId: "issue-123" },
  ])("rejects a foreign or unverifiable comment: %j", async (comment) => {
    const { adapter, client } = setup(comment);
    await expect(
      mutate(adapter, "linear:issue-123:c:root", "comment-1")
    ).rejects.toThrow(ValidationError);
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.deleteComment).not.toHaveBeenCalled();
    expect(client.createReaction).not.toHaveBeenCalled();
  });

  it.each([
    ["linear:issue-123", { id: "comment-1", issueId: "issue-123" }],
    ["linear:issue-123:c:root", { id: "root", issueId: "issue-123" }],
    [
      "linear:issue-123:c:root",
      { id: "comment-1", issueId: "issue-123", parentId: "root" },
    ],
  ] as const)("allows a comment in %s", async (threadId, comment) => {
    const { adapter, client } = setup(comment);
    await mutate(adapter, threadId, comment.id);
    expect(client.comment).toHaveBeenCalledWith({ id: comment.id });
    const mutation =
      operation === "edit" ? client.updateComment : client.deleteComment;
    if (operation === "reaction") {
      expect(client.createReaction).toHaveBeenCalledWith(
        expect.objectContaining({ commentId: comment.id })
      );
    } else {
      expect(mutation).toHaveBeenCalled();
    }
  });

  it("does not mutate after a failed lookup", async () => {
    const { adapter, client } = setup({
      id: "comment-1",
      issueId: "issue-123",
    });
    client.comment.mockRejectedValue(new Error("Lookup failed"));
    await expect(
      mutate(adapter, "linear:issue-123", "comment-1")
    ).rejects.toThrow("Lookup failed");
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.deleteComment).not.toHaveBeenCalled();
    expect(client.createReaction).not.toHaveBeenCalled();
  });

  it("preserves agent-session mutation rules", async () => {
    const { adapter, client } = setup({
      id: "comment-1",
      issueId: "issue-123",
    });
    const result = mutate(adapter, "linear:issue-123:s:session", "comment-1");
    if (operation === "reaction") {
      await result;
      expect(client.createReaction).toHaveBeenCalled();
    } else {
      await expect(result).rejects.toThrow("append-only");
      expect(client.comment).not.toHaveBeenCalled();
    }
  });

  it("blocks a foreign comment through the scoped public tool", async () => {
    const { adapter, client } = setup({
      id: "comment-1",
      issueId: "private-issue",
    });
    const chat = new Chat({
      userName: "test-bot",
      adapters: { linear: adapter },
      state: createMockState(),
      logger: createMockLogger(),
    });
    await chat.initialize();
    try {
      const tools = createChatTools({
        chat,
        scope: "linear:issue-123",
        strictScope: true,
        requireApproval: false,
      });
      const input = {
        threadId: "linear:issue-123",
        messageId: "comment-1",
        message: "Updated",
        emoji: "thumbs_up",
      };
      const options = { toolCallId: "ownership", messages: [] };
      const tool =
        operation === "edit" ? tools.editMessage : tools.deleteMessage;
      const result =
        operation === "reaction"
          ? tools.addReaction?.execute?.(input, options)
          : tool?.execute?.(input, options);
      await expect(result).rejects.toThrow(
        "Comment does not belong to this thread"
      );
      expect(client.updateComment).not.toHaveBeenCalled();
      expect(client.deleteComment).not.toHaveBeenCalled();
      expect(client.createReaction).not.toHaveBeenCalled();
    } finally {
      await chat.shutdown();
    }
  });
});

describe("SDK comment ownership", () => {
  it.each([
    ["linear:issue-123", "issue-123", null, true],
    ["linear:issue-123", "private-issue", null, false],
    ["linear:issue-123", null, null, false],
    ["linear:issue-123:c:comment-1", "issue-123", null, true],
    ["linear:issue-123:c:root", "issue-123", "root", true],
    ["linear:issue-123:c:root", "issue-123", "sibling", false],
    ["linear:issue-123:c:root", "issue-123", null, false],
  ] as const)("checks SDK ownership in %s with issue %s and parent %s", async (threadId, issueId, parentId, allowed) => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const request = JSON.parse(String(init.body)) as { query: string };
        if (request.query.includes("mutation")) {
          calls.push("delete");
          return Response.json({
            data: { commentDelete: { success: true, lastSyncId: "0" } },
          });
        }
        calls.push("lookup");
        return Response.json({
          data: {
            comment: {
              id: "comment-1",
              issueId,
              parentId,
              body: "Private content",
              reactions: [],
              createdAt: "2026-10-13T00:00:00.000Z",
              updatedAt: "2026-10-13T00:00:00.000Z",
            },
          },
        });
      })
    );
    const adapter = createLinearAdapter({
      apiKey: "test",
      webhookSecret: WEBHOOK_SECRET,
      apiUrl: "https://api.linear.test/graphql",
      logger: createMockLogger(),
    });
    const result = adapter.deleteMessage(threadId, "comment-1");
    if (allowed) {
      await result;
      expect(calls).toEqual(["lookup", "delete"]);
    } else {
      await expect(result).rejects.toThrow(
        "Comment does not belong to this thread"
      );
      expect(calls).toEqual(["lookup"]);
    }
  });
});

describe.each([
  "edit",
  "delete",
  "reaction",
] as const)("%s comment ownership with issue identifiers", (operation) => {
  const mutate = (
    adapter: LinearAdapter,
    threadId: string,
    messageId: string
  ) => {
    if (operation === "edit") {
      return adapter.editMessage(threadId, messageId, "Updated");
    }
    if (operation === "delete") {
      return adapter.deleteMessage(threadId, messageId);
    }
    return adapter.addReaction(threadId, messageId, "thumbs_up");
  };

  const setup = (resolvedIssueId: string) => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const comment = { id: "comment-1", issueId: ISSUE_UUID };
    const client = {
      comment: vi.fn().mockResolvedValue(comment),
      issue: vi.fn().mockResolvedValue({ id: resolvedIssueId }),
      updateComment: vi.fn().mockResolvedValue({
        comment: {
          ...comment,
          body: "Updated",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      }),
      deleteComment: vi.fn().mockResolvedValue({ success: true }),
      createReaction: vi.fn().mockResolvedValue({ success: true }),
    };
    setDefaultClient(adapter, client);
    const mutation = {
      edit: client.updateComment,
      delete: client.deleteComment,
      reaction: client.createReaction,
    }[operation];
    return { adapter, client, mutation };
  };

  it("allows a comment whose issue resolves to the thread identifier", async () => {
    const { adapter, client, mutation } = setup(ISSUE_UUID);
    await mutate(adapter, "linear:ENG-123", "comment-1");
    expect(client.issue).toHaveBeenCalledWith("ENG-123");
    expect(mutation).toHaveBeenCalled();
  });

  it("rejects a comment whose issue resolves to a different identifier", async () => {
    const { adapter, client, mutation } = setup(
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
    );
    await expect(
      mutate(adapter, "linear:ENG-123", "comment-1")
    ).rejects.toThrowError(
      new ValidationError("linear", "Comment does not belong to this thread")
    );
    expect(client.issue).toHaveBeenCalledWith("ENG-123");
    expect(mutation).not.toHaveBeenCalled();
  });

  it("rejects a thread identifier that does not exist", async () => {
    const { adapter, client, mutation } = setup(ISSUE_UUID);
    client.issue.mockRejectedValue(
      new InvalidInputLinearError({ message: "Entity not found: Issue" }, [])
    );
    await expect(
      mutate(adapter, "linear:ENG-999", "comment-1")
    ).rejects.toThrowError(
      new ValidationError("linear", "Comment does not belong to this thread")
    );
    expect(mutation).not.toHaveBeenCalled();
  });

  it("allows a mixed-case UUID thread without resolving the issue", async () => {
    const { adapter, client, mutation } = setup(ISSUE_UUID);
    await mutate(adapter, `linear:${ISSUE_UUID.toUpperCase()}`, "comment-1");
    expect(client.issue).not.toHaveBeenCalled();
    expect(mutation).toHaveBeenCalled();
  });

  it("maps a missing comment to a ValidationError", async () => {
    const { adapter, mutation } = setup(ISSUE_UUID);
    (adapter as unknown as { defaultClient: unknown }).defaultClient = {
      ...(adapter as unknown as { defaultClient: object }).defaultClient,
      comment: vi
        .fn()
        .mockRejectedValue(
          new InvalidInputLinearError(
            { message: "Entity not found: Comment" },
            []
          )
        ),
    };
    await expect(
      mutate(adapter, "linear:issue-123", "comment-1")
    ).rejects.toThrowError(
      new ValidationError("linear", "Comment does not belong to this thread")
    );
    expect(mutation).not.toHaveBeenCalled();
  });

  it("propagates lookup errors other than not found", async () => {
    const { adapter, client, mutation } = setup(ISSUE_UUID);
    const rateLimit = new RatelimitedLinearError(
      { message: "Rate limit exceeded" },
      []
    );
    client.comment.mockRejectedValue(rateLimit);
    await expect(mutate(adapter, "linear:issue-123", "comment-1")).rejects.toBe(
      rateLimit
    );
    expect(mutation).not.toHaveBeenCalled();
  });
});

describe("SDK comment lookup errors", () => {
  const stubLinearError = (type: string, message: string, status = 200) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json(
        {
          data: null,
          errors: [
            {
              message,
              path: ["comment"],
              extensions: { type, userError: true },
            },
          ],
        },
        { status }
      )
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  const createSdkAdapter = () =>
    createLinearAdapter({
      apiKey: "test",
      webhookSecret: WEBHOOK_SECRET,
      apiUrl: "https://api.linear.test/graphql",
      logger: createMockLogger(),
    });

  it("maps a missing comment to a ValidationError before mutating", async () => {
    const fetch = stubLinearError("invalid input", "Entity not found: Comment");
    await expect(
      createSdkAdapter().deleteMessage("linear:issue-123", "comment-1")
    ).rejects.toThrowError(
      new ValidationError("linear", "Comment does not belong to this thread")
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("maps a missing root comment to a ValidationError when fetching", async () => {
    stubLinearError("invalid input", "Entity not found: Comment");
    await expect(
      createSdkAdapter().fetchMessages("linear:issue-123:c:comment-1")
    ).rejects.toThrowError(
      new ValidationError("linear", "Comment does not belong to this issue")
    );
  });

  it("propagates rate limit errors unchanged", async () => {
    const fetch = stubLinearError("ratelimited", "Rate limit exceeded", 400);
    await expect(
      createSdkAdapter().deleteMessage("linear:issue-123", "comment-1")
    ).rejects.toBeInstanceOf(RatelimitedLinearError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("streamAsComment", () => {
  it("edits its own comment without ownership lookups", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const comment = {
      id: "stream-comment",
      issueId: "issue-123",
      body: "...",
      createdAt: new Date(),
      updatedAt: new Date(),
      url: "https://linear.app/test/comment/stream-comment",
    };
    const client = {
      comment: vi.fn(),
      issue: vi.fn(),
      createComment: vi.fn().mockResolvedValue({
        comment: Promise.resolve(comment),
      }),
      updateComment: vi.fn().mockResolvedValue({
        comment: Promise.resolve(comment),
      }),
    };
    setDefaultClient(adapter, client);

    async function* chunks() {
      for (const chunk of ["Hello", " there", " world"]) {
        yield chunk;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    await adapter.stream("linear:issue-123", chunks(), {
      updateIntervalMs: 5,
    });

    expect(client.updateComment.mock.calls.length).toBeGreaterThan(1);
    expect(client.updateComment).toHaveBeenLastCalledWith("stream-comment", {
      body: "Hello there world",
    });
    expect(client.comment).not.toHaveBeenCalled();
    expect(client.issue).not.toHaveBeenCalled();
  });
});

describe("fetchMessages with issue identifiers", () => {
  const setup = (resolvedIssueId: string) => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const client = {
      comment: vi.fn().mockResolvedValue({
        id: "root-comment",
        issueId: ISSUE_UUID,
        body: "Root comment",
        botActor: { id: "bot-user-id", name: "Test Bot" },
        createdAt: new Date("2025-06-01T10:00:00.000Z"),
        updatedAt: new Date("2025-06-01T10:00:00.000Z"),
      }),
      issue: vi.fn().mockResolvedValue({ id: resolvedIssueId }),
      comments: vi.fn().mockResolvedValue({
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    };
    setDefaultClient(adapter, client);
    return { adapter, client };
  };

  it("fetches a comment thread addressed by issue identifier", async () => {
    const { adapter, client } = setup(ISSUE_UUID);
    const result = await adapter.fetchMessages("linear:ENG-123:c:root-comment");
    expect(client.issue).toHaveBeenCalledWith("ENG-123");
    expect(result.messages.map((message) => message.text)).toEqual([
      "Root comment",
    ]);
    expect(result.messages[0].threadId).toBe(
      `linear:${ISSUE_UUID}:c:root-comment`
    );
  });

  it("rejects a comment thread whose identifier resolves elsewhere", async () => {
    const { adapter, client } = setup("a1b2c3d4-e5f6-7890-abcd-ef1234567890");
    await expect(
      adapter.fetchMessages("linear:ENG-123:c:root-comment")
    ).rejects.toThrowError(
      new ValidationError("linear", "Comment does not belong to this issue")
    );
    expect(client.comments).not.toHaveBeenCalled();
  });
});

describe("editMessage", () => {
  it("should update comment via linearClient.updateComment", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockComment = {
      id: "edited-comment-1",
      issueId: "issue-123",
      parentId: "parent-comment",
      body: "Updated body",
      createdAt: new Date("2025-06-01T12:00:00.000Z"),
      updatedAt: new Date("2025-06-01T13:00:00.000Z"),
      url: "https://linear.app/test/comment/edited-comment-1",
    };
    const mockUpdateComment = vi.fn().mockResolvedValue({
      comment: Promise.resolve(mockComment),
    });
    (
      adapter as unknown as {
        linearClient: {
          updateComment: typeof mockUpdateComment;
          comment: ReturnType<typeof vi.fn>;
        };
      }
    ).linearClient = {
      comment: vi.fn().mockResolvedValue(mockComment),
      updateComment: mockUpdateComment,
    } as never;

    const result = await adapter.editMessage(
      "linear:issue-123:c:parent-comment",
      "edited-comment-1",
      "Updated body"
    );

    expect(mockUpdateComment).toHaveBeenCalledWith("edited-comment-1", {
      body: "Updated body",
    });
    expect(result.id).toBe("edited-comment-1");
    const raw = expectCommentRawMessage(result.raw);
    expect(raw.comment.body).toBe("Updated body");
    expect(raw.comment.issueId).toBe("issue-123");
  });

  it("should throw when comment update returns null", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockUpdateComment = vi.fn().mockResolvedValue({
      comment: Promise.resolve(null),
    });
    (
      adapter as unknown as {
        linearClient: {
          updateComment: typeof mockUpdateComment;
          comment: ReturnType<typeof vi.fn>;
        };
      }
    ).linearClient = {
      comment: vi
        .fn()
        .mockResolvedValue({ id: "comment-1", issueId: "issue-123" }),
      updateComment: mockUpdateComment,
    } as never;

    await expect(
      adapter.editMessage("linear:issue-123", "comment-1", "Updated")
    ).rejects.toThrow("Failed to update comment on Linear");
  });
});

// =============================================================================
// deleteMessage
// =============================================================================

describe("deleteMessage", () => {
  it("should call linearClient.deleteComment with the message ID", async () => {
    const adapter = createWebhookAdapter();
    const mockDeleteComment = vi.fn().mockResolvedValue({});
    (
      adapter as unknown as {
        linearClient: {
          deleteComment: typeof mockDeleteComment;
          comment: ReturnType<typeof vi.fn>;
        };
      }
    ).linearClient = {
      comment: vi
        .fn()
        .mockResolvedValue({ id: "comment-to-delete", issueId: "issue-123" }),
      deleteComment: mockDeleteComment,
    } as never;

    await adapter.deleteMessage("linear:issue-123", "comment-to-delete");

    expect(mockDeleteComment).toHaveBeenCalledWith("comment-to-delete");
  });
});

// =============================================================================
// addReaction
// =============================================================================

describe("addReaction", () => {
  it("should create reaction with emoji string", async () => {
    const adapter = createWebhookAdapter();
    const mockCreateReaction = vi.fn().mockResolvedValue({});
    (
      adapter as unknown as {
        linearClient: {
          createReaction: typeof mockCreateReaction;
          comment: ReturnType<typeof vi.fn>;
        };
      }
    ).linearClient = {
      comment: vi
        .fn()
        .mockResolvedValue({ id: "comment-1", issueId: "issue-123" }),
      createReaction: mockCreateReaction,
    } as never;

    await adapter.addReaction("linear:issue-123", "comment-1", "rocket");

    expect(mockCreateReaction).toHaveBeenCalledWith({
      commentId: "comment-1",
      emoji: "\u{1F680}",
    });
  });

  it("should create reaction with EmojiValue object", async () => {
    const adapter = createWebhookAdapter();
    const mockCreateReaction = vi.fn().mockResolvedValue({});
    (
      adapter as unknown as {
        linearClient: {
          createReaction: typeof mockCreateReaction;
          comment: ReturnType<typeof vi.fn>;
        };
      }
    ).linearClient = {
      comment: vi
        .fn()
        .mockResolvedValue({ id: "comment-1", issueId: "issue-123" }),
      createReaction: mockCreateReaction,
    } as never;

    await adapter.addReaction("linear:issue-123", "comment-1", {
      name: "heart",
    });

    expect(mockCreateReaction).toHaveBeenCalledWith({
      commentId: "comment-1",
      emoji: "\u{2764}\u{FE0F}",
    });
  });

  it("should pass through unknown emoji names", async () => {
    const adapter = createWebhookAdapter();
    const mockCreateReaction = vi.fn().mockResolvedValue({});
    (
      adapter as unknown as {
        linearClient: {
          createReaction: typeof mockCreateReaction;
          comment: ReturnType<typeof vi.fn>;
        };
      }
    ).linearClient = {
      comment: vi
        .fn()
        .mockResolvedValue({ id: "comment-1", issueId: "issue-123" }),
      createReaction: mockCreateReaction,
    } as never;

    await adapter.addReaction("linear:issue-123", "comment-1", "custom_emoji");

    expect(mockCreateReaction).toHaveBeenCalledWith({
      commentId: "comment-1",
      emoji: "custom_emoji",
    });
  });

  it("should resolve all known emoji mappings", async () => {
    const adapter = createWebhookAdapter();
    const mockCreateReaction = vi.fn().mockResolvedValue({});
    (
      adapter as unknown as {
        linearClient: {
          createReaction: typeof mockCreateReaction;
          comment: ReturnType<typeof vi.fn>;
        };
      }
    ).linearClient = {
      comment: vi
        .fn()
        .mockResolvedValue({ id: "comment-1", issueId: "issue-123" }),
      createReaction: mockCreateReaction,
    } as never;

    const knownEmoji: Record<string, string> = {
      thumbs_up: "\u{1F44D}",
      thumbs_down: "\u{1F44E}",
      heart: "\u{2764}\u{FE0F}",
      fire: "\u{1F525}",
      rocket: "\u{1F680}",
      eyes: "\u{1F440}",
      check: "\u{2705}",
      warning: "\u{26A0}\u{FE0F}",
      sparkles: "\u{2728}",
      wave: "\u{1F44B}",
      raised_hands: "\u{1F64C}",
      laugh: "\u{1F604}",
      hooray: "\u{1F389}",
      confused: "\u{1F615}",
    };

    for (const [name, unicode] of Object.entries(knownEmoji)) {
      mockCreateReaction.mockClear();
      await adapter.addReaction("linear:issue-123", "comment-1", name);
      expect(mockCreateReaction).toHaveBeenCalledWith({
        commentId: "comment-1",
        emoji: unicode,
      });
    }
  });
});

// =============================================================================
// removeReaction
// =============================================================================

describe("removeReaction", () => {
  it("should log a warning since it is not fully supported", async () => {
    const logger = createMockLogger();
    const adapter = new LinearAdapter({
      apiKey: "test-api-key",
      webhookSecret: WEBHOOK_SECRET,
      userName: "test-bot",
      logger,
    });

    await adapter.removeReaction("linear:issue-123", "comment-1", "heart");

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("removeReaction is not fully supported")
    );
  });
});

// =============================================================================
// startTyping
// =============================================================================

describe("startTyping", () => {
  it("should be a no-op (Linear does not support typing indicators)", async () => {
    const adapter = createTestAdapter();
    // Should not throw
    await adapter.startTyping("linear:issue-123");
  });
});

// =============================================================================
// fetchMessages
// =============================================================================

describe("fetchMessages", () => {
  it("should fetch issue-level comments when no commentId in thread", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const mockUser = {
      id: "user-1",
      displayName: "Alice",
      name: "Alice Smith",
    };
    const mockComments = [
      {
        id: "comment-1",
        body: "First comment",
        userId: "user-1",
        createdAt: new Date("2025-06-01T10:00:00.000Z"),
        updatedAt: new Date("2025-06-01T10:00:00.000Z"),
        url: "https://linear.app/comment/1",
        user: Promise.resolve(mockUser),
      },
      {
        id: "comment-2",
        body: "Second comment",
        userId: "user-1",
        createdAt: new Date("2025-06-01T11:00:00.000Z"),
        updatedAt: new Date("2025-06-01T11:00:00.000Z"),
        url: "https://linear.app/comment/2",
        user: Promise.resolve(mockUser),
      },
    ];
    const mockIssue = {
      organizationId: "org-xyz",
      comments: vi.fn().mockResolvedValue({
        nodes: mockComments,
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchMessages("linear:issue-abc");

    expect(mockLinearClient.issue).toHaveBeenCalledWith("issue-abc");
    expect(mockIssue.comments).toHaveBeenCalledWith({ first: 50 });
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].text).toBe("First comment");
    expect(result.messages[1].text).toBe("Second comment");
    expect(result.messages[0].raw.organizationId).toBe("org-xyz");
    expect(result.nextCursor).toBeUndefined();
  });

  it.each([
    "forward",
    "backward",
  ] as const)("should fetch a same-issue comment thread in %s order", async (direction) => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const mockUser = {
      id: "user-1",
      displayName: "Bob",
      name: "Bob Jones",
    };
    const mockRootComment = {
      id: "root-comment",
      issueId: "issue-abc",
      body: "Root comment",
      userId: "user-1",
      createdAt: new Date("2025-06-01T10:00:00.000Z"),
      updatedAt: new Date("2025-06-01T10:00:00.000Z"),
      url: "https://linear.app/comment/root",
      user: Promise.resolve(mockUser),
    };
    const mockChildrenConnection = {
      nodes: [
        {
          id: "child-1",
          issueId: "issue-abc",
          parentId: "root-comment",
          body: "Reply",
          userId: "user-1",
          createdAt: new Date("2025-06-01T11:00:00.000Z"),
          updatedAt: new Date("2025-06-01T11:00:00.000Z"),
          url: "https://linear.app/comment/child-1",
          user: Promise.resolve(mockUser),
        },
      ],
      pageInfo: { hasNextPage: true, endCursor: "next-page" },
    };
    const mockLinearClient = {
      comment: vi.fn().mockResolvedValue(mockRootComment),
      comments: vi.fn().mockResolvedValue(mockChildrenConnection),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchMessages(
      "linear:issue-abc:c:root-comment",
      { direction, limit: 10 }
    );

    expect(mockLinearClient.comment).toHaveBeenCalledWith({
      id: "root-comment",
    });
    expect(mockLinearClient.comments).toHaveBeenCalledWith({
      filter: {
        parent: { id: { eq: "root-comment" } },
      },
      ...(direction === "forward" ? { first: 10 } : { last: 10 }),
    });
    // Root comment + 1 child
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].text).toBe("Root comment");
    expect(result.messages[1].text).toBe("Reply");
    expect(result.messages.map((message) => message.threadId)).toEqual([
      "linear:issue-abc:c:root-comment",
      "linear:issue-abc:c:child-1",
    ]);
    expect(
      result.messages.map((message) => message.raw.comment.issueId)
    ).toEqual(["issue-abc", "issue-abc"]);
    expect(result.nextCursor).toBe("next-page");
  });

  it.each([
    "issue-private",
    undefined,
    null,
    "",
  ])("rejects a comment thread with an unverified issueId: %s", async (issueId) => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const user = vi.fn().mockResolvedValue({
      id: "user-1",
      name: "Test User",
      displayName: "Test User",
    });
    const comment = {
      id: "private-comment",
      issueId,
      body: "Private issue content",
      userId: "user-1",
      createdAt: new Date("2025-06-01T10:00:00.000Z"),
      updatedAt: new Date("2025-06-01T10:00:00.000Z"),
      get user() {
        return user();
      },
    };
    const client = {
      comment: vi.fn().mockResolvedValue(comment),
      comments: vi.fn().mockResolvedValue({
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    };
    setDefaultClient(adapter, client);
    const parse = vi.spyOn(adapter, "parseMessage");

    await expect(
      adapter.fetchMessages("linear:issue-public:c:private-comment")
    ).rejects.toThrowError(
      new ValidationError("linear", "Comment does not belong to this issue")
    );
    expect(client.comment).toHaveBeenCalledWith({ id: "private-comment" });
    expect(client.comments).not.toHaveBeenCalled();
    expect(user).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
  });

  it.each([
    "issue-private",
    null,
    "issue-public",
  ])("validates comment ownership through the Linear SDK: %s", async (issueId) => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: {
            comment: {
              id: "comment-1",
              issueId,
              body: "Comment content",
              createdAt: "2025-06-01T10:00:00.000Z",
              updatedAt: "2025-06-01T10:00:00.000Z",
              reactions: [],
              reactionData: [],
              botActor: { id: "bot-user-id", name: "Test Bot" },
            },
          },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            comments: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        })
      );
    vi.stubGlobal("fetch", fetch);

    const result = adapter.fetchMessages("linear:issue-public:c:comment-1");

    if (issueId === "issue-public") {
      await expect(result).resolves.toMatchObject({
        messages: [
          {
            text: "Comment content",
            threadId: "linear:issue-public:c:comment-1",
          },
        ],
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    } else {
      await expect(result).rejects.toThrowError(
        new ValidationError("linear", "Comment does not belong to this issue")
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(fetch.mock.calls[0][1]?.body).toContain("issueId");
  });

  describe.each([
    "linear:issue-public:s:private-session",
    "linear:issue-public:c:source-comment:s:private-session",
  ])("agent session ownership for %s", (thread) => {
    it.each([
      "issue-private",
      undefined,
      null,
      "",
    ])("rejects an unverified issueId before loading content: %s", async (issueId) => {
      const adapter = createWebhookAdapter();
      const comment = vi.fn().mockResolvedValue(undefined);
      const activities = vi.fn().mockResolvedValue({
        nodes: [],
        pageInfo: {},
      });
      const client = {
        agentSession: vi.fn().mockResolvedValue({
          id: "private-session",
          issueId,
          get comment() {
            return comment();
          },
          activities,
        }),
        comments: vi.fn(),
      };
      setDefaultClient(adapter, client);

      await expect(adapter.fetchMessages(thread)).rejects.toThrowError(
        new ValidationError(
          "linear",
          "Agent session does not belong to this issue"
        )
      );
      expect(client.agentSession).toHaveBeenCalledWith("private-session");
      expect(comment).not.toHaveBeenCalled();
      expect(client.comments).not.toHaveBeenCalled();
      expect(activities).not.toHaveBeenCalled();
    });
  });

  it.each([
    "issue-private",
    null,
    "issue-public",
  ])("validates agent session ownership through the Linear SDK: %s", async (issueId) => {
    const adapter = createWebhookAdapter();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: {
            agentSession: {
              id: "session-1",
              issue: issueId ? { id: issueId } : null,
              comment: null,
              externalLinks: [],
              externalUrls: [],
              createdAt: "2025-06-01T10:00:00.000Z",
              updatedAt: "2025-06-01T10:00:00.000Z",
            },
          },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            agentSession: {
              activities: {
                nodes: [],
                pageInfo: { hasPreviousPage: false, startCursor: null },
              },
            },
          },
        })
      );
    vi.stubGlobal("fetch", fetch);

    const result = adapter.fetchMessages("linear:issue-public:s:session-1");
    if (issueId === "issue-public") {
      await expect(result).resolves.toEqual({
        messages: [],
        nextCursor: undefined,
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    } else {
      await expect(result).rejects.toThrowError(
        new ValidationError(
          "linear",
          "Agent session does not belong to this issue"
        )
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("should fetch agent session threads as visible comments only", async () => {
    const adapter = createWebhookAdapter(undefined, "agent-sessions");
    setDefaultOrganizationId(adapter, "org-xyz");
    setBotUserId(adapter, "bot-id");

    const mockRootComment = {
      id: "root-comment",
      body: "@test-bot Hello",
      parentId: undefined,
      userId: "user-1",
      createdAt: new Date("2025-06-01T10:00:00.000Z"),
      updatedAt: new Date("2025-06-01T10:00:00.000Z"),
      url: "https://linear.app/comment/root",
      user: Promise.resolve({
        id: "user-1",
        displayName: "Alice",
        name: "Alice Smith",
      }),
    };
    const mockChildrenConnection = {
      nodes: [
        {
          id: "bot-comment",
          body: "Hi there",
          parentId: "root-comment",
          createdAt: new Date("2025-06-01T10:01:00.000Z"),
          updatedAt: new Date("2025-06-01T10:01:00.000Z"),
          url: "https://linear.app/comment/bot",
          user: Promise.resolve(undefined),
          botActor: Promise.resolve({
            id: "bot-id",
            name: "Test Bot",
            userDisplayName: "Test Bot",
          }),
        },
        {
          id: "user-follow-up",
          body: "What is Argos?",
          parentId: "root-comment",
          userId: "user-1",
          createdAt: new Date("2025-06-01T10:02:00.000Z"),
          updatedAt: new Date("2025-06-01T10:02:00.000Z"),
          url: "https://linear.app/comment/user-follow-up",
          user: Promise.resolve({
            id: "user-1",
            displayName: "Alice",
            name: "Alice Smith",
          }),
        },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    };
    const mockLinearClient = {
      agentSession: vi.fn().mockResolvedValue({
        id: "session-789",
        issueId: "issue-abc",
        commentId: "root-comment",
        comment: Promise.resolve(mockRootComment),
      }),
      comments: vi.fn().mockResolvedValue(mockChildrenConnection),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchMessages(
      "linear:issue-abc:c:root-comment:s:session-789"
    );

    expect(mockLinearClient.agentSession).toHaveBeenCalledWith("session-789");
    expect(result.messages).toHaveLength(3);
    expect(result.messages.map((message) => message.raw.kind)).toEqual([
      "agent_session_comment",
      "agent_session_comment",
      "agent_session_comment",
    ]);
    expect(result.messages[1].author.isBot).toBe(true);
    expect(result.messages[1].author.isMe).toBe(true);
    expect(result.messages[2].text).toBe("What is Argos?");
    expect(
      expectAgentSessionCommentRawMessage(result.messages[1].raw).agentSessionId
    ).toBe("session-789");
  });

  it("should fetch activities for agent sessions without a root comment", async () => {
    const adapter = createWebhookAdapter(undefined, "agent-sessions");
    setDefaultOrganizationId(adapter, "org-xyz");
    setBotUserId(adapter, "bot-id");

    const activities = vi.fn().mockResolvedValue({
      nodes: [
        {
          id: "response-activity",
          sourceCommentId: undefined,
          userId: "bot-id",
          createdAt: new Date("2025-06-01T10:02:00.000Z"),
          updatedAt: new Date("2025-06-01T10:02:00.000Z"),
          content: { type: "response", body: "Agent response" },
          user: Promise.resolve({
            id: "bot-id",
            displayName: "Test Bot",
            name: "Test Bot",
          }),
        },
        {
          id: "prompt-activity",
          sourceCommentId: undefined,
          userId: "user-1",
          createdAt: new Date("2025-06-01T10:00:00.000Z"),
          updatedAt: new Date("2025-06-01T10:00:00.000Z"),
          content: { type: "prompt", body: "User prompt" },
          user: Promise.resolve({
            id: "user-1",
            displayName: "Alice",
            name: "Alice Smith",
          }),
        },
        {
          id: "action-activity",
          sourceCommentId: undefined,
          userId: "bot-id",
          createdAt: new Date("2025-06-01T10:01:00.000Z"),
          updatedAt: new Date("2025-06-01T10:01:00.000Z"),
          content: {
            type: "action",
            action: "Searching",
            parameter: "Chat SDK",
            result: "Found documentation",
          },
          user: Promise.resolve({
            id: "bot-id",
            displayName: "Test Bot",
            name: "Test Bot",
          }),
        },
      ],
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: false,
        endCursor: null,
        startCursor: null,
      },
    });
    const mockLinearClient = {
      agentSession: vi.fn().mockResolvedValue({
        id: "session-789",
        issueId: "issue-abc",
        url: "https://linear.app/session/session-789",
        comment: Promise.resolve(undefined),
        activities,
      }),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchMessages(
      "linear:issue-abc:s:session-789"
    );

    expect(activities).toHaveBeenCalledWith({ last: 50 });
    expect(result.messages.map((message) => message.text)).toEqual([
      "User prompt",
      "Searching: Chat SDK\nFound documentation",
      "Agent response",
    ]);
    expect(result.messages.map((message) => message.id)).toEqual([
      "prompt-activity",
      "action-activity",
      "response-activity",
    ]);
    expect(result.messages[0].author.isBot).toBe(false);
    expect(result.messages[0].author.isMe).toBe(false);
    expect(result.messages[1].author.isBot).toBe(true);
    expect(result.messages[1].author.isMe).toBe(true);
    expect(
      result.messages.every(
        (message) => message.threadId === "linear:issue-abc:s:session-789"
      )
    ).toBe(true);
  });

  it("should surface root comment lookup failures", async () => {
    const adapter = createWebhookAdapter();
    const mockLinearClient = {
      comment: vi
        .fn()
        .mockRejectedValue(new Error("Could not find referenced comment")),
      comments: vi.fn().mockResolvedValue({
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    await expect(
      adapter.fetchMessages("linear:issue-abc:c:nonexistent")
    ).rejects.toThrow("Could not find referenced comment");
    expect(mockLinearClient.comment).toHaveBeenCalledWith({
      id: "nonexistent",
    });
    expect(mockLinearClient.comments).not.toHaveBeenCalled();
  });

  it("should pass limit option to API", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const mockIssue = {
      comments: vi.fn().mockResolvedValue({
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    await adapter.fetchMessages("linear:issue-abc", { limit: 10 });

    expect(mockIssue.comments).toHaveBeenCalledWith({ first: 10 });
  });

  it("should return nextCursor when hasNextPage is true", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const mockIssue = {
      comments: vi.fn().mockResolvedValue({
        nodes: [],
        pageInfo: { hasNextPage: true, endCursor: "cursor-abc" },
      }),
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchMessages("linear:issue-abc");

    expect(result.nextCursor).toBe("cursor-abc");
  });

  it("should detect edited messages in fetched comments", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const mockUser = {
      id: "user-1",
      displayName: "Alice",
      name: "Alice Smith",
    };
    const mockComments = [
      {
        id: "comment-edited",
        body: "Edited text",
        userId: "user-1",
        createdAt: new Date("2025-06-01T10:00:00.000Z"),
        updatedAt: new Date("2025-06-01T12:00:00.000Z"),
        url: "https://linear.app/comment/1",
        user: Promise.resolve(mockUser),
      },
    ];
    const mockIssue = {
      comments: vi.fn().mockResolvedValue({
        nodes: mockComments,
        pageInfo: { hasNextPage: false },
      }),
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchMessages("linear:issue-abc");

    expect(result.messages[0].metadata.edited).toBe(true);
    expect(result.messages[0].metadata.editedAt).toEqual(
      new Date("2025-06-01T12:00:00.000Z")
    );
  });

  it("should set isMe true when user matches botUserId", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    setBotUserId(adapter, "bot-id");

    const mockUser = {
      id: "bot-id",
      displayName: "BotUser",
      name: "Bot",
    };
    const mockComments = [
      {
        id: "comment-bot",
        body: "Bot message",
        userId: "bot-id",
        createdAt: new Date("2025-06-01T10:00:00.000Z"),
        updatedAt: new Date("2025-06-01T10:00:00.000Z"),
        url: "https://linear.app/comment/bot",
        user: Promise.resolve(mockUser),
      },
    ];
    const mockIssue = {
      comments: vi.fn().mockResolvedValue({
        nodes: mockComments,
        pageInfo: { hasNextPage: false },
      }),
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchMessages("linear:issue-abc");

    expect(result.messages[0].author.isMe).toBe(true);
    expect(result.messages[0].author.userId).toBe("bot-id");
  });

  it("should resolve bot-authored comments from botActor when userId is missing", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    setBotUserId(adapter, "bot-id");
    const mockComments = [
      {
        id: "comment-bot-actor",
        body: "Delegated reply",
        createdAt: new Date("2025-06-01T10:00:00.000Z"),
        updatedAt: new Date("2025-06-01T10:00:00.000Z"),
        url: "https://linear.app/comment/delegated",
        user: Promise.resolve(undefined),
        botActor: Promise.resolve({
          id: "bot-id",
          name: "Delegation Bot",
          userDisplayName: "Delegation Bot",
        }),
      },
    ];
    const mockIssue = {
      comments: vi.fn().mockResolvedValue({
        nodes: mockComments,
        pageInfo: { hasNextPage: false },
      }),
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchMessages("linear:issue-abc");

    expect(result.messages[0].author.userId).toBe("bot-id");
    expect(result.messages[0].author.userName).toBe("Delegation Bot");
    expect(result.messages[0].author.isBot).toBe(true);
    expect(result.messages[0].author.isMe).toBe(true);
  });

  it("should throw when a comment has neither userId nor botActor", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const mockComments = [
      {
        id: "comment-no-user",
        body: "Orphan comment",
        createdAt: new Date("2025-06-01T10:00:00.000Z"),
        updatedAt: new Date("2025-06-01T10:00:00.000Z"),
        url: "https://linear.app/comment/orphan",
        user: Promise.resolve(undefined),
      },
    ];
    const mockIssue = {
      comments: vi.fn().mockResolvedValue({
        nodes: mockComments,
        pageInfo: { hasNextPage: false },
      }),
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    await expect(adapter.fetchMessages("linear:issue-abc")).rejects.toThrow(
      "Comment comment-no-user has no userId and no botActor, cannot determine author."
    );
  });
});

// =============================================================================
// fetchThread
// =============================================================================

describe("fetchThread", () => {
  it("should return thread info for an issue", async () => {
    const adapter = createWebhookAdapter();
    const mockIssue = {
      identifier: "TEST-42",
      title: "Fix the thing",
      url: "https://linear.app/test/issue/TEST-42",
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    const result = await adapter.fetchThread("linear:issue-uuid-123");

    expect(result.id).toBe("linear:issue-uuid-123");
    expect(result.channelId).toBe("issue-uuid-123");
    expect(result.channelName).toBe("TEST-42: Fix the thing");
    expect(result.isDM).toBe(false);
    expect(result.metadata).toEqual({
      issueId: "issue-uuid-123",
      identifier: "TEST-42",
      title: "Fix the thing",
      url: "https://linear.app/test/issue/TEST-42",
    });
  });

  it("should extract issueId from comment-level thread", async () => {
    const adapter = createWebhookAdapter();
    const mockIssue = {
      identifier: "BUG-99",
      title: "Regression",
      url: "https://linear.app/test/issue/BUG-99",
    };
    const mockLinearClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    (
      adapter as unknown as { linearClient: typeof mockLinearClient }
    ).linearClient = mockLinearClient as never;

    await adapter.fetchThread("linear:issue-xyz:c:comment-abc");

    // Should call with the issueId only
    expect(mockLinearClient.issue).toHaveBeenCalledWith("issue-xyz");
  });
});

// =============================================================================
// initialize
// =============================================================================

describe("initialize", () => {
  it("should fetch bot user ID on initialize", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);

    const mockRawRequest = vi.fn().mockResolvedValue({
      data: {
        viewer: {
          id: "viewer-id-123",
          displayName: "My Bot",
          organization: {
            id: "org-123",
          },
        },
      },
    });
    setDefaultClient(adapter, {
      client: { rawRequest: mockRawRequest },
    });

    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });

    await adapter.initialize(mockChat);

    expect(adapter.botUserId).toBe("viewer-id-123");
    expect(logger.info).toHaveBeenCalledWith(
      "Linear auth completed",
      expect.objectContaining({
        botUserId: "viewer-id-123",
        displayName: "My Bot",
        organizationId: "org-123",
      })
    );
  });

  it("should warn when viewer fetch fails", async () => {
    const logger = createMockLogger();
    const adapter = attachLegacyClientAlias(
      new LinearAdapter({
        apiKey: "test-api-key",
        webhookSecret: WEBHOOK_SECRET,
        userName: "test-bot",
        logger,
      })
    );

    const failingClient: Record<string, unknown> = {
      client: { rawRequest: vi.fn() },
    };
    Object.defineProperty(failingClient, "viewer", {
      get: () => Promise.reject(new Error("Auth failed")),
    });
    setDefaultClient(adapter, failingClient);

    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });

    await adapter.initialize(mockChat);

    expect(() => adapter.botUserId).toThrow(
      "No bot user ID available in context"
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not fetch Linear bot user ID",
      expect.any(Object)
    );
  });

  it("should refresh token for client credentials mode", async () => {
    const logger = createMockLogger();
    const adapter = createClientCredentialsAdapter(logger);

    // Mock the fetch call for token refresh
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          access_token: "new-token-123",
          expires_in: 2592000, // 30 days
        }),
    });
    vi.stubGlobal("fetch", mockFetch);

    vi.spyOn(
      adapter as never,
      "fetchClientIdentity" as never
    ).mockResolvedValue({
      botUserId: "viewer-id-123",
      displayName: "My Bot",
      organizationId: "org-123",
    } as never);

    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });

    await adapter.initialize(mockChat);

    const [, requestInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = requestInit.body as URLSearchParams;
    expect(body.get("scope")).toBe("read,write,comments:create,issues:create");
  });
});

// =============================================================================
// ensureValidToken
// =============================================================================

describe("ensureValidToken", () => {
  it("should not refresh when no client credentials", async () => {
    const adapter = createWebhookAdapter();
    const refreshSpy = vi.spyOn(
      adapter as never,
      "refreshClientCredentialsToken" as never
    );

    await (
      adapter as unknown as {
        ensureValidToken: () => Promise<void>;
      }
    ).ensureValidToken();

    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("should refresh when token is expired", async () => {
    const adapter = createWebhookAdapter();
    setClientCredentialsState(
      adapter,
      {
        clientId: "test-client",
        clientSecret: "test-secret",
      },
      Date.now() - 1000
    );

    const refreshSpy = vi
      .spyOn(adapter as never, "refreshClientCredentialsToken" as never)
      .mockResolvedValue(undefined as never);

    await (
      adapter as unknown as {
        ensureValidToken: () => Promise<void>;
      }
    ).ensureValidToken();

    expect(refreshSpy).toHaveBeenCalled();
  });

  it("should not refresh when token is still valid", async () => {
    const adapter = createWebhookAdapter();
    setClientCredentialsState(
      adapter,
      {
        clientId: "test-client",
        clientSecret: "test-secret",
      },
      Date.now() + 86400000
    );

    const refreshSpy = vi
      .spyOn(adapter as never, "refreshClientCredentialsToken" as never)
      .mockResolvedValue(undefined as never);

    await (
      adapter as unknown as {
        ensureValidToken: () => Promise<void>;
      }
    ).ensureValidToken();

    expect(refreshSpy).not.toHaveBeenCalled();
  });
});

// =============================================================================
// refreshClientCredentialsToken
// =============================================================================

describe("refreshClientCredentialsToken", () => {
  it("should throw on failed token fetch", async () => {
    const adapter = createClientCredentialsAdapter();

    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: () => Promise.resolve("Unauthorized"),
    });
    vi.stubGlobal("fetch", mockFetch);

    await expect(
      (
        adapter as unknown as {
          refreshClientCredentialsToken: () => Promise<void>;
        }
      ).refreshClientCredentialsToken()
    ).rejects.toThrow(
      "Failed to fetch Linear client credentials token: 401 Unauthorized"
    );
  });

  it("should be a no-op when clientCredentials is null", async () => {
    const adapter = createWebhookAdapter(); // API key mode, no client credentials

    // Should not throw
    await (
      adapter as unknown as {
        refreshClientCredentialsToken: () => Promise<void>;
      }
    ).refreshClientCredentialsToken();
  });

  it("should set accessTokenExpiry with 1 hour buffer", async () => {
    const logger = createMockLogger();
    const adapter = createClientCredentialsAdapter(logger);

    const expiresIn = 2592000; // 30 days in seconds
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          access_token: "token-123",
          expires_in: expiresIn,
        }),
    });
    vi.stubGlobal("fetch", mockFetch);

    const before = Date.now();
    await (
      adapter as unknown as {
        refreshClientCredentialsToken: () => Promise<void>;
      }
    ).refreshClientCredentialsToken();
    const after = Date.now();

    const expiry = (adapter as unknown as { accessTokenExpiry: number })
      .accessTokenExpiry;
    // expiry should be approximately now + expiresIn*1000 - 3600000 (1 hour buffer)
    const expectedMin = before + expiresIn * 1000 - 3600000;
    const expectedMax = after + expiresIn * 1000 - 3600000;
    expect(expiry).toBeGreaterThanOrEqual(expectedMin);
    expect(expiry).toBeLessThanOrEqual(expectedMax);

    expect(logger.info).toHaveBeenCalledWith(
      "Linear client credentials token obtained",
      expect.objectContaining({ expiresIn: "30 days" })
    );
  });

  it("should use custom scopes for client credentials token fetch", async () => {
    const logger = createMockLogger();
    const adapter = createClientCredentialsAdapter(logger, [
      "read",
      "write",
      "comments:create",
      "app:mentionable",
    ]);

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          access_token: "token-123",
          expires_in: 2592000,
        }),
    });
    vi.stubGlobal("fetch", mockFetch);

    await (
      adapter as unknown as {
        refreshClientCredentialsToken: () => Promise<void>;
      }
    ).refreshClientCredentialsToken();

    const [, requestInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = requestInit.body as URLSearchParams;
    expect(body.get("scope")).toBe(
      "read,write,comments:create,app:mentionable"
    );
  });
});

// =============================================================================
// Updated runtime/auth coverage
// =============================================================================

describe("runtime operations", () => {
  it("postMessage uses the default client and preserves organizationId", async () => {
    const adapter = createWebhookAdapter();
    setBotUserId(adapter, "bot-user-id");
    setDefaultOrganizationId(adapter, "org-123");

    const mockComment = {
      id: "new-comment-1",
      body: "Bot reply",
      createdAt: new Date("2025-06-01T12:00:00.000Z"),
      updatedAt: new Date("2025-06-01T12:00:00.000Z"),
      url: "https://linear.app/test/comment/new-comment-1",
    };
    const mockClient = {
      createComment: vi.fn().mockResolvedValue({
        comment: Promise.resolve(mockComment),
      }),
    };
    setDefaultClient(adapter, mockClient);

    const result = await adapter.postMessage(
      "linear:issue-123:c:parent-comment",
      "Hello from bot"
    );

    expect(mockClient.createComment).toHaveBeenCalledWith({
      issueId: "issue-123",
      body: "Hello from bot",
      parentId: "parent-comment",
    });
    expect(result.raw.organizationId).toBe("org-123");
    expect(expectCommentRawMessage(result.raw).comment.user.id).toBe(
      "bot-user-id"
    );
  });

  it("editMessage uses the default client and preserves organizationId", async () => {
    const adapter = createWebhookAdapter();
    setBotUserId(adapter, "bot-user-id");
    setDefaultOrganizationId(adapter, "org-123");

    const mockComment = {
      id: "edited-comment-1",
      issueId: "issue-123",
      parentId: "parent-comment",
      body: "Updated body",
      createdAt: new Date("2025-06-01T12:00:00.000Z"),
      updatedAt: new Date("2025-06-01T13:00:00.000Z"),
      url: "https://linear.app/test/comment/edited-comment-1",
    };
    const mockClient = {
      comment: vi.fn().mockResolvedValue(mockComment),
      updateComment: vi.fn().mockResolvedValue({
        comment: Promise.resolve(mockComment),
      }),
    };
    setDefaultClient(adapter, mockClient);

    const result = await adapter.editMessage(
      "linear:issue-123:c:parent-comment",
      "edited-comment-1",
      "Updated body"
    );

    expect(mockClient.updateComment).toHaveBeenCalledWith("edited-comment-1", {
      body: "Updated body",
    });
    expect(result.raw.organizationId).toBe("org-123");
  });

  it("deleteMessage and addReaction use the current client", async () => {
    const adapter = createWebhookAdapter();
    const mockClient = {
      comment: vi
        .fn()
        .mockResolvedValue({ id: "comment-1", issueId: "issue-123" }),
      deleteComment: vi.fn().mockResolvedValue(undefined),
      createReaction: vi.fn().mockResolvedValue(undefined),
    };
    setDefaultClient(adapter, mockClient);

    await adapter.deleteMessage("linear:issue-123", "comment-1");
    await adapter.addReaction("linear:issue-123", "comment-1", "rocket");

    expect(mockClient.deleteComment).toHaveBeenCalledWith("comment-1");
    expect(mockClient.createReaction).toHaveBeenCalledWith({
      commentId: "comment-1",
      emoji: "\u{1F680}",
    });
  });

  it("fetchMessages uses the current client for issue threads", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-xyz");
    const mockUser = {
      id: "user-1",
      displayName: "Alice",
      name: "Alice Smith",
    };
    const mockIssue = {
      comments: vi.fn().mockResolvedValue({
        nodes: [
          {
            id: "comment-1",
            body: "First comment",
            userId: "user-1",
            createdAt: new Date("2025-06-01T10:00:00.000Z"),
            updatedAt: new Date("2025-06-01T10:00:00.000Z"),
            url: "https://linear.app/comment/1",
            user: Promise.resolve(mockUser),
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    };
    const mockClient = {
      issue: vi.fn().mockResolvedValue(mockIssue),
    };
    setDefaultClient(adapter, mockClient);

    const result = await adapter.fetchMessages("linear:issue-abc");

    expect(mockClient.issue).toHaveBeenCalledWith("issue-abc");
    expect(result.messages[0].raw.organizationId).toBe("org-xyz");
    expect(result.messages[0].author.userName).toBe("Alice");
  });

  it("fetchThread uses the current client", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockClient = {
      issue: vi.fn().mockResolvedValue({
        identifier: "TEST-42",
        title: "Fix the thing",
        url: "https://linear.app/test/issue/TEST-42",
      }),
    };
    setDefaultClient(adapter, mockClient);

    const result = await adapter.fetchThread("linear:issue-uuid-123");

    expect(result.channelName).toBe("TEST-42: Fix the thing");
    expect(mockClient.issue).toHaveBeenCalledWith("issue-uuid-123");
  });

  it("postMessage uses agentActivityCreate for agent-session threads", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockCreateAgentActivity = vi.fn().mockResolvedValue({
      success: true,
      agentActivity: Promise.resolve({
        id: "activity-123",
        agentSessionId: "session-789",
        createdAt: "2025-06-01T12:00:00.000Z",
        updatedAt: "2025-06-01T12:00:00.000Z",
        content: {
          type: "response",
          body: "Agent response",
        },
        sourceComment: Promise.resolve({
          id: "comment-activity-123",
          body: "Agent response",
          parentId: "comment-root",
          createdAt: new Date("2025-06-01T12:00:01.000Z"),
          updatedAt: new Date("2025-06-01T12:00:01.000Z"),
          url: "https://linear.app/comment/comment-activity-123",
          user: Promise.resolve(undefined),
          botActor: Promise.resolve({
            id: "bot-user-id",
            name: "Test Bot",
            userDisplayName: "Test Bot",
          }),
        }),
      }),
    });
    setDefaultClient(adapter, {
      createAgentActivity: mockCreateAgentActivity,
    });

    const result = await adapter.postMessage(
      "linear:issue-123:c:comment-root:s:session-789",
      "Agent response"
    );

    expect(mockCreateAgentActivity).toHaveBeenCalledWith({
      agentSessionId: "session-789",
      content: {
        type: "response",
        body: "Agent response",
      },
    });
    expect(result.id).toBe("comment-activity-123");
    expect(result.raw.kind).toBe("agent_session_comment");
    expect(result.raw.organizationId).toBe("org-123");
    expect(result.author.isBot).toBe(true);
    expect(result.author.isMe).toBe(true);
    expect(expectAgentSessionCommentRawMessage(result.raw).agentSessionId).toBe(
      "session-789"
    );
  });

  it("startTyping uses ephemeral thought activities for agent-session threads", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockCreateAgentActivity = vi.fn().mockResolvedValue({
      success: true,
      agentActivity: {
        id: "activity-thinking",
        createdAt: "2025-06-01T12:00:00.000Z",
        updatedAt: "2025-06-01T12:00:00.000Z",
        content: {
          type: "thought",
          body: "Looking things up...",
        },
      },
    });
    setDefaultClient(adapter, {
      createAgentActivity: mockCreateAgentActivity,
    });

    await adapter.startTyping(
      "linear:issue-123:c:comment-root:s:session-789",
      "Looking things up..."
    );

    expect(mockCreateAgentActivity).toHaveBeenCalledWith({
      agentSessionId: "session-789",
      ephemeral: true,
      content: {
        type: "thought",
        body: "Looking things up...",
      },
    });
  });

  it("discards buffered text when a stopped stream ends", async () => {
    const adapter = createWebhookAdapter(createMockLogger(), "agent-sessions");
    const controller = new AbortController();
    const createAgentActivity = vi.fn();
    setDefaultClient(adapter, { createAgentActivity });
    async function* stream() {
      yield "Unfinished answer";
      controller.abort();
    }
    await expect(
      adapter.stream("linear:issue-123:s:session-789", stream(), {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(createAgentActivity).not.toHaveBeenCalled();
  });

  it("skips the task when stopped during a thought", async () => {
    const adapter = createWebhookAdapter(createMockLogger(), "agent-sessions");
    const controller = new AbortController();
    const createAgentActivity = vi.fn().mockImplementation(async () => {
      controller.abort();
      return createMockAgentActivityPayload("thought", {
        type: "thought",
        body: "Working",
      });
    });
    setDefaultClient(adapter, { createAgentActivity });
    async function* stream() {
      yield "Working\n";
      yield {
        type: "task_update" as const,
        id: "task",
        title: "Search",
        status: "in_progress" as const,
      };
    }
    await expect(
      adapter.stream("linear:issue-123:s:session-789", stream(), {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(createAgentActivity).toHaveBeenCalledTimes(1);
  });

  it("stream creates action activities for task updates and returns the final response activity", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockCreateAgentActivity = vi
      .fn()
      .mockResolvedValueOnce(
        createMockAgentActivityPayload("activity-opening", {
          type: "response",
          body: "Hello\n",
        })
      )
      .mockResolvedValueOnce(
        createMockAgentActivityPayload("activity-task", {
          type: "action",
          action: "Search docs",
          result: "Started",
        })
      )
      .mockResolvedValueOnce(
        createMockAgentActivityPayload("activity-final", {
          type: "response",
          body: "world",
        })
      );
    const mockUpdateAgentSession = vi.fn().mockResolvedValue({
      success: true,
    });
    setDefaultClient(adapter, {
      createAgentActivity: mockCreateAgentActivity,
      updateAgentSession: mockUpdateAgentSession,
    });

    async function* textStream() {
      yield "Hello\n";
      yield {
        type: "task_update" as const,
        id: "task-1",
        title: "Search docs",
        status: "in_progress" as const,
        output: "Started",
      };
      yield { type: "markdown_text" as const, text: "world" };
    }

    const result = await adapter.stream(
      "linear:issue-123:c:comment-root:s:session-789",
      textStream()
    );

    expect(mockCreateAgentActivity).toHaveBeenNthCalledWith(1, {
      agentSessionId: "session-789",
      content: {
        type: "thought",
        body: "Hello",
      },
    });
    expect(mockCreateAgentActivity).toHaveBeenNthCalledWith(2, {
      agentSessionId: "session-789",
      content: {
        type: "action",
        action: "Search docs",
        result: "Started",
        parameter: "",
      },
      ephemeral: true,
    });
    expect(mockCreateAgentActivity).toHaveBeenNthCalledWith(3, {
      agentSessionId: "session-789",
      content: {
        type: "response",
        body: "world",
      },
    });
    expect(mockUpdateAgentSession).not.toHaveBeenCalled();
    expect(result.id).toBe("comment-activity-final");
    expect(result.raw.kind).toBe("agent_session_comment");
  });

  it("stream creates error activities for failed task updates", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockCreateAgentActivity = vi
      .fn()
      .mockResolvedValueOnce(
        createMockAgentActivityPayload("activity-opening", {
          type: "response",
          body: "Hello\n",
        })
      )
      .mockResolvedValueOnce(
        createMockAgentActivityPayload("activity-error", {
          type: "error",
          body: "Search docs\nBoom",
        })
      )
      .mockResolvedValueOnce(
        createMockAgentActivityPayload("activity-final", {
          type: "response",
          body: "world",
        })
      );
    const mockUpdateAgentSession = vi.fn().mockResolvedValue({
      success: true,
    });
    setDefaultClient(adapter, {
      createAgentActivity: mockCreateAgentActivity,
      updateAgentSession: mockUpdateAgentSession,
    });

    async function* textStream() {
      yield "Hello\n";
      yield {
        type: "task_update" as const,
        id: "task-1",
        title: "Search docs",
        status: "error" as const,
        output: "Boom",
      };
      yield { type: "markdown_text" as const, text: "world" };
    }

    const result = await adapter.stream(
      "linear:issue-123:c:comment-root:s:session-789",
      textStream()
    );

    expect(mockCreateAgentActivity).toHaveBeenNthCalledWith(1, {
      agentSessionId: "session-789",
      content: {
        type: "thought",
        body: "Hello",
      },
    });
    expect(mockCreateAgentActivity).toHaveBeenNthCalledWith(2, {
      agentSessionId: "session-789",
      content: {
        type: "error",
        body: "Search docs\nBoom",
      },
    });
    expect(mockCreateAgentActivity).toHaveBeenNthCalledWith(3, {
      agentSessionId: "session-789",
      content: {
        type: "response",
        body: "world",
      },
    });
    expect(mockUpdateAgentSession).not.toHaveBeenCalled();
    expect(result.id).toBe("comment-activity-final");
    expect(result.raw.kind).toBe("agent_session_comment");
  });

  it("stream updates the session plan for plan updates and posts a final response", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockCreateAgentActivity = vi.fn().mockResolvedValue(
      createMockAgentActivityPayload("activity-final", {
        type: "response",
        body: "Hello world",
      })
    );
    const mockUpdateAgentSession = vi.fn().mockResolvedValue({
      success: true,
    });
    setDefaultClient(adapter, {
      createAgentActivity: mockCreateAgentActivity,
      updateAgentSession: mockUpdateAgentSession,
    });

    async function* textStream() {
      yield {
        type: "plan_update" as const,
        title: "Search docs",
      };
      yield "Hello world";
    }

    const result = await adapter.stream(
      "linear:issue-123:c:comment-root:s:session-789",
      textStream()
    );

    expect(mockUpdateAgentSession).toHaveBeenCalledWith("session-789", {
      plan: [
        {
          content: "Search docs",
          status: "completed",
        },
      ],
    });
    expect(mockCreateAgentActivity).toHaveBeenCalledWith({
      agentSessionId: "session-789",
      content: {
        type: "response",
        body: "Hello world",
      },
    });
    expect(result.id).toBe("comment-activity-final");
    expect(result.raw.kind).toBe("agent_session_comment");
  });

  it("editMessage and deleteMessage throw for agent-session threads", async () => {
    const adapter = createWebhookAdapter();

    await expect(
      adapter.editMessage(
        "linear:issue-123:c:comment-root:s:session-789",
        "activity-1",
        "Updated"
      )
    ).rejects.toThrow("append-only");

    await expect(
      adapter.deleteMessage(
        "linear:issue-123:c:comment-root:s:session-789",
        "activity-1"
      )
    ).rejects.toThrow("append-only");
  });

  it("fetchThread includes issue metadata for session threads", async () => {
    const adapter = createWebhookAdapter();
    setDefaultOrganizationId(adapter, "org-123");
    const mockIssue = {
      identifier: "TEST-42",
      title: "Fix the thing",
      url: "https://linear.app/test/issue/TEST-42",
    };
    setDefaultClient(adapter, {
      issue: vi.fn().mockResolvedValue(mockIssue),
    });

    const result = await adapter.fetchThread(
      "linear:issue-123:c:comment-root:s:session-789"
    );

    expect(result.metadata).toEqual(
      expect.objectContaining({
        issueId: "issue-123",
        agentSessionId: "session-789",
        identifier: "TEST-42",
        title: "Fix the thing",
        url: "https://linear.app/test/issue/TEST-42",
      })
    );
  });

  it("throws when organizationId is unavailable", async () => {
    const adapter = createWebhookAdapter();
    setBotUserId(adapter, "bot-user-id");
    setDefaultClient(adapter, {
      createComment: vi.fn().mockResolvedValue({
        comment: Promise.resolve({
          id: "new-comment-1",
          body: "Bot reply",
          createdAt: new Date("2025-06-01T12:00:00.000Z"),
          updatedAt: new Date("2025-06-01T12:00:00.000Z"),
          url: "https://linear.app/test/comment/new-comment-1",
        }),
      }),
    });

    await expect(
      adapter.postMessage("linear:issue-123", "Hello from bot")
    ).rejects.toThrow("No Linear organization ID available");
  });
});

describe("initialize", () => {
  it("fetches bot identity in default-client mode", async () => {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockState = createMockState();
    const chat = createMockChatInstance({ state: mockState, logger });
    const mockRawRequest = vi.fn().mockResolvedValue({
      data: {
        viewer: {
          id: "viewer-id-123",
          displayName: "My Bot",
          organization: {
            id: "org-123",
          },
        },
      },
    });
    setDefaultClient(adapter, {
      client: {
        rawRequest: mockRawRequest,
      },
    });

    await adapter.initialize(chat);

    expect(adapter.botUserId).toBe("viewer-id-123");
    expect(logger.info).toHaveBeenCalledWith(
      "Linear auth completed",
      expect.objectContaining({
        botUserId: "viewer-id-123",
        organizationId: "org-123",
      })
    );
  });

  it("initializes client credentials mode and requests default scopes", async () => {
    const logger = createMockLogger();
    const adapter = createClientCredentialsAdapter(logger);
    const state = createMockState();
    const chat = createMockChatInstance({ state, logger });
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          access_token: "token-123",
          expires_in: 2_592_000,
        }),
    });
    vi.stubGlobal("fetch", mockFetch);
    vi.spyOn(
      adapter as never,
      "fetchClientIdentity" as never
    ).mockResolvedValue({
      botUserId: "viewer-id-123",
      displayName: "My Bot",
      organizationId: "org-123",
    } as never);

    await adapter.initialize(chat);

    const [, requestInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = requestInit.body as URLSearchParams;
    expect(body.get("grant_type")).toBe("client_credentials");
    expect(body.get("scope")).toBe("read,write,comments:create,issues:create");
    expect(adapter.botUserId).toBe("viewer-id-123");
  });
});

describe("client credentials auth", () => {
  it("refreshClientCredentialsToken throws on token fetch failure", async () => {
    const adapter = createClientCredentialsAdapter();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: () => Promise.resolve("Unauthorized"),
      })
    );

    await expect(
      (
        adapter as unknown as {
          refreshClientCredentialsToken: () => Promise<void>;
        }
      ).refreshClientCredentialsToken()
    ).rejects.toThrow(
      "Failed to fetch Linear client credentials token: 401 Unauthorized"
    );
  });

  it("ensureValidToken refreshes expired client credentials tokens", async () => {
    const adapter = createWebhookAdapter();
    setClientCredentialsState(
      adapter,
      {
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
      },
      Date.now() - 1_000
    );

    const refreshSpy = vi
      .spyOn(adapter as never, "refreshClientCredentialsToken" as never)
      .mockResolvedValue(undefined as never);

    await (
      adapter as unknown as {
        ensureValidToken: () => Promise<void>;
      }
    ).ensureValidToken();

    expect(refreshSpy).toHaveBeenCalled();
  });

  it("refreshClientCredentialsToken honors custom scopes", async () => {
    const adapter = createClientCredentialsAdapter(createMockLogger(), [
      "read",
      "write",
      "comments:create",
      "app:mentionable",
    ]);
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          access_token: "token-123",
          expires_in: 2_592_000,
        }),
    });
    vi.stubGlobal("fetch", mockFetch);

    await (
      adapter as unknown as {
        refreshClientCredentialsToken: () => Promise<void>;
      }
    ).refreshClientCredentialsToken();

    const [, requestInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = requestInit.body as URLSearchParams;
    expect(body.get("scope")).toBe(
      "read,write,comments:create,app:mentionable"
    );
  });
});

describe("multi-tenant installations", () => {
  it("handleOAuthCallback exchanges code and stores the installation", async () => {
    const logger = createMockLogger();
    const adapter = createMultiTenantAdapter(logger);
    const state = createMockState();
    const chat = createMockChatInstance({ state, logger });
    await adapter.initialize(chat);

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          access_token: "oauth-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
        }),
    });
    vi.stubGlobal("fetch", mockFetch);
    vi.spyOn(
      adapter as never,
      "fetchClientIdentity" as never
    ).mockResolvedValue({
      botUserId: "bot-user-id",
      displayName: "Linear App",
      organizationId: "org-123",
    } as never);

    const result = await adapter.handleOAuthCallback(
      buildOAuthCallbackRequest({ code: "test-code" }),
      { redirectUri: "https://example.com/api/linear/install/callback" }
    );

    expect(result.organizationId).toBe("org-123");
    expect(result.installation.accessToken).toBe("oauth-token");
    expect(await adapter.getInstallation("org-123")).toEqual(
      expect.objectContaining({
        organizationId: "org-123",
        accessToken: "oauth-token",
        refreshToken: "refresh-token",
        botUserId: "bot-user-id",
      })
    );
  });

  it("handleOAuthCallback rejects callback errors and missing codes", async () => {
    const adapter = createMultiTenantAdapter();
    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));

    await expect(
      adapter.handleOAuthCallback(
        buildOAuthCallbackRequest({
          error: "access_denied",
          error_description: "user denied access",
        }),
        { redirectUri: "https://example.com/api/linear/install/callback" }
      )
    ).rejects.toThrow(
      "Linear OAuth failed: access_denied - user denied access"
    );

    await expect(
      adapter.handleOAuthCallback(buildOAuthCallbackRequest({}), {
        redirectUri: "https://example.com/api/linear/install/callback",
      })
    ).rejects.toThrow("Missing 'code' query parameter");
  });

  it("withInstallation refreshes expired installations and seeds request context", async () => {
    const adapter = createMultiTenantAdapter();
    const state = createMockState();
    await adapter.initialize(createMockChatInstance({ state }));
    await adapter.setInstallation(
      "org-123",
      createInstallation({
        accessToken: "expired-token",
        expiresAt: Date.now() - 1_000,
      })
    );

    vi.spyOn(adapter as never, "fetchOAuthToken" as never).mockResolvedValue({
      access_token: "refreshed-token",
      refresh_token: "rotated-refresh-token",
      expires_in: 3600,
    } as never);

    await adapter.withInstallation("org-123", async () => {
      expect(adapter.botUserId).toBe("bot-user-id");
      expect(
        (
          adapter as unknown as {
            organizationId: string;
          }
        ).organizationId
      ).toBe("org-123");
    });

    expect(await adapter.getInstallation("org-123")).toEqual(
      expect.objectContaining({
        accessToken: "refreshed-token",
        refreshToken: "rotated-refresh-token",
      })
    );
  });

  it("handleWebhook resolves installations by organizationId", async () => {
    const logger = createMockLogger();
    const adapter = createMultiTenantAdapter(logger);
    const state = createMockState();
    const chat = createMockChatInstance({ state, logger });
    await adapter.initialize(chat);
    await adapter.setInstallation("org-123", createInstallation());

    const body = JSON.stringify(createCommentPayload());
    const request = buildWebhookRequest(body, signPayload(body));
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledWith(
      adapter,
      "linear:issue-123:c:comment-abc",
      expect.objectContaining({
        raw: expect.objectContaining({ organizationId: "org-123" }),
      }),
      undefined
    );
  });

  it("handleWebhook skips missing installations and deletes revoked ones", async () => {
    const logger = createMockLogger();
    const adapter = createMultiTenantAdapter(logger);
    const state = createMockState();
    const chat = createMockChatInstance({ state, logger });
    await adapter.initialize(chat);

    const missingBody = JSON.stringify(createCommentPayload());
    const missingResponse = await adapter.handleWebhook(
      buildWebhookRequest(missingBody, signPayload(missingBody))
    );
    expect(missingResponse.status).toBe(200);
    expect(logger.warn).toHaveBeenCalledWith(
      "No Linear installation found for organization",
      { organizationId: "org-123" }
    );

    await adapter.setInstallation("org-123", createInstallation());
    const revokedBody = JSON.stringify({
      type: "OAuthApp",
      action: "revoked",
      createdAt: "2025-06-01T12:00:00.000Z",
      organizationId: "org-123",
      webhookId: "webhook-3",
      webhookTimestamp: Date.now(),
    });
    const revokedResponse = await adapter.handleWebhook(
      buildWebhookRequest(revokedBody, signPayload(revokedBody))
    );

    expect(revokedResponse.status).toBe(200);
    expect(await adapter.getInstallation("org-123")).toBeNull();
  });

  describe("token encryption", () => {
    // 32-byte AES-256 key as 64-char hex
    const TEST_KEY_HEX =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    it("encrypts accessToken and refreshToken at rest in the state store", async () => {
      const state = createMockState();
      const adapter = attachLegacyClientAlias(
        new LinearAdapter({
          clientId: "test-client-id",
          clientSecret: "test-client-secret",
          webhookSecret: WEBHOOK_SECRET,
          userName: "test-bot",
          logger: createMockLogger(),
          encryptionKey: TEST_KEY_HEX,
        })
      );
      await adapter.initialize(createMockChatInstance({ state }));

      await adapter.setInstallation(
        "org-123",
        createInstallation({
          accessToken: "plaintext-access",
          refreshToken: "plaintext-refresh",
        })
      );

      const raw = state.cache.get("linear:installation:org-123") as {
        accessToken: unknown;
        refreshToken: unknown;
      };
      // Tokens must NOT be present in plaintext on disk.
      expect(raw.accessToken).not.toBe("plaintext-access");
      expect(raw.refreshToken).not.toBe("plaintext-refresh");
      // They must be encrypted envelopes ({ iv, data, tag }).
      expect(raw.accessToken).toEqual(
        expect.objectContaining({
          iv: expect.any(String),
          data: expect.any(String),
          tag: expect.any(String),
        })
      );
      expect(raw.refreshToken).toEqual(
        expect.objectContaining({
          iv: expect.any(String),
          data: expect.any(String),
          tag: expect.any(String),
        })
      );

      // Round-trip: getInstallation must return plaintext to callers.
      const fetched = await adapter.getInstallation("org-123");
      expect(fetched?.accessToken).toBe("plaintext-access");
      expect(fetched?.refreshToken).toBe("plaintext-refresh");
    });

    it("stores plaintext when no encryptionKey is configured (legacy behavior)", async () => {
      const state = createMockState();
      const adapter = createMultiTenantAdapter();
      await adapter.initialize(createMockChatInstance({ state }));
      await adapter.setInstallation(
        "org-123",
        createInstallation({ accessToken: "leak-me" })
      );

      const raw = state.cache.get("linear:installation:org-123") as {
        accessToken: unknown;
      };
      expect(raw.accessToken).toBe("leak-me");
    });

    it("getInstallation tolerates legacy plaintext records when encryption is enabled (zero-downtime key rotation in)", async () => {
      const state = createMockState();
      // Pre-populate state with a plaintext (legacy) install before encryption
      // is enabled.
      state.cache.set("linear:installation:org-123", {
        organizationId: "org-123",
        accessToken: "legacy-plaintext",
        refreshToken: "legacy-refresh",
        expiresAt: Date.now() + 600_000,
        botUserId: "bot-user-id",
      });

      const adapter = attachLegacyClientAlias(
        new LinearAdapter({
          clientId: "test-client-id",
          clientSecret: "test-client-secret",
          webhookSecret: WEBHOOK_SECRET,
          userName: "test-bot",
          logger: createMockLogger(),
          encryptionKey: TEST_KEY_HEX,
        })
      );
      await adapter.initialize(createMockChatInstance({ state }));

      const fetched = await adapter.getInstallation("org-123");
      expect(fetched?.accessToken).toBe("legacy-plaintext");
      expect(fetched?.refreshToken).toBe("legacy-refresh");
    });

    it("rejects an encryption key of the wrong length", () => {
      expect(
        () =>
          new LinearAdapter({
            clientId: "test-client-id",
            clientSecret: "test-client-secret",
            webhookSecret: WEBHOOK_SECRET,
            userName: "test-bot",
            logger: createMockLogger(),
            encryptionKey: "tooshort",
          })
      ).toThrow(BYTES_32_PATTERN);
    });
  });
});

// =============================================================================
// createLinearAdapter factory
// =============================================================================

describe("createLinearAdapter", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    // Clean Linear env vars
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("LINEAR_")) {
        delete process.env[key];
      }
    }
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("should create adapter with apiKey config", () => {
    const adapter = createLinearAdapter({
      apiKey: "lin_api_123",
      webhookSecret: "secret",
    });
    expect(adapter).toBeInstanceOf(LinearAdapter);
    expect(adapter.name).toBe("linear");
  });

  it("should create adapter with accessToken config", () => {
    const adapter = createLinearAdapter({
      accessToken: "lin_oauth_123",
      webhookSecret: "secret",
    });
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should create adapter with clientId/clientSecret config", () => {
    const adapter = createLinearAdapter({
      clientId: "client-id",
      clientSecret: "client-secret",
      mode: "agent-sessions",
      webhookSecret: "secret",
    });
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should accept explicit comment mode", () => {
    const adapter = createLinearAdapter({
      apiKey: "lin_api_123",
      mode: "comments",
      webhookSecret: "secret",
    });
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should throw when webhookSecret is not provided and not in env", () => {
    expect(() => createLinearAdapter({ apiKey: "key" })).toThrow(
      "webhookSecret or webhookVerifier is required"
    );
  });

  it("should use LINEAR_WEBHOOK_SECRET env var", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    const adapter = createLinearAdapter({ apiKey: "key" });
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should use LINEAR_API_KEY env var when no auth config provided", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_API_KEY = "env-api-key";
    const adapter = createLinearAdapter();
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should use LINEAR_ACCESS_TOKEN env var when no auth config and no api key", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_ACCESS_TOKEN = "env-access-token";
    const adapter = createLinearAdapter();
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should use LINEAR_CLIENT_ID/SECRET env vars when no other auth", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_CLIENT_ID = "env-client-id";
    process.env.LINEAR_CLIENT_SECRET = "env-client-secret";
    const adapter = createLinearAdapter();
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should use LINEAR_CLIENT_CREDENTIALS env vars before LINEAR_CLIENT_ID/SECRET", async () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_CLIENT_CREDENTIALS_CLIENT_ID = "env-cc-client-id";
    process.env.LINEAR_CLIENT_CREDENTIALS_CLIENT_SECRET =
      "env-cc-client-secret";
    process.env.LINEAR_CLIENT_ID = "env-oauth-client-id";
    process.env.LINEAR_CLIENT_SECRET = "env-oauth-client-secret";

    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("test rejection", { status: 401 }));
    vi.stubGlobal("fetch", request);
    const adapter = createLinearAdapter({ logger: createMockLogger() });

    await expect(adapter.initialize(createMockChatInstance())).rejects.toThrow(
      "Failed to fetch Linear client credentials token"
    );
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "https://api.linear.app/oauth/token",
      expect.objectContaining({ method: "POST" })
    );
    const body = request.mock.calls[0][1]?.body;
    expect(body).toBeInstanceOf(URLSearchParams);
    expect(Object.fromEntries(body as URLSearchParams)).toMatchObject({
      grant_type: "client_credentials",
      client_id: "env-cc-client-id",
      client_secret: "env-cc-client-secret",
    });
  });

  it("should throw when no auth is available", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    expect(() => createLinearAdapter()).toThrow("Authentication is required");
  });

  it("should use LINEAR_BOT_USERNAME env var for userName", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_BOT_USERNAME = "custom-bot-name";
    process.env.LINEAR_API_KEY = "key";
    const adapter = createLinearAdapter();
    expect(adapter.userName).toBe("custom-bot-name");
  });

  it("should default userName to linear-bot", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_API_KEY = "key";
    const adapter = createLinearAdapter();
    expect(adapter.userName).toBe("linear-bot");
  });

  it("should prefer config userName over env var", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_BOT_USERNAME = "env-name";
    const adapter = createLinearAdapter({
      apiKey: "key",
      userName: "config-name",
    });
    expect(adapter.userName).toBe("config-name");
  });

  it("should not mix auth modes - explicit apiKey ignores env accessToken", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_ACCESS_TOKEN = "env-token";
    // Providing apiKey means we have an auth config, so env vars are skipped
    const adapter = createLinearAdapter({ apiKey: "explicit-key" });
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should accept custom logger", () => {
    const customLogger = createMockLogger();
    const adapter = createLinearAdapter({
      apiKey: "key",
      webhookSecret: "secret",
      logger: customLogger,
    });
    expect(adapter).toBeInstanceOf(LinearAdapter);
  });

  it("should accept apiUrl config", () => {
    const adapter = createLinearAdapter({
      apiKey: "lin_api_123",
      webhookSecret: "secret",
      apiUrl: "https://custom-linear.example.com",
    });
    expect(adapter).toBeInstanceOf(LinearAdapter);
    expect((adapter as unknown as { apiUrl: string }).apiUrl).toBe(
      "https://custom-linear.example.com"
    );
  });

  it("should resolve apiUrl from LINEAR_API_URL env var", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_API_KEY = "env-key";
    process.env.LINEAR_API_URL = "https://custom-linear.example.com";
    const adapter = createLinearAdapter();
    expect(adapter).toBeInstanceOf(LinearAdapter);
    expect((adapter as unknown as { apiUrl: string }).apiUrl).toBe(
      "https://custom-linear.example.com"
    );
  });

  it("should prefer apiUrl config over LINEAR_API_URL env var", () => {
    process.env.LINEAR_WEBHOOK_SECRET = "env-secret";
    process.env.LINEAR_API_KEY = "env-key";
    process.env.LINEAR_API_URL = "https://env-linear.example.com";
    const adapter = createLinearAdapter({
      apiKey: "key",
      apiUrl: "https://config-linear.example.com",
    });
    expect((adapter as unknown as { apiUrl: string }).apiUrl).toBe(
      "https://config-linear.example.com"
    );
  });
});

describe("getUser", () => {
  it("should return user info from Linear API", async () => {
    const adapter = createWebhookAdapter();
    (adapter as any).defaultClient = {
      user: vi.fn().mockResolvedValue({
        id: "user-123",
        name: "Alice Smith",
        displayName: "alice",
        email: "alice@example.com",
        avatarUrl: "https://example.com/alice.png",
      }),
    };

    const user = await adapter.getUser("user-123");
    expect(user).not.toBeNull();
    expect(user?.fullName).toBe("Alice Smith");
    expect(user?.userName).toBe("alice");
    expect(user?.email).toBe("alice@example.com");
    expect(user?.avatarUrl).toBe("https://example.com/alice.png");
    expect(user?.isBot).toBe(false);
  });

  it("should return null on error", async () => {
    const adapter = createWebhookAdapter();
    (adapter as any).defaultClient = {
      user: vi.fn().mockRejectedValue(new Error("Not found")),
    };

    const user = await adapter.getUser("unknown");
    expect(user).toBeNull();
  });

  it("should include userId in the response", async () => {
    const adapter = createWebhookAdapter();
    (adapter as any).defaultClient = {
      user: vi.fn().mockResolvedValue({
        id: "user-123",
        name: "Alice Smith",
        displayName: "alice",
        email: "alice@example.com",
        avatarUrl: "https://example.com/alice.png",
      }),
    };

    const user = await adapter.getUser("user-123");
    expect(user).not.toBeNull();
    expect(user?.userId).toBe("user-123");
  });

  it("should call Linear SDK with the correct user ID", async () => {
    const adapter = createWebhookAdapter();
    const userMock = vi.fn().mockResolvedValue({
      id: "user-123",
      name: "Alice Smith",
      displayName: "alice",
      email: "alice@example.com",
      avatarUrl: "https://example.com/alice.png",
    });
    (adapter as any).defaultClient = { user: userMock };

    await adapter.getUser("user-123");
    expect(userMock).toHaveBeenCalledWith("user-123");
  });

  it("should return undefined for null optional fields", async () => {
    const adapter = createWebhookAdapter();
    (adapter as any).defaultClient = {
      user: vi.fn().mockResolvedValue({
        id: "user-456",
        name: "Bob",
        displayName: "bob",
        email: null,
        avatarUrl: null,
      }),
    };

    const user = await adapter.getUser("user-456");
    expect(user).not.toBeNull();
    expect(user?.email).toBeUndefined();
    expect(user?.avatarUrl).toBeUndefined();
  });
});

describe("fetchSubject", () => {
  it("should return issue data from a comment raw message", async () => {
    const adapter = createLinearAdapter({
      apiKey: "lin_api_test",
      webhookSecret: "test-secret",
    });

    const mockIssue = {
      id: "issue-uuid",
      identifier: "ENG-123",
      title: "Fix login bug",
      description: "Users cannot log in",
      url: "https://linear.app/team/ENG-123",
      state: Promise.resolve({ name: "In Progress" }),
      assignee: Promise.resolve({
        id: "user-1",
        displayName: "Alice",
      }),
      labels: () =>
        Promise.resolve({ nodes: [{ name: "bug" }, { name: "urgent" }] }),
    };

    const mockClient = { issue: vi.fn().mockResolvedValue(mockIssue) };
    (adapter as unknown as { defaultClient: unknown }).defaultClient =
      mockClient;

    const raw = {
      kind: "comment" as const,
      comment: {
        id: "comment-1",
        body: "test",
        issueId: "issue-uuid",
        parentId: undefined,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        url: undefined,
        user: {
          type: "user" as const,
          id: "user-1",
          displayName: "Alice",
          fullName: "Alice Smith",
          email: undefined,
          avatarUrl: undefined,
        },
      },
      organizationId: "org-1",
    };

    const result = await adapter.fetchSubject(raw);
    expect(result).not.toBeNull();
    expect(result?.type).toBe("issue");
    expect(result?.id).toBe("ENG-123");
    expect(result?.title).toBe("Fix login bug");
    expect(result?.status).toBe("In Progress");
    expect(result?.labels).toEqual(["bug", "urgent"]);
    expect(mockClient.issue).toHaveBeenCalledWith("issue-uuid");
  });

  it("should return null when raw has no issueId", async () => {
    const adapter = createLinearAdapter({
      apiKey: "lin_api_test",
      webhookSecret: "test-secret",
    });

    const raw = {
      kind: "comment" as const,
      comment: {
        id: "comment-1",
        body: "test",
        issueId: undefined,
      },
      organizationId: "org-1",
    };

    const result = await adapter.fetchSubject(raw as unknown);
    expect(result).toBeNull();
  });

  it("should return issue data from an agent_session_comment raw message", async () => {
    const adapter = createLinearAdapter({
      apiKey: "lin_api_test",
      webhookSecret: "test-secret",
    });

    const mockIssue = {
      id: "issue-uuid",
      identifier: "ENG-456",
      title: "Agent session issue",
      description: null,
      url: "https://linear.app/team/ENG-456",
      state: Promise.resolve({ name: "Started" }),
      assignee: Promise.resolve(null),
      labels: () => Promise.resolve({ nodes: [] }),
    };

    const mockClient = { issue: vi.fn().mockResolvedValue(mockIssue) };
    (adapter as unknown as { defaultClient: unknown }).defaultClient =
      mockClient;

    const raw = {
      kind: "agent_session_comment" as const,
      agentSessionId: "session-1",
      comment: {
        id: "comment-2",
        body: "agent response",
        issueId: "issue-uuid",
        parentId: undefined,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        url: undefined,
        user: {
          type: "user" as const,
          id: "user-1",
          displayName: "Alice",
          fullName: "Alice Smith",
          email: undefined,
          avatarUrl: undefined,
        },
      },
      organizationId: "org-1",
    };

    const result = await adapter.fetchSubject(raw);
    expect(result).not.toBeNull();
    expect(result?.type).toBe("issue");
    expect(result?.id).toBe("ENG-456");
    expect(mockClient.issue).toHaveBeenCalledWith("issue-uuid");
  });

  it("should return null on API error", async () => {
    const adapter = createLinearAdapter({
      apiKey: "lin_api_test",
      webhookSecret: "test-secret",
    });

    const mockClient = {
      issue: vi.fn().mockRejectedValue(new Error("API error")),
    };
    (adapter as unknown as { defaultClient: unknown }).defaultClient =
      mockClient;

    const raw = {
      kind: "comment" as const,
      comment: { id: "c-1", body: "test", issueId: "issue-1" },
      organizationId: "org-1",
    };

    const result = await adapter.fetchSubject(raw as unknown);
    expect(result).toBeNull();
  });
});

describe("inbound markdown parsing", () => {
  async function dispatchComment(body: string) {
    const logger = createMockLogger();
    const adapter = createWebhookAdapter(logger);
    const mockChat = createMockChatInstance({
      state: createMockState(),
      logger,
    });
    (adapter as unknown as { chat: typeof mockChat }).chat = mockChat;

    const payloadBody = JSON.stringify(createCommentPayload({ body }));
    const response = await adapter.handleWebhook(
      buildWebhookRequest(payloadBody, signPayload(payloadBody))
    );

    const message = vi.mocked(mockChat.processMessage).mock.calls[0]?.[2] as
      | Message
      | undefined;
    return { status: response.status, message };
  }

  it("parses comment markdown into a structured AST", async () => {
    const body = "**Ship it** after [review](https://linear.app/review)";
    const { status, message } = await dispatchComment(body);

    expect(status).toBe(200);
    expect(message?.formatted).toEqual(parseMarkdown(body));
  });

  it.each(
    Object.values(markdownFallbackCases)
  )("keeps a comment with %s as one text node", async (_name, body) => {
    const { status, message } = await dispatchComment(body);

    expect(status).toBe(200);
    expect(message).toBeMarkdownFallback(body);
  });
});
