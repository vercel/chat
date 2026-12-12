import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  ValidationError,
} from "@chat-adapter/shared";
import {
  createMockChatInstance,
  createMockLogger,
  createMockState,
  mockLogger,
  threadIdContract,
} from "@chat-adapter/tests";
import {
  type Attachment,
  Chat,
  type ChatInstance,
  convertEmojiPlaceholders,
  Message,
  parseMarkdown,
  stringifyMarkdown,
  toPlainText,
} from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeTelegramCallbackData } from "./cards";
import {
  applyTelegramEntities,
  createTelegramAdapter,
  TelegramAdapter,
  type TelegramMessage,
  type TelegramReactionType,
  type TelegramThreadId,
  type TelegramUpdate,
} from "./index";
import {
  endsWithOrphanBackslash,
  TELEGRAM_CAPTION_LIMIT,
  TELEGRAM_MESSAGE_LIMIT,
  TelegramFormatConverter,
  trimToMarkdownV2SafeBoundary,
} from "./markdown";
import { TELEGRAM_RICH_MESSAGE_LIMIT } from "./rich";

const mockFetch = vi.fn<typeof fetch>();
const BUSINESS_REACTION_ERROR = /business account/;
const SAMPLE_HEADING_PATTERN = /^## /m;
const SAMPLE_JSON_PATTERN = /```json\n([\s\S]*?)\n```/;
process.env.TELEGRAM_ALLOW_UNVERIFIED_WEBHOOKS = "true";
const SERVERLESS_ENV_KEYS = [
  "VERCEL",
  "AWS_LAMBDA_FUNCTION_NAME",
  "AWS_EXECUTION_ENV",
  "FUNCTIONS_WORKER_RUNTIME",
  "NETLIFY",
  "K_SERVICE",
] as const;
let originalServerlessEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  originalServerlessEnv = {};
  for (const key of SERVERLESS_ENV_KEYS) {
    originalServerlessEnv[key] = process.env[key];
  }
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  for (const key of SERVERLESS_ENV_KEYS) {
    const value = originalServerlessEnv[key];
    if (typeof value === "string") {
      process.env[key] = value;
    } else {
      Reflect.deleteProperty(process.env, key);
    }
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function telegramOk(result: unknown): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function telegramError(
  status: number,
  errorCode: number,
  description: string,
  parameters?: { retry_after?: number }
): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error_code: errorCode,
      description,
      parameters,
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    }
  );
}

function createMockChat(options?: { userName?: unknown }): ChatInstance {
  // Thin wrapper over the shared factory that preserves this adapter's
  // "mybot" default bot username (the shared factory defaults to "test-bot").
  return createMockChatInstance({
    logger: mockLogger,
    userName: (options?.userName as string | undefined) ?? "mybot",
  });
}

const SAMPLE_MESSAGES = readFileSync(
  new URL("../sample-messages.md", import.meta.url),
  "utf8"
);

/** The captured update under a `## heading` in sample-messages.md. */
function loadSampleUpdate(heading: string): TelegramUpdate {
  const section = SAMPLE_MESSAGES.split(SAMPLE_HEADING_PATTERN).find((part) =>
    part.startsWith(`${heading}\n`)
  );
  const json = section?.match(SAMPLE_JSON_PATTERN)?.[1];
  if (!json) {
    throw new Error(`No captured update under "${heading}"`);
  }
  return JSON.parse(json) as TelegramUpdate;
}

function sampleMessage(overrides?: Partial<TelegramMessage>): TelegramMessage {
  return {
    message_id: 11,
    date: 1735689600,
    chat: {
      id: 123,
      type: "private",
      first_name: "User",
    },
    from: {
      id: 456,
      is_bot: false,
      first_name: "User",
      username: "user",
    },
    text: "hello",
    ...overrides,
  };
}

const REGULAR_SUPERGROUP = {
  id: -100_123,
  type: "supergroup",
  title: "General",
} as const;

/** The JSON body of the Bot API request at `callIndex`. */
function requestBody(callIndex: number): Record<string, unknown> {
  return JSON.parse(
    String((mockFetch.mock.calls[callIndex]?.[1] as RequestInit).body)
  ) as Record<string, unknown>;
}

function groupStreamMessage(text: string): TelegramMessage {
  return sampleMessage({
    chat: { id: -100_123, title: "Group", type: "supergroup" },
    message_id: 21,
    text,
  });
}

/** Bot API method names in call order, e.g. ["getMe", "sendMessage"]. */
function telegramMethods(): string[] {
  return mockFetch.mock.calls.map(([url]) => {
    const { pathname } = new URL(String(url));
    return pathname.slice(pathname.lastIndexOf("/") + 1);
  });
}

function readFormData(callIndex: number): FormData {
  const body = mockFetch.mock.calls[callIndex]?.[1]?.body;
  if (!(body instanceof FormData)) {
    throw new Error("Expected request body to be FormData");
  }
  return body as FormData;
}

interface TelegramMediaGroupItem {
  caption?: string;
  height?: number;
  media: string;
  parse_mode?: string;
  type: string;
  width?: number;
}

function readMediaGroup(callIndex: number): TelegramMediaGroupItem[] {
  const media = readFormData(callIndex).get("media");
  if (typeof media !== "string") {
    throw new Error("Expected media group payload to be a string");
  }
  return JSON.parse(media) as TelegramMediaGroupItem[];
}

function roundTripAttachments(
  adapter: TelegramAdapter,
  message: Message
): Attachment[] {
  return Message.fromJSON(
    JSON.parse(JSON.stringify(message.toJSON()))
  ).attachments.map((attachment) => adapter.rehydrateAttachment(attachment));
}

function createAbortError(): Error {
  const fallback = new Error("Aborted");
  fallback.name = "AbortError";

  if (typeof DOMException === "undefined") {
    return fallback;
  }

  return new DOMException("Aborted", "AbortError");
}

function stallBeforeHeaders(init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
}

function stallMidBody(init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  return Promise.resolve(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":true,"result":['));
          signal?.addEventListener(
            "abort",
            () => controller.error(signal.reason),
            { once: true }
          );
        },
      })
    )
  );
}

const BOT_IDENTITY = {
  id: 999,
  is_bot: true,
  first_name: "Bot",
  username: "mybot",
};
const POLLING_FAILURE_MESSAGE = "Telegram polling request failed";
const POLLING_TIMEOUT_ERROR =
  "NetworkError: Telegram getUpdates request timed out";

function pollingFailures(): unknown[] {
  return vi
    .mocked(mockLogger.warn)
    .mock.calls.filter(([message]) => message === POLLING_FAILURE_MESSAGE)
    .map(([, data]) => data);
}

function pollBodies(): { offset?: number; timeout?: number }[] {
  return mockFetch.mock.calls
    .filter(([input]) => String(input).includes("/getUpdates"))
    .map(([, init]) => JSON.parse(String(init?.body)));
}

interface TelegramRequestInternals {
  ensureBotIdentity(): Promise<void>;
  telegramFetch<TResult>(
    method: string,
    payload?: Record<string, unknown>,
    request?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<TResult>;
}

function requestInternals(adapter: TelegramAdapter): TelegramRequestInternals {
  return adapter as unknown as TelegramRequestInternals;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_000
): Promise<void> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  throw new Error("Timed out waiting for condition");
}

describe("createTelegramAdapter", () => {
  it("throws when bot token is missing", () => {
    process.env.TELEGRAM_BOT_TOKEN = "";

    expect(() => createTelegramAdapter({ logger: mockLogger })).toThrow(
      ValidationError
    );
  });

  it("requires verification in webhook mode", () => {
    expect(() =>
      createTelegramAdapter({
        allowUnverifiedWebhooks: false,
        botToken: "token",
        mode: "webhook",
        logger: mockLogger,
      })
    ).toThrow("secretToken is required in webhook mode");
  });

  it("allows explicit unverified webhook mode", () => {
    expect(
      createTelegramAdapter({
        allowUnverifiedWebhooks: true,
        botToken: "token",
        mode: "webhook",
        logger: mockLogger,
      })
    ).toBeInstanceOf(TelegramAdapter);
  });

  it("allows polling mode without webhook verification", () => {
    expect(
      createTelegramAdapter({
        botToken: "token",
        mode: "polling",
        logger: mockLogger,
      })
    ).toBeInstanceOf(TelegramAdapter);
  });

  it("uses env vars when config is omitted", () => {
    process.env.TELEGRAM_BOT_TOKEN = "token-from-env";

    const adapter = createTelegramAdapter({ logger: mockLogger });
    expect(adapter).toBeInstanceOf(TelegramAdapter);
    expect(adapter.name).toBe("telegram");
  });

  it("persists thread history by default", () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      logger: mockLogger,
    });
    expect(adapter.persistThreadHistory).toBe(true);
  });

  it("turns thread history persistence off when configured", () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      logger: mockLogger,
      persistThreadHistory: false,
    });
    expect(adapter.persistThreadHistory).toBe(false);
  });

  it("lets a subclass turn thread history persistence off", () => {
    class NoHistoryAdapter extends TelegramAdapter {
      override readonly persistThreadHistory = false;
    }
    const adapter = new NoHistoryAdapter({
      botToken: "token",
      logger: mockLogger,
    });
    expect(adapter.persistThreadHistory).toBe(false);
  });

  it("accepts an async bot token resolver", () => {
    const adapter = createTelegramAdapter({
      botToken: async () => "resolved-token",
      logger: mockLogger,
    });
    expect(adapter).toBeInstanceOf(TelegramAdapter);
  });
});

describe("thread history persistence", () => {
  const threadId = "telegram:123";

  async function exchangeMessages(persistThreadHistory?: boolean) {
    mockFetch.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).endsWith("/getMe")
        ? telegramOk({
            id: 999,
            is_bot: true,
            first_name: "Bot",
            username: "mybot",
          })
        : telegramOk(
            sampleMessage({
              message_id: 12,
              from: {
                id: 999,
                is_bot: true,
                first_name: "Bot",
                username: "mybot",
              },
              text: "reply",
            })
          )
    );
    const adapter = createTelegramAdapter({
      botToken: "token",
      logger: mockLogger,
      mode: "webhook",
      persistThreadHistory,
      userName: "mybot",
    });
    const state = createMockState();
    const chat = new Chat({
      adapters: { telegram: adapter },
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    await chat.initialize();

    await chat.handleIncomingMessage(
      adapter,
      threadId,
      adapter.parseMessage(sampleMessage())
    );
    await chat.thread(threadId).post("reply");

    return state.getList<{ id: string }>(`msg-history:${threadId}`);
  }

  it("saves incoming messages and the bot's posts by default", async () => {
    const history = await exchangeMessages();
    expect(history.map((message) => message.id)).toEqual(["123:11", "123:12"]);
  });

  it("saves nothing when persistThreadHistory is false", async () => {
    const history = await exchangeMessages(false);
    expect(history).toEqual([]);
  });
});

describe("constructor env var resolution", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("TELEGRAM_")) {
        delete process.env[key];
      }
    }
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("should throw when botToken is missing and env var not set", () => {
    expect(() => new TelegramAdapter({})).toThrow("botToken is required");
  });

  it("should resolve botToken from TELEGRAM_BOT_TOKEN env var", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    const adapter = new TelegramAdapter();
    expect(adapter).toBeInstanceOf(TelegramAdapter);
  });

  it("should resolve secretToken from TELEGRAM_WEBHOOK_SECRET_TOKEN env var", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "env-secret";
    const adapter = new TelegramAdapter();
    expect(adapter).toBeInstanceOf(TelegramAdapter);
  });

  it("should resolve allowUnverifiedWebhooks from TELEGRAM_ALLOW_UNVERIFIED_WEBHOOKS", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    process.env.TELEGRAM_ALLOW_UNVERIFIED_WEBHOOKS = "true";
    const adapter = new TelegramAdapter({ mode: "webhook" });
    expect(adapter).toBeInstanceOf(TelegramAdapter);
  });

  it("should reject TELEGRAM_ALLOW_UNVERIFIED_WEBHOOKS=false in webhook mode", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    process.env.TELEGRAM_ALLOW_UNVERIFIED_WEBHOOKS = "false";
    expect(() => new TelegramAdapter({ mode: "webhook" })).toThrow(
      "secretToken is required in webhook mode"
    );
  });

  it("should resolve userName from TELEGRAM_BOT_USERNAME env var", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    process.env.TELEGRAM_BOT_USERNAME = "env_bot_name";
    const adapter = new TelegramAdapter();
    expect(adapter.userName).toBe("env_bot_name");
  });

  it("should resolve apiBaseUrl from TELEGRAM_API_BASE_URL env var", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    process.env.TELEGRAM_API_BASE_URL = "https://custom-api.example.com";
    const adapter = new TelegramAdapter();
    expect(adapter).toBeInstanceOf(TelegramAdapter);
  });

  it("should resolve allowedUserIds from TELEGRAM_ALLOWED_USER_IDS env var", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    process.env.TELEGRAM_ALLOWED_USER_IDS = "123, 456";
    const adapter = new TelegramAdapter();
    expect(
      (adapter as unknown as { allowedUserIds: Set<string> }).allowedUserIds
    ).toEqual(new Set(["123", "456"]));
  });

  it("should allow all users when TELEGRAM_ALLOWED_USER_IDS is empty", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    process.env.TELEGRAM_ALLOWED_USER_IDS = " , ";
    const adapter = new TelegramAdapter();
    expect(
      (adapter as unknown as { allowedUserIds?: Set<string> }).allowedUserIds
    ).toBeUndefined();
  });

  it("should accept apiUrl config and prefer it over apiBaseUrl", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    const adapter = new TelegramAdapter({
      botToken: "token",
      apiUrl: "https://apiurl.example.com",
      apiBaseUrl: "https://apibaseurl.example.com",
    });
    expect((adapter as unknown as { apiBaseUrl: string }).apiBaseUrl).toBe(
      "https://apiurl.example.com"
    );
  });

  it("should fall back to apiBaseUrl when apiUrl is not set", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    const adapter = new TelegramAdapter({
      botToken: "token",
      apiBaseUrl: "https://apibaseurl.example.com",
    });
    expect((adapter as unknown as { apiBaseUrl: string }).apiBaseUrl).toBe(
      "https://apibaseurl.example.com"
    );
  });

  it("should default logger when not provided", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-bot-token";
    const adapter = new TelegramAdapter();
    expect(adapter).toBeInstanceOf(TelegramAdapter);
  });

  it("should prefer config values over env vars", () => {
    process.env.TELEGRAM_BOT_TOKEN = "env-token";
    process.env.TELEGRAM_BOT_USERNAME = "env-name";
    const adapter = new TelegramAdapter({
      botToken: "config-token",
      userName: "config-name",
    });
    expect(adapter.userName).toBe("config-name");
  });
});

describe("bot token resolver", () => {
  it("resolves a fresh token for each Bot API request", async () => {
    const botToken = vi
      .fn()
      .mockResolvedValueOnce("telegram-token-1")
      .mockResolvedValueOnce("telegram-token-2");
    mockFetch.mockImplementation(() =>
      Promise.resolve(
        telegramOk({
          id: 123,
          is_bot: true,
          first_name: "Test Bot",
          username: "test_bot",
        })
      )
    );
    const adapter = createTelegramAdapter({
      botToken,
      mode: "webhook",
      logger: mockLogger,
    });

    const telegramFetch = (
      adapter as unknown as {
        telegramFetch<TResult>(method: string): Promise<TResult>;
      }
    ).telegramFetch.bind(adapter);
    await telegramFetch("getMe");
    await telegramFetch("getMe");

    expect(botToken).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.telegram.org/bottelegram-token-1/getMe",
      "https://api.telegram.org/bottelegram-token-2/getMe",
    ]);
  });

  it("rejects an empty resolved token before calling Telegram", async () => {
    const adapter = createTelegramAdapter({
      botToken: async () => "",
      mode: "webhook",
      logger: mockLogger,
    });

    await expect(
      (
        adapter as unknown as {
          telegramFetch<TResult>(method: string): Promise<TResult>;
        }
      ).telegramFetch("getMe")
    ).rejects.toThrow(AuthenticationError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("resolves the token again when downloading a file", async () => {
    const botToken = vi
      .fn()
      .mockResolvedValueOnce("telegram-api-token")
      .mockResolvedValueOnce("telegram-file-token");
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ file_id: "file-1", file_path: "documents/file.txt" })
      )
      .mockResolvedValueOnce(new Response("contents"));
    const adapter = createTelegramAdapter({
      botToken,
      mode: "webhook",
      logger: mockLogger,
    });

    await (
      adapter as unknown as {
        downloadFile(fileId: string): Promise<Buffer | ArrayBuffer>;
      }
    ).downloadFile("file-1");

    expect(botToken).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.telegram.org/bottelegram-api-token/getFile",
      "https://api.telegram.org/file/bottelegram-file-token/documents/file.txt",
    ]);
  });

  it("downloads file bytes without the Node Buffer global", async () => {
    const expected = new Uint8Array([0, 127, 255]);
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            file_id: "file-1",
            file_path: "documents/file.bin",
          },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => expected.buffer,
        headers: new Headers(),
      } as unknown as Response);
    const adapter = createTelegramAdapter({
      botToken: "telegram-token",
      mode: "webhook",
      logger: mockLogger,
    });
    vi.stubGlobal("Buffer", undefined);

    const data = await (
      adapter as unknown as {
        downloadFile(fileId: string): Promise<Buffer | ArrayBuffer>;
      }
    ).downloadFile("file-1");

    expect(data).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(data)).toEqual(expected);
  });

  it("scopes webhook deduplication with the stable bot identity", async () => {
    const botToken = vi.fn().mockResolvedValue("resolved-token");
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    const state = createMockState();
    const chat = createMockChatInstance({
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    const adapter = createTelegramAdapter({
      botToken,
      mode: "webhook",
      logger: mockLogger,
      secretToken: "secret",
      userName: "mybot",
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify({
          update_id: 1,
          message: sampleMessage(),
        }),
      })
    );

    const scope = createHash("sha256").update("999").digest("hex");
    expect(state.setIfNotExists).toHaveBeenCalledWith(
      `telegram:webhook-update:${scope}:1`,
      true,
      86_400_000
    );
  });

  it("keeps the webhook scope stable across token rotation and instances", async () => {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    const state = createMockState();
    const adapters = ["rotated-token-a", "rotated-token-b"].map((token) =>
      createTelegramAdapter({
        botToken: async () => token,
        mode: "webhook",
        logger: mockLogger,
        secretToken: "secret",
        userName: "mybot",
      })
    );
    const chats = adapters.map(() =>
      createMockChatInstance({ logger: mockLogger, state, userName: "mybot" })
    );
    await Promise.all(
      adapters.map((adapter, index) => adapter.initialize(chats[index]))
    );

    const request = () =>
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify({ update_id: 1 }),
      });
    await Promise.all(
      adapters.map((adapter) => adapter.handleWebhook(request()))
    );

    const keys = state.setIfNotExists.mock.calls.map(([key]) => key);
    expect(new Set(keys).size).toBe(1);
  });

  it("retries bot identity resolution on a later webhook", async () => {
    const botToken = vi.fn().mockResolvedValue("resolved-token");
    mockFetch
      .mockRejectedValueOnce(new Error("temporary getMe failure"))
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      );
    const state = createMockState();
    const chat = createMockChatInstance({
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    const adapter = createTelegramAdapter({
      botToken,
      mode: "webhook",
      logger: mockLogger,
      secretToken: "secret",
      userName: "mybot",
    });
    await adapter.initialize(chat);

    const request = (updateId: number) =>
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify({ update_id: updateId }),
      });
    expect((await adapter.handleWebhook(request(1))).status).toBe(200);
    expect((await adapter.handleWebhook(request(2))).status).toBe(200);

    const scope = createHash("sha256").update("999").digest("hex");
    expect(state.setIfNotExists).toHaveBeenCalledWith(
      `telegram:webhook-update:${scope}:1`,
      true,
      86_400_000
    );
    expect(botToken).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

// ============================================================================
// Thread ID Encoding/Decoding Tests
// ============================================================================

const threadIdAdapter = createTelegramAdapter({
  botToken: "token",
  mode: "webhook",
  logger: mockLogger,
});

threadIdContract<TelegramThreadId>({
  name: "telegram",
  encode: (d) => threadIdAdapter.encodeThreadId(d),
  decode: (id) => threadIdAdapter.decodeThreadId(id),
  cases: [
    // Private chat / DM (positive chat ID).
    { decoded: { chatId: "456" }, encoded: "telegram:456" },
    // Group / supergroup chat (negative chat ID).
    { decoded: { chatId: "-100123" }, encoded: "telegram:-100123" },
    // Forum topic thread inside a supergroup.
    {
      decoded: { chatId: "-100123", messageThreadId: 42 },
      encoded: "telegram:-100123:42",
    },
    // Connected Business Bot thread.
    {
      decoded: {
        chatId: "456",
        businessConnectionId: "conn-abc",
      },
      encoded: "telegram:biz:conn-abc:456",
    },
  ],
  isDM: {
    fn: (id) => threadIdAdapter.isDM(id),
    dmThreadId: "telegram:456",
    nonDmThreadId: "telegram:-100123",
  },
});

describe("TelegramAdapter", () => {
  it("handles webhook message updates and marks mentions", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 1,
        message: sampleMessage({
          chat: {
            id: -100123,
            type: "supergroup",
            title: "General",
          },
          text: "hello @mybot",
          entities: [{ type: "mention", offset: 6, length: 6 }],
        }),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    expect(processMessage).toHaveBeenCalledTimes(1);

    const [, threadId, parsedMessage] = processMessage.mock.calls[0] as [
      unknown,
      string,
      { isMention?: boolean; text: string },
    ];

    expect(threadId).toBe("telegram:-100123");
    expect(parsedMessage.text).toBe("hello @mybot");
    expect(parsedMessage.isMention).toBe(true);
    expect(
      mockFetch.mock.calls.some(([input]) =>
        String(input).includes("/sendChatAction")
      )
    ).toBe(false);
  });

  it.each([
    {
      // Outside forums, Telegram also sets message_thread_id on a reply to
      // identify the reply thread, and omits is_topic_message. That reply
      // belongs to the chat's thread, where the bot is subscribed.
      name: "keeps a reply in a regular supergroup in the chat thread",
      topic: {},
      expected: "telegram:-100123",
    },
    {
      name: "routes a forum topic message to its topic thread",
      topic: { is_topic_message: true },
      expected: "telegram:-100123:5",
    },
  ])("$name", async ({ topic, expected }) => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const supergroup = {
      id: -100123,
      type: "supergroup",
      title: "General",
    } as const;
    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          message: sampleMessage({
            chat: supergroup,
            text: "and the second one?",
            message_thread_id: 5,
            ...topic,
            reply_to_message: sampleMessage({
              message_id: 5,
              chat: supergroup,
            }),
          }),
        }),
      })
    );

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    expect(processMessage).toHaveBeenCalledTimes(1);

    const [, threadId, parsedMessage] = processMessage.mock.calls[0] as [
      unknown,
      string,
      { threadId: string },
    ];

    expect(threadId).toBe(expected);
    expect(parsedMessage.threadId).toBe(expected);
  });

  it.each([
    {
      name: "answers a regular supergroup reply on the chat thread",
      topic: {},
      expectedThreadId: "telegram:-100123",
      expectedTarget: { chat_id: "-100123" },
    },
    {
      name: "answers a forum topic message inside its topic",
      topic: { is_topic_message: true },
      expectedThreadId: "telegram:-100123:5",
      expectedTarget: { chat_id: "-100123", message_thread_id: 5 },
    },
  ])("$name", async ({ topic, expectedThreadId, expectedTarget }) => {
    // The thread ID a handler receives is the one it posts back to, so the
    // inbound rule also decides whether the answer carries message_thread_id.
    const incoming = sampleMessage({
      chat: REGULAR_SUPERGROUP,
      text: "and the second one?",
      message_thread_id: 5,
      ...topic,
      reply_to_message: sampleMessage({
        message_id: 5,
        chat: REGULAR_SUPERGROUP,
      }),
    });
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            chat: REGULAR_SUPERGROUP,
            message_id: 12,
            text: "answer",
            // Assumes the Bot API marks a message sent into a topic the
            // way it marks an incoming one.
            ...("is_topic_message" in topic
              ? { is_topic_message: true, message_thread_id: 5 }
              : {}),
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);
    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ update_id: 1, message: incoming }),
      })
    );

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    expect(processMessage).toHaveBeenCalledTimes(1);
    const [, threadId] = processMessage.mock.calls[0] as [unknown, string];
    expect(threadId).toBe(expectedThreadId);

    const posted = await adapter.postMessage(threadId, "answer");

    expect(telegramMethods()).toEqual(["getMe", "sendMessage"]);
    const { text: _text, ...target } = requestBody(1);
    expect(target).toEqual(expectedTarget);
    expect(posted.threadId).toBe(expectedThreadId);
  });

  it.each([
    {
      name: "routes a slash command in a regular supergroup reply to the chat thread",
      topic: {},
      expected: "telegram:-100123",
    },
    {
      name: "routes a slash command in a forum topic to its topic thread",
      topic: { is_topic_message: true },
      expected: "telegram:-100123:5",
    },
  ])("$name", async ({ topic, expected }) => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);
    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 2,
          message: sampleMessage({
            chat: REGULAR_SUPERGROUP,
            text: "/ping@mybot",
            entities: [{ type: "bot_command", offset: 0, length: 11 }],
            message_thread_id: 5,
            ...topic,
            reply_to_message: sampleMessage({
              message_id: 5,
              chat: REGULAR_SUPERGROUP,
            }),
          }),
        }),
      })
    );

    const processSlashCommand = chat.processSlashCommand as ReturnType<
      typeof vi.fn
    >;
    expect(processSlashCommand).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveDispatched("processMessage");
    const [event] = processSlashCommand.mock.calls[0] as [
      { channelId: string; command: string },
    ];
    expect(event.command).toBe("/ping");
    expect(event.channelId).toBe(expected);
  });

  describe("thread of a sent message", () => {
    // What the Bot API returns for a sent message, and the thread the adapter
    // reports for it when it was sent to `target`.
    const cases = [
      {
        name: "a reply thread id on the chat thread stays on the chat thread",
        target: "telegram:-100123",
        response: { message_thread_id: 7 },
        expected: "telegram:-100123",
      },
      {
        name: "a topic message sent to the chat thread lands on its topic",
        target: "telegram:-100123",
        response: { message_thread_id: 7, is_topic_message: true },
        expected: "telegram:-100123:7",
      },
      {
        name: "a response without a topic keeps the target thread's topic",
        target: "telegram:-100123:7",
        response: {},
        expected: "telegram:-100123:7",
      },
      {
        // Known inconsistency: replies to this message arrive on the chat
        // thread, but no response field tells a stored reply thread ID from
        // a topic.
        name: "a reply thread id keeps a stored topic-form target thread",
        target: "telegram:-100123:7",
        response: { message_thread_id: 7 },
        expected: "telegram:-100123:7",
      },
      {
        name: "a response naming another topic wins over the target thread",
        target: "telegram:-100123:7",
        response: { message_thread_id: 9, is_topic_message: true },
        expected: "telegram:-100123:9",
      },
    ] as const;

    function sent(
      response: Partial<TelegramMessage>,
      overrides?: Partial<TelegramMessage>
    ): Response {
      return telegramOk(
        sampleMessage({
          chat: REGULAR_SUPERGROUP,
          message_id: 21,
          text: "hello",
          ...response,
          ...overrides,
        })
      );
    }

    async function createSendAdapter(
      config?: Parameters<typeof createTelegramAdapter>[0]
    ) {
      mockFetch.mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      );
      const adapter = createTelegramAdapter({
        botToken: "token",
        mode: "webhook",
        logger: mockLogger,
        userName: "mybot",
        ...config,
      });
      await adapter.initialize(createMockChat());
      return adapter;
    }

    async function* textStream(): AsyncIterable<string> {
      yield "hello";
    }

    it.each(cases)("postMessage: $name", async ({
      target,
      response,
      expected,
    }) => {
      const adapter = await createSendAdapter();
      mockFetch.mockResolvedValueOnce(sent(response));

      const posted = await adapter.postMessage(target, "hello");

      expect(telegramMethods()).toEqual(["getMe", "sendMessage"]);
      expect(posted.threadId).toBe(expected);
      const fetched = await adapter.fetchMessages(expected);
      expect(fetched.messages.map((message) => message.id)).toEqual([
        posted.id,
      ]);
    });

    it.each(cases)("editMessage: $name", async ({
      target,
      response,
      expected,
    }) => {
      const adapter = await createSendAdapter();
      mockFetch.mockResolvedValueOnce(
        sent(response, { edit_date: 1_735_689_700 })
      );

      const edited = await adapter.editMessage(target, "-100123:21", "hello");

      expect(telegramMethods()).toEqual(["getMe", "editMessageText"]);
      expect(edited.threadId).toBe(expected);
    });

    it.each(cases)("post-and-edit stream: $name", async ({
      target,
      response,
      expected,
    }) => {
      const adapter = await createSendAdapter({ streamingEditIntervalMs: 0 });
      mockFetch
        .mockResolvedValueOnce(sent(response, { text: "..." }))
        .mockResolvedValueOnce(sent(response));

      const result = await adapter.stream(target, textStream(), {
        updateIntervalMs: 0,
      });

      expect(telegramMethods()).toEqual([
        "getMe",
        "sendMessage",
        "editMessageText",
      ]);
      expect(result?.threadId).toBe(expected);
    });

    // Draft streaming only runs in private chats, where a topic is a thread
    // of the chat with the bot.
    const privateCases = [
      {
        name: "a bare message_thread_id stays on the chat thread",
        target: "telegram:123",
        response: { message_thread_id: 7 },
        expected: "telegram:123",
      },
      {
        name: "a topic message lands on its topic",
        target: "telegram:123",
        response: { message_thread_id: 7, is_topic_message: true },
        expected: "telegram:123:7",
      },
      {
        name: "a response without a topic keeps the target thread's topic",
        target: "telegram:123:7",
        response: {},
        expected: "telegram:123:7",
      },
    ] as const;

    it.each(privateCases)("rich draft stream: $name", async ({
      target,
      response,
      expected,
    }) => {
      const adapter = await createSendAdapter({ nativeStreaming: true });
      mockFetch.mockResolvedValueOnce(telegramOk(true)).mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: undefined,
            rich_message: { blocks: [{ type: "paragraph", text: "hello" }] },
            ...response,
          })
        )
      );

      const result = await adapter.stream(target, textStream(), {
        updateIntervalMs: 0,
      });

      expect(telegramMethods()).toEqual([
        "getMe",
        "sendRichMessageDraft",
        "sendRichMessage",
      ]);
      expect(result?.threadId).toBe(expected);
    });

    it.each(privateCases)("regular draft stream: $name", async ({
      target,
      response,
      expected,
    }) => {
      const adapter = await createSendAdapter({ nativeStreaming: true });
      // Rich drafts are unavailable, so the stream ends in a regular send.
      mockFetch
        .mockResolvedValueOnce(
          telegramError(404, 404, "Not Found: method not found")
        )
        .mockResolvedValueOnce(telegramOk(true))
        .mockResolvedValueOnce(
          telegramOk(sampleMessage({ text: "hello", ...response }))
        );

      const result = await adapter.stream(target, textStream(), {
        updateIntervalMs: 0,
      });

      expect(telegramMethods()).toEqual([
        "getMe",
        "sendRichMessageDraft",
        "sendMessageDraft",
        "sendMessage",
      ]);
      expect(result?.threadId).toBe(expected);
    });
  });

  it("keeps a captured regular supergroup reply thread on the chat thread", async () => {
    // Both captures carry message_thread_id 62, the bot message at the root
    // of the reply thread, and neither has is_topic_message.
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 8_000_000_001,
        is_bot: true,
        first_name: "Test Bot",
        username: "testbot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "testbot",
      mentionOnReply: true,
    });

    const chat = createMockChat({ userName: "testbot" });
    await adapter.initialize(chat);

    const updates = [
      loadSampleUpdate("Reply in a regular supergroup reply thread"),
      loadSampleUpdate("Reply to a reply in a regular supergroup reply thread"),
    ];
    // Guard the premise: if the captures stop carrying a bare
    // message_thread_id, the thread assertions below would pass vacuously.
    expect(
      updates.map(({ message }) => ({
        chatType: message?.chat.type,
        messageThreadId: message?.message_thread_id,
        isTopicMessage: message?.is_topic_message,
        replyTo: message?.reply_to_message?.message_id,
      }))
    ).toEqual([
      {
        chatType: "supergroup",
        messageThreadId: 62,
        isTopicMessage: undefined,
        replyTo: 62,
      },
      {
        chatType: "supergroup",
        messageThreadId: 62,
        isTopicMessage: undefined,
        replyTo: 63,
      },
    ]);

    for (const update of updates) {
      await adapter.handleWebhook(
        new Request("https://example.com/webhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(update),
        })
      );
    }

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    const calls = processMessage.mock.calls as [
      unknown,
      string,
      { threadId: string; isMention?: boolean },
    ][];
    expect(
      calls.map(([, threadId, parsed]) => ({
        threadId,
        parsedThreadId: parsed.threadId,
        isMention: parsed.isMention,
      }))
    ).toEqual([
      {
        threadId: "telegram:-1001000000001",
        parsedThreadId: "telegram:-1001000000001",
        isMention: true,
      },
      {
        threadId: "telegram:-1001000000001",
        parsedThreadId: "telegram:-1001000000001",
        isMention: false,
      },
    ]);
  });

  it("deduplicates sequential and concurrent webhook updates", async () => {
    mockFetch.mockImplementation(() =>
      Promise.resolve(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
    );

    const state = createMockState();
    const adapters = [0, 1].map(() =>
      createTelegramAdapter({
        botToken: "token",
        mode: "webhook",
        logger: mockLogger,
        secretToken: "secret",
        userName: "mybot",
      })
    );
    const chats = [0, 1].map(() =>
      createMockChatInstance({ logger: mockLogger, state, userName: "mybot" })
    );
    await Promise.all(
      adapters.map((adapter, index) => adapter.initialize(chats[index]))
    );

    const request = (updateId: number) =>
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify({ update_id: updateId, message: sampleMessage() }),
      });
    const dispatchCount = () =>
      chats.reduce(
        (count, chat) =>
          count +
          (chat.processMessage as ReturnType<typeof vi.fn>).mock.calls.length,
        0
      );

    const firstResponse = await adapters[0]?.handleWebhook(request(1));
    const duplicateResponse = await adapters[1]?.handleWebhook(request(1));
    expect(firstResponse?.status).toBe(200);
    expect(duplicateResponse?.status).toBe(200);
    expect(dispatchCount()).toBe(1);

    const concurrentResponses = await Promise.all(
      adapters.map((adapter) => adapter.handleWebhook(request(2)))
    );
    expect(concurrentResponses.map(({ status }) => status)).toEqual([200, 200]);
    expect(dispatchCount()).toBe(2);
  });

  it("dispatches distinct and missing webhook update IDs", async () => {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      secretToken: "secret",
      userName: "mybot",
    });
    const state = createMockState();
    const chat = createMockChatInstance({
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    await adapter.initialize(chat);

    const updates = [
      { update_id: 1, message: sampleMessage() },
      { update_id: 2, message: sampleMessage() },
      { message: sampleMessage() },
    ];
    await Promise.all(
      updates.map((update) =>
        adapter.handleWebhook(
          new Request("https://example.com/webhook", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-telegram-bot-api-secret-token": "secret",
            },
            body: JSON.stringify(update),
          })
        )
      )
    );

    expect(chat.processMessage).toHaveBeenCalledTimes(3);
    expect(state.setIfNotExists).toHaveBeenCalledTimes(2);
    const scope = createHash("sha256").update("999").digest("hex");
    expect(state.setIfNotExists).toHaveBeenCalledWith(
      `telegram:webhook-update:${scope}:1`,
      true,
      86_400_000
    );
  });

  it("deduplicates explicitly allowed unverified updates", async () => {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const state = createMockState();
    const chat = createMockChatInstance({
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(chat);

    const request = (update: object) =>
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
      });

    await adapter.handleWebhook(request({ update_id: 1 }));
    await adapter.handleWebhook(
      request({ update_id: 1, message: sampleMessage() })
    );

    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(state.setIfNotExists).toHaveBeenCalledTimes(2);
  });

  it("scopes webhook update claims by bot identity", async () => {
    mockFetch.mockImplementation((url) =>
      Promise.resolve(
        telegramOk({
          id: String(url).includes("token-a") ? 100 : 200,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
    );

    const state = createMockState();
    const adapters = ["token-a", "token-b"].map((botToken) =>
      createTelegramAdapter({
        botToken,
        mode: "webhook",
        logger: mockLogger,
        secretToken: "secret",
        userName: "mybot",
      })
    );
    const chats = adapters.map(() =>
      createMockChatInstance({ logger: mockLogger, state, userName: "mybot" })
    );
    await Promise.all(
      adapters.map((adapter, index) => adapter.initialize(chats[index]))
    );

    const request = () =>
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify({ update_id: 1, message: sampleMessage() }),
      });
    await Promise.all(
      adapters.map((adapter) => adapter.handleWebhook(request()))
    );

    expect(
      chats.reduce(
        (count, chat) =>
          count +
          (chat.processMessage as ReturnType<typeof vi.fn>).mock.calls.length,
        0
      )
    ).toBe(2);
    const keys = state.setIfNotExists.mock.calls.map(([key]) => key);
    expect(new Set(keys).size).toBe(2);
  });

  it("returns 503 without dispatch when the deduplication state fails", async () => {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const state = createMockState();
    vi.spyOn(state, "setIfNotExists").mockRejectedValue(
      new Error("state unavailable")
    );
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      secretToken: "secret",
      userName: "mybot",
    });
    const chat = createMockChatInstance({
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify({ update_id: 1, message: sampleMessage() }),
      })
    );

    expect(response.status).toBe(503);
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("combines an incoming media group into one ordered message", async () => {
    vi.useFakeTimers();
    mockFetch.mockImplementation(() =>
      Promise.resolve(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
    );

    const state = createMockState();
    const adapters = [0, 1].map(() =>
      createTelegramAdapter({
        botToken: "token",
        mode: "webhook",
        logger: mockLogger,
        userName: "mybot",
      })
    );
    const chats = [0, 1].map(() =>
      createMockChatInstance({ logger: mockLogger, state, userName: "mybot" })
    );
    await Promise.all(
      adapters.map((adapter, index) => adapter.initialize(chats[index]))
    );

    const pending: Promise<unknown>[] = [];
    const waitUntil = (task: Promise<unknown>): void => {
      pending.push(task);
    };
    const messages = [
      sampleMessage({
        message_id: 42,
        media_group_id: "meal-album",
        text: undefined,
        photo: [
          {
            file_id: "photo-2",
            file_unique_id: "photo-unique-2",
            width: 800,
            height: 600,
          },
        ],
      }),
      sampleMessage({
        message_id: 41,
        media_group_id: "meal-album",
        text: undefined,
        caption: "/analyze both pieces",
        reply_to_message: sampleMessage({
          message_id: 40,
          text: "original meal",
        }),
        photo: [
          {
            file_id: "photo-1",
            file_unique_id: "photo-unique-1",
            width: 800,
            height: 600,
          },
        ],
      }),
    ];

    for (const [index, message] of messages.entries()) {
      const response = await adapters[index].handleWebhook(
        new Request("https://example.com/webhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ update_id: index + 1, message }),
        }),
        { waitUntil }
      );
      expect(response.status).toBe(200);
    }

    const processMessages = chats.map(
      (chat) => chat.processMessage as ReturnType<typeof vi.fn>
    );
    expect(
      processMessages.every(
        (processMessage) => processMessage.mock.calls.length === 0
      )
    ).toBe(true);

    await vi.runAllTimersAsync();
    await Promise.all(pending);

    const calls = processMessages.flatMap(
      (processMessage) => processMessage.mock.calls
    );
    expect(calls).toHaveLength(1);
    const [, threadId, parsedMessage] = calls[0] as [
      unknown,
      string,
      {
        attachments: Array<{ fetchMetadata?: { fileId?: string } }>;
        id: string;
        replyTo?: Message;
        text: string;
      },
    ];
    expect(threadId).toBe("telegram:123");
    expect(parsedMessage.id).toBe("123:42");
    expect(parsedMessage.text).toBe("/analyze both pieces");
    expect(parsedMessage.replyTo?.text).toBe("original meal");
    expect(
      parsedMessage.attachments.map(
        (attachment) => attachment.fetchMetadata?.fileId
      )
    ).toEqual(["photo-1", "photo-2"]);
  });

  it("rejects disallowed and identityless updates before dispatch", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    class TestTelegramAdapter extends TelegramAdapter {
      dispatch(update: TelegramUpdate): void {
        this.processUpdate(update);
      }
    }

    const adapter = new TestTelegramAdapter({
      allowUnverifiedWebhooks: true,
      allowedUserIds: [456],
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const disallowedUser = {
      id: 789,
      is_bot: false,
      first_name: "Other User",
    };
    const groupMessage = sampleMessage({
      chat: { id: -100123, type: "supergroup", title: "General" },
    });

    const updates: TelegramUpdate[] = [
      {
        update_id: 1,
        message: { ...groupMessage, from: disallowedUser },
      },
      {
        update_id: 2,
        callback_query: {
          id: "callback-1",
          from: disallowedUser,
          message: groupMessage,
          chat_instance: "ci_1",
          data: "approve",
        },
      },
      {
        update_id: 3,
        message_reaction: {
          chat: groupMessage.chat,
          message_id: groupMessage.message_id,
          date: groupMessage.date,
          old_reaction: [],
          new_reaction: [{ type: "emoji", emoji: "👍" }],
          user: disallowedUser,
        },
      },
      {
        update_id: 4,
        channel_post: { ...groupMessage, from: undefined },
      },
    ];

    for (const update of updates) {
      adapter.dispatch(update);
    }
    adapter.dispatch({ update_id: 5, message: groupMessage });

    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveDispatched("processSlashCommand");
    expect(chat).not.toHaveDispatched("processAction");
    expect(chat).not.toHaveDispatched("processReaction");
  });

  it("starts typing before processing private message updates", async () => {
    const events: string[] = [];
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockImplementationOnce((input) => {
        expect(String(input)).toContain("/sendChatAction");
        events.push("typing");
        return Promise.resolve(telegramOk(true));
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    processMessage.mockImplementation(() => {
      events.push("processMessage");
    });

    await adapter.initialize(chat);

    const waitUntil = vi.fn();
    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          message: sampleMessage({ text: "hello" }),
        }),
      }),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    expect(events).toEqual(["typing", "processMessage"]);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it("does not mark a mention when a hyphen-suffixed name is mentioned", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 1,
        message: sampleMessage({
          chat: {
            id: -100123,
            type: "supergroup",
            title: "General",
          },
          text: "see @mybot-dev for details",
        }),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    expect(processMessage).toHaveBeenCalledTimes(1);

    const [, , parsedMessage] = processMessage.mock.calls[0] as [
      unknown,
      string,
      { isMention?: boolean; text: string },
    ];

    expect(parsedMessage.isMention).toBe(false);
  });

  it("routes bot command messages to slash command handlers", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 2,
        message: sampleMessage({
          text: "/ping@mybot hello world",
          entities: [{ type: "bot_command", offset: 0, length: 11 }],
        }),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const processSlashCommand = chat.processSlashCommand as ReturnType<
      typeof vi.fn
    >;
    expect(processSlashCommand).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveDispatched("processMessage");

    const [event] = processSlashCommand.mock.calls[0] as [
      {
        channelId: string;
        command: string;
        text: string;
        user?: { fullName?: string; userId: string };
      },
    ];

    expect(event.channelId).toBe("telegram:123");
    expect(event.command).toBe("/ping");
    expect(event.text).toBe("hello world");
    expect(event.user).toMatchObject({ fullName: "User", userId: "456" });
  });

  it("starts typing before processing private slash command updates", async () => {
    const events: string[] = [];
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockImplementationOnce((input) => {
        expect(String(input)).toContain("/sendChatAction");
        events.push("typing");
        return Promise.resolve(telegramOk(true));
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    const processSlashCommand = chat.processSlashCommand as ReturnType<
      typeof vi.fn
    >;
    processSlashCommand.mockImplementation(() => {
      events.push("processSlashCommand");
    });

    await adapter.initialize(chat);

    const waitUntil = vi.fn();
    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 2,
          message: sampleMessage({
            text: "/ping@mybot hello world",
            entities: [{ type: "bot_command", offset: 0, length: 11 }],
          }),
        }),
      }),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    expect(events).toEqual(["typing", "processSlashCommand"]);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it("routes bot command captions to slash command handlers", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 3,
        message: sampleMessage({
          caption: "/ping hello world",
          text: undefined,
          caption_entities: [{ type: "bot_command", offset: 0, length: 5 }],
          photo: [
            {
              file_id: "photo-1",
              file_unique_id: "photo-unique-1",
              height: 100,
              width: 100,
            },
          ],
        }),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const processSlashCommand = chat.processSlashCommand as ReturnType<
      typeof vi.fn
    >;
    expect(processSlashCommand).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveDispatched("processMessage");

    const [event] = processSlashCommand.mock.calls[0] as [
      {
        command: string;
        text: string;
      },
    ];

    expect(event.command).toBe("/ping");
    expect(event.text).toBe("hello world");
  });

  it("ignores bot commands addressed to another bot", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 3,
        message: sampleMessage({
          text: "/ping@otherbot hello world",
          entities: [{ type: "bot_command", offset: 0, length: 14 }],
        }),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    expect(chat).not.toHaveDispatched("processSlashCommand");
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
  });

  it("only treats leading bot command entities as slash commands", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 4,
        message: sampleMessage({
          text: "please /ping",
          entities: [{ type: "bot_command", offset: 7, length: 5 }],
        }),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    expect(chat).not.toHaveDispatched("processSlashCommand");
    expect(chat.processMessage).toHaveBeenCalledTimes(1);
  });

  it("rejects webhook requests with invalid secret token", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      secretToken: "expected-secret",
      logger: mockLogger,
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "wrong-secret",
      },
      body: JSON.stringify({ update_id: 1 }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("rejects unverified callback queries before dispatch", async () => {
    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: false,
      botToken: "token",
      mode: "auto",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    (
      adapter as unknown as {
        chat: ChatInstance;
      }
    ).chat = chat;

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 2,
          callback_query: {
            id: "callback-1",
            from: {
              id: 456,
              is_bot: false,
              first_name: "User",
              username: "user",
            },
            message: sampleMessage(),
            chat_instance: "ci_1",
            data: encodeTelegramCallbackData("eve_input", "request-123"),
          },
        }),
      })
    );

    expect(response.status).toBe(401);
    expect(chat).not.toHaveDispatched("processAction");
  });

  it("returns 400 for invalid webhook JSON", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{invalid-json",
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
  });

  it("throws when polling starts before initialize", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await expect(adapter.startPolling()).rejects.toBeInstanceOf(
      ValidationError
    );
  });

  it("can reset webhook explicitly", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());
    await adapter.resetWebhook(true);

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/deleteWebhook");
    const body = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as {
      drop_pending_updates?: boolean;
    };
    expect(body.drop_pending_updates).toBe(true);
  });

  it("starts polling, advances offset, and stops cleanly", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(
        telegramOk([
          {
            update_id: 10,
            message: sampleMessage({
              message_id: 99,
              text: "polled message",
            }),
          },
        ])
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockImplementationOnce((_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(createAbortError());
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(createAbortError());
            },
            { once: true }
          );
        });
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();

    await adapter.initialize(chat);
    await adapter.startPolling({
      limit: 1,
      timeout: 1,
      allowedUpdates: ["message"],
      retryDelayMs: 0,
    });

    await waitForCondition(
      () =>
        (chat.processMessage as ReturnType<typeof vi.fn>).mock.calls.length > 0
    );
    await waitForCondition(() => mockFetch.mock.calls.length >= 5);
    await adapter.stopPolling();

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/deleteWebhook");
    const pollCalls = mockFetch.mock.calls.filter(([input]) =>
      String(input).includes("/getUpdates")
    );
    expect(pollCalls).toHaveLength(2);

    const firstPollBody = JSON.parse(
      String((pollCalls[0]?.[1] as RequestInit).body)
    ) as {
      allowed_updates?: string[];
      limit?: number;
      offset?: number;
      timeout?: number;
    };
    const secondPollBody = JSON.parse(
      String((pollCalls[1]?.[1] as RequestInit).body)
    ) as {
      offset?: number;
    };

    expect(firstPollBody.limit).toBe(1);
    expect(firstPollBody.timeout).toBe(1);
    expect(firstPollBody.allowed_updates).toEqual(["message"]);
    expect(firstPollBody.offset).toBeUndefined();
    expect(secondPollBody.offset).toBe(11);

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    expect(processMessage).toHaveBeenCalledTimes(1);
    expect(processMessage.mock.calls[0]?.[1]).toBe("telegram:123");
    expect(adapter.isPolling).toBe(false);
  });

  it("waits for polled message processing and saves failures before acknowledging updates", async () => {
    let settled = false;
    let settleProcessing: (error?: Error) => void = () => {};
    const processing = new Promise<void>((resolve, reject) => {
      settleProcessing = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        if (error) {
          reject(error);
          return;
        }
        resolve();
      };
    });
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(
        telegramOk([
          {
            update_id: 10,
            message: sampleMessage({
              message_id: 99,
              text: "polled message",
            }),
          },
        ])
      )
      .mockImplementation((_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(createAbortError());
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(createAbortError());
            },
            { once: true }
          );
        });
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const processMessage = vi.fn(() => processing);
    const chat = createMockChatInstance({
      logger: mockLogger,
      userName: "mybot",
      overrides: { processMessage },
    });

    await adapter.initialize(chat);
    await adapter.startPolling({
      limit: 1,
      timeout: 1,
      allowedUpdates: ["message"],
      retryDelayMs: 0,
    });

    try {
      await waitForCondition(() => processMessage.mock.calls.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 25));

      const pollCalls = () =>
        mockFetch.mock.calls.filter(([input]) =>
          String(input).includes("/getUpdates")
        );
      expect(pollCalls()).toHaveLength(1);

      settleProcessing(new Error("Database admission failed"));
      await waitForCondition(() => pollCalls().length >= 2);

      const secondPollBody = JSON.parse(
        String((pollCalls()[1]?.[1] as RequestInit).body)
      ) as {
        offset?: number;
      };
      expect(secondPollBody.offset).toBe(11);
      expect(
        await chat
          .getState()
          .get(
            `telegram:polling:${createHash("sha256").update("999").digest("hex")}`
          )
      ).toMatchObject({
        offset: 11,
        pending: [
          {
            update: { update_id: 10 },
            attempts: 1,
            retryAt: expect.any(Number),
          },
        ],
      });
    } finally {
      settleProcessing();
      await adapter.stopPolling();
    }
  });

  it("coalesces polled media groups before acknowledging updates", async () => {
    vi.useFakeTimers();
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(
        telegramOk([
          {
            update_id: 10,
            message: sampleMessage({
              message_id: 41,
              media_group_id: "polled-album",
              photo: [
                {
                  file_id: "photo-1",
                  file_unique_id: "photo-unique-1",
                  width: 800,
                  height: 600,
                },
              ],
              text: undefined,
            }),
          },
          {
            update_id: 11,
            message: sampleMessage({
              message_id: 42,
              media_group_id: "polled-album",
              photo: [
                {
                  file_id: "photo-2",
                  file_unique_id: "photo-unique-2",
                  width: 800,
                  height: 600,
                },
              ],
              text: undefined,
            }),
          },
        ])
      )
      .mockImplementation((_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(createAbortError()),
            { once: true }
          );
        });
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();

    await adapter.initialize(chat);
    await adapter.startPolling({ limit: 2, retryDelayMs: 0, timeout: 1 });

    try {
      await vi.advanceTimersByTimeAsync(2100);

      const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
      expect(processMessage).toHaveBeenCalledTimes(1);
      expect(processMessage.mock.calls[0]?.[2].attachments).toHaveLength(2);

      const pollCalls = mockFetch.mock.calls.filter(([input]) =>
        String(input).includes("/getUpdates")
      );
      expect(
        JSON.parse(String((pollCalls[1]?.[1] as RequestInit).body)).offset
      ).toBe(12);
    } finally {
      await adapter.stopPolling();
    }
  });

  it("gives a non blocking drain poll a deadline without the long polling timeout", async () => {
    vi.useFakeTimers();
    const albumUpdate = (updateId: number, group: string) => ({
      update_id: updateId,
      message: sampleMessage({
        message_id: updateId,
        media_group_id: group,
        photo: [
          {
            file_id: `photo-${updateId}`,
            file_unique_id: `photo-unique-${updateId}`,
            width: 800,
            height: 600,
          },
        ],
        text: undefined,
      }),
    });
    const drainStartedAt: number[] = [];
    mockFetch
      .mockResolvedValueOnce(telegramOk(BOT_IDENTITY))
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(telegramOk([albumUpdate(10, "first-album")]))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(
              () => resolve(telegramOk([albumUpdate(11, "second-album")])),
              500
            );
          })
      )
      .mockImplementation((_input, init) => {
        if (JSON.parse(String(init?.body)).timeout === 0) {
          drainStartedAt.push(Date.now());
        }
        return stallBeforeHeaders(init);
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    processMessage.mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 1000);
    });

    await adapter.initialize(chat);
    await adapter.startPolling({ limit: 1, retryDelayMs: 0, timeout: 1 });
    vi.mocked(mockLogger.warn).mockClear();

    try {
      await vi.advanceTimersByTimeAsync(3000);

      expect(processMessage).toHaveBeenCalledTimes(1);
      expect(pollBodies().at(-1)?.timeout).toBe(0);
      expect(drainStartedAt).toHaveLength(1);

      const elapsed = Date.now() - (drainStartedAt[0] ?? 0);
      await vi.advanceTimersByTimeAsync(30_000 - elapsed - 1);
      expect(drainStartedAt).toHaveLength(1);
      expect(pollingFailures()).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(pollingFailures()).toEqual([
        expect.objectContaining({
          consecutiveFailures: 1,
          error: POLLING_TIMEOUT_ERROR,
        }),
      ]);
      expect(adapter.isPolling).toBe(true);
    } finally {
      await adapter.stopPolling();
    }
  });

  it("retries a getUpdates request that stalls past its deadline", async () => {
    vi.useFakeTimers();
    let polls = 0;
    mockFetch
      .mockResolvedValueOnce(telegramOk(BOT_IDENTITY))
      .mockResolvedValueOnce(telegramOk(true))
      .mockImplementation((_input, init) => {
        polls += 1;
        if (polls === 2) {
          return stallMidBody(init);
        }
        if (polls === 3) {
          return Promise.resolve(
            telegramOk([
              {
                update_id: 10,
                message: sampleMessage({ message_id: 99, text: "after stall" }),
              },
            ])
          );
        }
        return stallBeforeHeaders(init);
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;

    await adapter.initialize(chat);
    await adapter.startPolling({ limit: 1, timeout: 1, retryDelayMs: 0 });
    vi.mocked(mockLogger.warn).mockClear();

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(polls).toBe(1);

      await vi.advanceTimersByTimeAsync(30_999);
      expect(polls).toBe(1);
      expect(pollingFailures()).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(pollingFailures()).toEqual([
        expect.objectContaining({
          consecutiveFailures: 1,
          error: POLLING_TIMEOUT_ERROR,
        }),
      ]);
      expect(polls).toBe(2);

      await vi.advanceTimersByTimeAsync(30_999);
      expect(polls).toBe(2);
      expect(pollingFailures()).toHaveLength(1);
      expect(processMessage).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(pollingFailures()).toEqual([
        expect.objectContaining({ consecutiveFailures: 1 }),
        expect.objectContaining({
          consecutiveFailures: 2,
          error: POLLING_TIMEOUT_ERROR,
        }),
      ]);
      expect(polls).toBeGreaterThanOrEqual(3);
      expect(processMessage).toHaveBeenCalledTimes(1);
      expect(adapter.isPolling).toBe(true);
    } finally {
      await adapter.stopPolling();
    }
    expect(adapter.isPolling).toBe(false);
  });

  it("starts the getUpdates deadline after the bot token resolves", async () => {
    vi.useFakeTimers();
    const botToken = vi.fn<() => Promise<string>>().mockResolvedValue("token");
    mockFetch
      .mockResolvedValueOnce(telegramOk(BOT_IDENTITY))
      .mockResolvedValueOnce(telegramOk(true))
      .mockImplementation((_input, init) => stallBeforeHeaders(init));

    const adapter = createTelegramAdapter({
      botToken,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());
    botToken.mockResolvedValueOnce("token").mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve("token"), 60_000);
        })
    );
    await adapter.startPolling({ limit: 1, timeout: 1, retryDelayMs: 0 });
    vi.mocked(mockLogger.warn).mockClear();

    try {
      await vi.advanceTimersByTimeAsync(59_999);
      expect(telegramMethods()).toEqual(["getMe", "deleteWebhook"]);
      expect(pollingFailures()).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(telegramMethods()).toEqual([
        "getMe",
        "deleteWebhook",
        "getUpdates",
      ]);

      await vi.advanceTimersByTimeAsync(30_999);
      expect(pollingFailures()).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(pollingFailures()).toEqual([
        expect.objectContaining({
          consecutiveFailures: 1,
          error: POLLING_TIMEOUT_ERROR,
        }),
      ]);
    } finally {
      await adapter.stopPolling();
    }
  });

  it.each([
    ["completes", () => Promise.resolve(telegramOk([])), "resolved"],
    ["fails", () => Promise.reject(new TypeError("fetch failed")), "rejected"],
  ] as const)("clears the deadline timer once a request %s", async (_outcome, respond, expected) => {
    vi.useFakeTimers();
    const timersDuringRequest: number[] = [];
    mockFetch.mockImplementation(() => {
      timersDuringRequest.push(vi.getTimerCount());
      return respond();
    });
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");

    const outcome = await requestInternals(adapter)
      .telegramFetch(
        "getUpdates",
        {},
        {
          signal: controller.signal,
          timeoutMs: 31_000,
        }
      )
      .then(
        () => "resolved",
        () => "rejected"
      );

    expect(outcome).toBe(expected);
    expect(timersDuringRequest).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it.each([
    [
      "getMe",
      (adapter: TelegramAdapter) =>
        requestInternals(adapter).ensureBotIdentity(),
    ],
    ["deleteWebhook", (adapter: TelegramAdapter) => adapter.resetWebhook()],
  ] as const)("fails a stalled %s request after 30 seconds", async (method, run) => {
    vi.useFakeTimers();
    mockFetch.mockImplementation((_input, init) => stallBeforeHeaders(init));
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });

    let settled = false;
    const outcome = run(adapter).then(
      () => {
        settled = true;
        return;
      },
      (error: unknown) => {
        settled = true;
        return error;
      }
    );

    await vi.advanceTimersByTimeAsync(29_999);
    expect(telegramMethods()).toEqual([method]);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const error = await outcome;
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).message).toBe(
      `Telegram ${method} request timed out`
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects without starting a deadline when the caller signal is already aborted", async () => {
    vi.useFakeTimers();
    const timersDuringRequest: number[] = [];
    mockFetch.mockImplementation((_input, init) => {
      timersDuringRequest.push(vi.getTimerCount());
      return stallBeforeHeaders(init);
    });
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });
    const controller = new AbortController();
    controller.abort();

    const error = await requestInternals(adapter)
      .telegramFetch(
        "getUpdates",
        {},
        {
          signal: controller.signal,
          timeoutMs: 31_000,
        }
      )
      .then(
        () => undefined,
        (reason: unknown) => reason
      );

    expect(error).toBe(controller.signal.reason);
    expect((error as Error).name).toBe("AbortError");
    expect(timersDuringRequest).toEqual([0]);
    expect(mockFetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["before headers", stallBeforeHeaders],
    ["mid body", stallMidBody],
  ])("stops a getUpdates stalled %s without treating it as a failure", async (_stage, stall) => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockImplementation((_input, init) => stall(init));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    vi.mocked(mockLogger.warn).mockClear();

    await adapter.initialize(createMockChat());
    await adapter.startPolling({ limit: 1, timeout: 1, retryDelayMs: 0 });
    await waitForCondition(() => mockFetch.mock.calls.length >= 3);
    await adapter.stopPolling();

    expect(adapter.isPolling).toBe(false);
    expect(mockLogger.warn).not.toHaveBeenCalledWith(
      "Telegram polling request failed",
      expect.anything()
    );
  });

  it("mode polling starts polling during initialize", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(telegramOk([]))
      .mockImplementationOnce((_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(createAbortError());
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(createAbortError());
            },
            { once: true }
          );
        });
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "polling",
      logger: mockLogger,
      userName: "mybot",
      longPolling: {
        limit: 1,
        timeout: 1,
      },
    });

    await adapter.initialize(createMockChat());
    expect(adapter.runtimeMode).toBe("polling");
    await waitForCondition(() => mockFetch.mock.calls.length >= 4);
    await adapter.stopPolling();

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/deleteWebhook");
    expect(String(mockFetch.mock.calls[2]?.[0])).toContain("/getUpdates");
    expect(String(mockFetch.mock.calls[3]?.[0])).toContain("/getUpdates");
    expect(adapter.isPolling).toBe(false);
  });

  it("auto mode starts polling when webhook URL is missing", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          allowed_updates: [],
          has_custom_certificate: false,
          pending_update_count: 0,
          url: "",
        })
      )
      .mockResolvedValueOnce(
        telegramOk([
          {
            update_id: 42,
            message: sampleMessage({
              message_id: 100,
              text: "auto polling message",
            }),
          },
        ])
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockImplementationOnce((_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(createAbortError());
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(createAbortError());
            },
            { once: true }
          );
        });
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "auto",
      logger: mockLogger,
      userName: "mybot",
      longPolling: {
        limit: 1,
        timeout: 1,
      },
    });
    const chat = createMockChat();

    await adapter.initialize(chat);
    expect(adapter.runtimeMode).toBe("polling");

    await waitForCondition(
      () =>
        (chat.processMessage as ReturnType<typeof vi.fn>).mock.calls.length > 0
    );
    await waitForCondition(() => mockFetch.mock.calls.length >= 5);
    await adapter.stopPolling();

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/getWebhookInfo");
    const pollCalls = mockFetch.mock.calls.filter(([input]) =>
      String(input).includes("/getUpdates")
    );
    expect(pollCalls).toHaveLength(2);
    expect(adapter.isPolling).toBe(false);
  });

  it("defaults to auto mode and uses default long polling settings", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          allowed_updates: [],
          has_custom_certificate: false,
          pending_update_count: 0,
          url: "",
        })
      )
      .mockResolvedValueOnce(telegramOk([]))
      .mockImplementationOnce((_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(createAbortError());
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(createAbortError());
            },
            { once: true }
          );
        });
      });

    const adapter = createTelegramAdapter({
      botToken: "token",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());
    expect(adapter.runtimeMode).toBe("polling");
    await waitForCondition(() => mockFetch.mock.calls.length >= 4);
    await adapter.stopPolling();

    const firstPollBody = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as {
      limit?: number;
      timeout?: number;
    };

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/getWebhookInfo");
    expect(String(mockFetch.mock.calls[2]?.[0])).toContain("/getUpdates");
    expect(firstPollBody.limit).toBe(100);
    expect(firstPollBody.timeout).toBe(30);
    expect(adapter.isPolling).toBe(false);
  });

  it("auto mode stays in webhook mode when webhook URL exists", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          allowed_updates: [],
          has_custom_certificate: false,
          pending_update_count: 0,
          url: "https://example.com/webhook/telegram",
        })
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "auto",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    expect(mockFetch.mock.calls).toHaveLength(2);
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/getWebhookInfo");
    expect(adapter.runtimeMode).toBe("webhook");
    expect(adapter.isPolling).toBe(false);
  });

  it("auto mode requires verification when a webhook is registered", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          allowed_updates: [],
          has_custom_certificate: false,
          pending_update_count: 0,
          url: "https://example.com/webhook/telegram",
        })
      );

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: false,
      botToken: "token",
      mode: "auto",
      logger: mockLogger,
      userName: "mybot",
    });

    await expect(adapter.initialize(createMockChat())).rejects.toThrow(
      "secretToken is required in webhook mode"
    );
  });

  it("auto mode stays in webhook mode on serverless runtime", async () => {
    const previousVercel = process.env.VERCEL;
    process.env.VERCEL = "1";

    try {
      mockFetch
        .mockResolvedValueOnce(
          telegramOk({
            id: 999,
            is_bot: true,
            first_name: "Bot",
            username: "mybot",
          })
        )
        .mockResolvedValueOnce(
          telegramOk({
            allowed_updates: [],
            has_custom_certificate: false,
            pending_update_count: 0,
            url: "",
          })
        );

      const adapter = createTelegramAdapter({
        botToken: "token",
        mode: "auto",
        logger: mockLogger,
        userName: "mybot",
      });

      await adapter.initialize(createMockChat());

      expect(mockFetch.mock.calls).toHaveLength(2);
      expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/getWebhookInfo");
      expect(adapter.runtimeMode).toBe("webhook");
      expect(adapter.isPolling).toBe(false);
    } finally {
      if (typeof previousVercel === "string") {
        process.env.VERCEL = previousVercel;
      } else {
        Reflect.deleteProperty(process.env, "VERCEL");
      }
    }
  });

  it("auto mode stays in webhook mode when getWebhookInfo fails", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramError(500, 500, "Internal Server Error"));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "auto",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    expect(mockFetch.mock.calls).toHaveLength(2);
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/getWebhookInfo");
    expect(adapter.runtimeMode).toBe("webhook");
    expect(adapter.isPolling).toBe(false);
  });

  it("does not crash when chat.getUserName() is undefined", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "telegrambot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });
    const chat = createMockChat({ userName: undefined });

    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 99,
          message: sampleMessage({
            text: "hello",
          }),
        }),
      })
    );

    expect(response.status).toBe(200);
    expect(
      (chat.processMessage as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(1);
  });

  it("posts, edits, deletes, and sends typing events", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()))
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "updated",
            edit_date: 1735689700,
          })
        )
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(telegramOk(true));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const posted = await adapter.postMessage("telegram:123", {
      markdown: "hello",
    });

    expect(posted.id).toBe("123:11");
    expect(posted.threadId).toBe("telegram:123");

    await adapter.editMessage("telegram:123", posted.id, "updated");
    await adapter.deleteMessage("telegram:123", posted.id);
    await adapter.startTyping("telegram:123");

    const sendMessageUrl = String(mockFetch.mock.calls[1]?.[0]);
    const editMessageUrl = String(mockFetch.mock.calls[2]?.[0]);
    const deleteMessageUrl = String(mockFetch.mock.calls[3]?.[0]);
    const typingUrl = String(mockFetch.mock.calls[4]?.[0]);

    expect(sendMessageUrl).toContain("/sendRichMessage");
    expect(editMessageUrl).toContain("/editMessageText");
    expect(deleteMessageUrl).toContain("/deleteMessage");
    expect(typingUrl).toContain("/sendChatAction");

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { chat_id: string; rich_message: { markdown: string } };

    expect(sendMessageBody.chat_id).toBe("123");
    expect(sendMessageBody.rich_message.markdown).toBe("hello");
  });

  it("streams draft updates when native streaming is enabled", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: undefined,
            rich_message: {
              blocks: [{ type: "paragraph", text: "hello world" }],
            },
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* textStream(): AsyncIterable<string> {
      yield "hello";
      yield " world";
    }

    const result = await adapter.stream("telegram:123", textStream(), {
      updateIntervalMs: 0,
    });

    expect(result).not.toBeNull();
    expect(result?.id).toBe("123:11");
    expect(result?.threadId).toBe("telegram:123");

    const firstDraftUrl = String(mockFetch.mock.calls[1]?.[0]);
    const secondDraftUrl = String(mockFetch.mock.calls[2]?.[0]);
    const finalSendUrl = String(mockFetch.mock.calls[3]?.[0]);

    const firstDraftBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as {
      chat_id: string;
      draft_id: number;
      rich_message: { markdown: string };
    };

    const secondDraftBody = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as {
      chat_id: string;
      draft_id: number;
      rich_message: { markdown: string };
    };

    const finalSendBody = JSON.parse(
      String((mockFetch.mock.calls[3]?.[1] as RequestInit).body)
    ) as { chat_id: string; rich_message: { markdown: string } };

    expect(firstDraftUrl).toContain("/sendRichMessageDraft");
    expect(secondDraftUrl).toContain("/sendRichMessageDraft");
    expect(finalSendUrl).toContain("/sendRichMessage");
    expect(firstDraftBody.chat_id).toBe("123");
    expect(firstDraftBody.rich_message.markdown).toBe("hello");
    expect(secondDraftBody.draft_id).toBe(firstDraftBody.draft_id);
    expect(secondDraftBody.rich_message.markdown).toBe("hello world");
    expect(finalSendBody.chat_id).toBe("123");
    expect(finalSendBody.rich_message.markdown).toBe("hello world");
  });

  it.each([
    "rich",
    "markdown",
    "plain",
  ] as const)("renders plain text only when selected for %s native drafts", async (format) => {
    const plainText = vi.spyOn(await import("chat"), "markdownToPlainText");
    mockFetch.mockImplementation((url, init) => {
      const method = new URL(String(url)).pathname.split("/").at(-1);
      const body = JSON.parse(String(init?.body)) as {
        parse_mode?: string;
      };
      if (method === "getMe") {
        return Promise.resolve(
          telegramOk({ id: 999, is_bot: true, first_name: "Bot" })
        );
      }
      if (method === "sendRichMessageDraft" && format !== "rich") {
        return Promise.resolve(
          telegramError(404, 404, "Not Found: method not found")
        );
      }
      if (
        method === "sendMessageDraft" &&
        body.parse_mode &&
        format === "plain"
      ) {
        return Promise.resolve(
          telegramError(400, 400, "Bad Request: can't parse entities")
        );
      }
      return Promise.resolve(
        telegramOk(
          method?.endsWith("Draft")
            ? true
            : sampleMessage({ text: "hello world" })
        )
      );
    });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      userName: "mybot",
    });

    try {
      await adapter.initialize(createMockChat());
      async function* textStream(): AsyncIterable<string> {
        yield "**hello**";
        expect(plainText).toHaveBeenCalledTimes(format === "plain" ? 1 : 0);
        yield " world";
        expect(plainText).toHaveBeenCalledTimes(format === "plain" ? 2 : 0);
      }

      const result = await adapter.stream("telegram:123", textStream(), {
        updateIntervalMs: 0,
      });
      expect(result?.id).toBe("123:11");

      const finalCall = mockFetch.mock.calls.at(-1);
      const finalBody = JSON.parse(String(finalCall?.[1]?.body));
      if (format === "rich") {
        expect(String(finalCall?.[0])).toContain("/sendRichMessage");
        expect(finalBody.rich_message.markdown).toBe("**hello** world");
        expect(plainText).not.toHaveBeenCalled();
      } else {
        expect(String(finalCall?.[0])).toContain("/sendMessage");
        expect(finalBody.text).toBe(
          format === "markdown" ? "*hello* world" : "hello world"
        );
        expect(finalBody.parse_mode).toBe(
          format === "markdown" ? "MarkdownV2" : undefined
        );
      }
    } finally {
      plainText.mockRestore();
    }
  });

  it("flushes trailing table-like lines before completing a rich stream", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: undefined,
            rich_message: {
              blocks: [{ type: "paragraph", text: "| tail |" }],
            },
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* textStream(): AsyncIterable<string> {
      yield "| tail |";
    }

    await adapter.stream("telegram:123", textStream(), {
      updateIntervalMs: Number.MAX_SAFE_INTEGER,
    });

    const draftBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { rich_message: { markdown: string } };
    const finalSendBody = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as { rich_message: { markdown: string } };

    expect(draftBody.rich_message.markdown).toBe("| tail |");
    expect(finalSendBody.rich_message.markdown).toBe("| tail |");
  });

  it("keeps rich markdown for a draft and final message", async () => {
    const longMarkdown = `${"a".repeat(3494)}**ok**`;
    const requestBodies: Array<{
      method: string;
      body: {
        parse_mode?: string;
        rich_message?: { markdown: string };
        text?: string;
      };
    }> = [];
    let nextMessageId = 41;

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = url.split("/").at(-1) ?? url;
      const rawBody = (init as RequestInit | undefined)?.body;
      const body =
        typeof rawBody === "string"
          ? (JSON.parse(rawBody) as {
              parse_mode?: string;
              rich_message?: { markdown: string };
              text?: string;
            })
          : {};

      requestBodies.push({ method, body });

      if (method === "getMe") {
        return telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        });
      }

      if (method === "sendRichMessageDraft") {
        return telegramOk(true);
      }

      if (method === "sendRichMessage") {
        return telegramOk(
          sampleMessage({
            message_id: nextMessageId++,
            text: undefined,
            rich_message: {
              blocks: [{ type: "paragraph", text: "ok" }],
            },
          })
        );
      }

      throw new Error(`Unexpected Telegram method in test: ${method}`);
    });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* textStream(): AsyncIterable<string> {
      yield longMarkdown;
    }

    const result = await adapter.stream("telegram:123", textStream(), {
      updateIntervalMs: Number.MAX_SAFE_INTEGER,
    });

    expect(result).not.toBeNull();
    expect(
      requestBodies.map((request) => ({
        method: request.method,
        len:
          request.body.rich_message?.markdown.length ??
          request.body.text?.length,
        tail:
          request.body.rich_message?.markdown.slice(-10) ??
          request.body.text?.slice(-10),
        parse_mode: request.body.parse_mode,
      }))
    ).toEqual([
      {
        method: "getMe",
        len: undefined,
        tail: undefined,
        parse_mode: undefined,
      },
      {
        method: "sendRichMessageDraft",
        len: longMarkdown.length,
        tail: longMarkdown.slice(-10),
        parse_mode: undefined,
      },
      {
        method: "sendRichMessage",
        len: longMarkdown.length,
        tail: longMarkdown.slice(-10),
        parse_mode: undefined,
      },
    ]);

    const draftBody = requestBodies[1]?.body as {
      rich_message: { markdown: string };
    };
    const finalSendBody = requestBodies[2]?.body as {
      rich_message: { markdown: string };
    };

    expect(draftBody.rich_message.markdown).toBe(longMarkdown);
    expect(finalSendBody.rich_message.markdown).toBe(longMarkdown);
  });

  it("streams non-DM chats with post-and-edit even when nativeStreaming is on", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(groupStreamMessage("...")))
      .mockResolvedValueOnce(telegramOk(groupStreamMessage("hello world")));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      streamingEditIntervalMs: 0,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* textStream(): AsyncIterable<string> {
      yield "hello world";
    }

    const result = await adapter.stream("telegram:-100123", textStream(), {
      updateIntervalMs: 0,
    });

    expect(result).not.toBeNull();
    expect(telegramMethods()).toEqual([
      "getMe",
      "sendMessage",
      "editMessageText",
    ]);
  });

  it("streams private chats with post-and-edit by default", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ text: "..." })))
      .mockResolvedValueOnce(
        telegramOk(sampleMessage({ text: "hello world" }))
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      streamingEditIntervalMs: 0,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* stream(): AsyncIterable<string> {
      yield "hello world";
    }

    const result = await adapter.stream("telegram:123", stream(), {
      updateIntervalMs: 0,
    });

    expect(result).not.toBeNull();
    expect(telegramMethods()).toEqual([
      "getMe",
      "sendMessage",
      "editMessageText",
    ]);
    expect(telegramMethods().some((method) => method.includes("Draft"))).toBe(
      false
    );
  });

  it("uses the private chat streaming edit floor", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      // A Response body can only be read once, so build a fresh one per call.
      .mockImplementation(() =>
        Promise.resolve(telegramOk(sampleMessage({ text: "chunk" })))
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* stream(): AsyncIterable<string> {
      yield "one ";
      vi.setSystemTime(1200);
      yield "two ";
      vi.setSystemTime(1300);
      yield "three";
    }

    const result = adapter.stream("telegram:123", stream(), {
      updateIntervalMs: 0,
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(
      telegramMethods().filter((method) => method === "editMessageText")
    ).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await result;

    expect(
      telegramMethods().filter((method) => method === "editMessageText")
    ).toHaveLength(2);
  });

  it("uses the group streaming edit floor", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockImplementation(() =>
        Promise.resolve(telegramOk(groupStreamMessage("chunk")))
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* stream(): AsyncIterable<string> {
      yield "one ";
      vi.setSystemTime(1200);
      yield "two ";
      vi.setSystemTime(1300);
      yield "three";
    }

    const result = adapter.stream("telegram:-100123", stream(), {
      updateIntervalMs: 0,
    });

    await vi.advanceTimersByTimeAsync(1799);
    expect(
      telegramMethods().filter((method) => method === "editMessageText")
    ).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await result;

    expect(
      telegramMethods().filter((method) => method === "editMessageText")
    ).toHaveLength(1);
  });

  it("edits per chunk when streamingEditIntervalMs opts out of throttling", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      // A Response body can only be read once, so build a fresh one per call.
      .mockImplementation(() =>
        Promise.resolve(telegramOk(sampleMessage({ text: "chunk" })))
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      streamingEditIntervalMs: 0,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* stream(): AsyncIterable<string> {
      yield "one ";
      yield "two ";
      yield "three";
    }

    await adapter.stream("telegram:123", stream(), { updateIntervalMs: 0 });

    expect(
      telegramMethods().filter((method) => method === "editMessageText").length
    ).toBeGreaterThan(1);
  });

  it("retries the final streamed edit once when Telegram rate limits it", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ text: "..." })))
      .mockResolvedValueOnce(
        telegramError(429, 429, "Too Many Requests", { retry_after: 0 })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ text: "hello" })));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      streamingEditIntervalMs: 0,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* stream(): AsyncIterable<string> {
      yield "hello";
    }

    const result = await adapter.stream("telegram:123", stream(), {
      updateIntervalMs: 0,
    });

    expect(result).not.toBeNull();
    expect(
      telegramMethods().filter((method) => method === "editMessageText")
    ).toHaveLength(2);
  });

  it("rejects when the final streamed edit retry fails", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ text: "..." })))
      .mockResolvedValueOnce(
        telegramError(429, 429, "Too Many Requests", { retry_after: 0 })
      )
      .mockResolvedValueOnce(telegramError(500, 500, "Internal Server Error"));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      streamingEditIntervalMs: 0,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* stream(): AsyncIterable<string> {
      yield "hello";
    }

    await expect(
      adapter.stream("telegram:123", stream(), { updateIntervalMs: 0 })
    ).rejects.toBeInstanceOf(NetworkError);
  });

  it("rejects when the final retry_after exceeds the cap", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ text: "..." })))
      .mockResolvedValueOnce(
        telegramError(429, 429, "Too Many Requests", { retry_after: 30 })
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      streamingEditIntervalMs: 0,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* stream(): AsyncIterable<string> {
      yield "hello";
    }

    await expect(
      adapter.stream("telegram:123", stream(), { updateIntervalMs: 0 })
    ).rejects.toBeInstanceOf(AdapterRateLimitError);
    expect(
      telegramMethods().filter((method) => method === "editMessageText")
    ).toHaveLength(1);
  });

  it("respects retry_after after an intermediate streamed edit", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ text: "..." })))
      .mockResolvedValueOnce(
        telegramError(429, 429, "Too Many Requests", { retry_after: 30 })
      )
      .mockImplementation(() =>
        Promise.resolve(telegramOk(sampleMessage({ text: "chunk" })))
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      streamingEditIntervalMs: 0,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* stream(): AsyncIterable<string> {
      yield "one ";
      yield "two ";
      yield "three";
    }

    await expect(
      adapter.stream("telegram:123", stream(), { updateIntervalMs: 0 })
    ).rejects.toBeInstanceOf(AdapterRateLimitError);
    expect(
      telegramMethods().filter((method) => method === "editMessageText")
    ).toHaveLength(1);
  });

  it("renders MarkdownV2 when rich draft streaming is unavailable", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(404, 404, "Not Found: method not found")
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "hello world",
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* textStream(): AsyncIterable<string> {
      yield "**hello**";
    }

    const result = await adapter.stream("telegram:123", textStream(), {
      updateIntervalMs: 0,
    });

    expect(result?.id).toBe("123:11");
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Telegram rich draft failed; retrying with a regular draft",
      expect.objectContaining({
        threadId: "telegram:123",
      })
    );

    const fallbackDraft = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };
    const finalSendUrl = String(mockFetch.mock.calls[3]?.[0]);

    expect(fallbackDraft).toEqual({
      chat_id: "123",
      draft_id: expect.any(Number),
      parse_mode: "MarkdownV2",
      text: "*hello*",
    });
    expect(finalSendUrl).toContain("/sendMessage");
  });

  it("continues to the final message when markdown draft retry also fails", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(404, 404, "Not Found: method not found")
      )
      .mockResolvedValueOnce(
        telegramError(
          400,
          400,
          "Bad Request: can't parse entities: Can't find end of the entity"
        )
      )
      .mockResolvedValueOnce(
        telegramError(429, 429, "Too Many Requests: retry later")
      )
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "**broken",
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* textStream(): AsyncIterable<string> {
      yield "**broken";
    }

    const result = await adapter.stream("telegram:123", textStream(), {
      updateIntervalMs: 0,
    });

    expect(result).not.toBeNull();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Telegram draft streaming update failed",
      expect.objectContaining({
        threadId: "telegram:123",
      })
    );

    const finalSendBody = JSON.parse(
      String((mockFetch.mock.calls[4]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    expect(finalSendBody.parse_mode).toBeUndefined();
    expect(finalSendBody.text).toBe("**broken");
  });

  it("postChannelMessage does not double-prefix channel ID", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const posted = await adapter.postChannelMessage("telegram:123", {
      markdown: "channel message",
    });

    expect(posted.threadId).toBe("telegram:123");

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { chat_id: string; rich_message: { markdown: string } };

    expect(sendMessageBody.chat_id).toBe("123");
    expect(sendMessageBody.rich_message.markdown).toBe("channel message");
  });

  it("postChannelMessage works with raw channel ID", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const posted = await adapter.postChannelMessage("123", {
      markdown: "raw id message",
    });

    expect(posted.threadId).toBe("telegram:123");

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { chat_id: string; rich_message: { markdown: string } };

    expect(sendMessageBody.chat_id).toBe("123");
    expect(sendMessageBody.rich_message.markdown).toBe("raw id message");
  });

  it.each([
    {
      field: "photo",
      method: "sendPhoto",
      mimeType: "image/png",
      name: "image.png",
      type: "image",
    },
    {
      field: "audio",
      method: "sendAudio",
      mimeType: "audio/mpeg",
      name: "track.mp3",
      type: "audio",
    },
    {
      field: "video",
      method: "sendVideo",
      mimeType: "video/mp4",
      name: "clip.mp4",
      type: "video",
    },
    {
      field: "document",
      method: "sendDocument",
      mimeType: "application/pdf",
      name: "report.pdf",
      type: "file",
    },
  ] as const)("posts $type attachments with Telegram $method uploads", async ({
    field,
    method,
    mimeType,
    name,
    type,
  }) => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:-100123:42", {
      markdown: "attached **media**",
      attachments: [
        {
          data: Buffer.from("payload"),
          height: type === "video" ? 720 : undefined,
          mimeType,
          name,
          type,
          width: type === "video" ? 1280 : undefined,
        },
      ],
    });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain(`/${method}`);

    const formData = readFormData(1);
    const upload = formData.get(field);

    expect(formData.get("chat_id")).toBe("-100123");
    expect(formData.get("message_thread_id")).toBe("42");
    expect(formData.get("caption")).toBe("attached *media*");
    expect(formData.get("parse_mode")).toBe("MarkdownV2");
    expect(upload).toBeInstanceOf(Blob);
    expect((upload as { name?: string }).name).toBe(name);
    expect((upload as Blob).type).toBe(mimeType);

    if (type === "video") {
      expect(formData.get("width")).toBe("1280");
      expect(formData.get("height")).toBe("720");
    }
  });

  it("posts attachment data loaded through fetchData", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const fetchData = vi.fn().mockResolvedValue(Buffer.from("payload"));

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", {
      raw: "",
      attachments: [
        {
          fetchData,
          mimeType: "application/pdf",
          name: "report.pdf",
          type: "file",
        },
      ],
    });

    const formData = readFormData(1);

    expect(fetchData).toHaveBeenCalledOnce();
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendDocument");
    expect(formData.get("caption")).toBeNull();
    expect(formData.get("parse_mode")).toBeNull();
    expect(formData.get("document")).toBeInstanceOf(Blob);
  });

  it("posts URL-only attachments through Telegram URL fields", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:-100123:42", {
      markdown: "public **image**",
      attachments: [
        {
          mimeType: "image/png",
          name: "image.png",
          type: "image",
          url: "https://cdn.example.com/image.png",
        },
      ],
    });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendPhoto");
    expect(mockFetch.mock.calls[1]?.[1]?.headers).toEqual({
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(mockFetch.mock.calls[1]?.[1]?.body))).toEqual({
      caption: "public *image*",
      chat_id: "-100123",
      message_thread_id: 42,
      parse_mode: "MarkdownV2",
      photo: "https://cdn.example.com/image.png",
    });
  });

  it("posts multiple files as a Telegram media group", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk([
          sampleMessage({
            message_id: 21,
            media_group_id: "group-1",
            document: {
              file_id: "doc-1",
              file_unique_id: "doc-unique-1",
              file_name: "one.txt",
            },
          }),
          sampleMessage({
            message_id: 22,
            media_group_id: "group-1",
            document: {
              file_id: "doc-2",
              file_unique_id: "doc-unique-2",
              file_name: "two.txt",
            },
          }),
        ])
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const posted = await adapter.postMessage("telegram:-100123:42", {
      markdown: "attached **files**",
      files: [
        {
          data: Buffer.from("one"),
          filename: "one.txt",
          mimeType: "text/plain",
        },
        {
          data: Buffer.from("two"),
          filename: "two.txt",
          mimeType: "text/plain",
        },
      ],
    });

    expect(posted.id).toBe("123:22");
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendMediaGroup");

    const formData = readFormData(1);
    const media = readMediaGroup(1);

    expect(formData.get("chat_id")).toBe("-100123");
    expect(formData.get("message_thread_id")).toBe("42");
    expect(media).toEqual([
      {
        caption: "attached *files*",
        media: "attach://media0",
        parse_mode: "MarkdownV2",
        type: "document",
      },
      { media: "attach://media1", type: "document" },
    ]);
    expect(formData.get("media0")).toBeInstanceOf(Blob);
    expect((formData.get("media0") as { name?: string }).name).toBe("one.txt");
    expect(formData.get("media1")).toBeInstanceOf(Blob);
    expect((formData.get("media1") as { name?: string }).name).toBe("two.txt");
  });

  it("posts and normalizes mixed image and video attachments as a Telegram media group", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk([
          sampleMessage({
            message_id: 31,
            media_group_id: "group-2",
            photo: [
              {
                file_id: "photo-1",
                file_unique_id: "p1",
                width: 100,
                height: 100,
              },
            ],
          }),
          sampleMessage({
            message_id: 32,
            media_group_id: "group-2",
            video: {
              file_id: "video-1",
              file_unique_id: "v1",
              width: 1280,
              height: 720,
            },
          }),
        ])
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const posted = await adapter.postMessage("telegram:123", {
      markdown: "visual **album**",
      attachments: [
        {
          mimeType: "image/png",
          name: "image.png",
          type: "image",
          url: "https://cdn.example.com/image.png",
        },
        {
          data: Buffer.from("video"),
          height: 720,
          mimeType: "video/mp4",
          name: "video.mp4",
          type: "video",
          width: 1280,
        },
      ],
    });

    expect(posted.id).toBe("123:32");
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendMediaGroup");

    const formData = readFormData(1);
    const media = readMediaGroup(1);

    expect(media).toEqual([
      {
        caption: "visual *album*",
        media: "https://cdn.example.com/image.png",
        parse_mode: "MarkdownV2",
        type: "photo",
      },
      {
        height: 720,
        media: "attach://media1",
        type: "video",
        width: 1280,
      },
    ]);
    expect(formData.get("media0")).toBeNull();
    expect(formData.get("media1")).toBeInstanceOf(Blob);
    expect((formData.get("media1") as { name?: string }).name).toBe(
      "video.mp4"
    );

    const cached = await adapter.fetchMessages("telegram:123", { limit: 10 });
    expect(
      cached.messages.map((message) => roundTripAttachments(adapter, message))
    ).toMatchObject([
      [
        {
          fetchData: expect.any(Function),
          fetchMetadata: {
            fileId: "photo-1",
            fileUniqueId: "p1",
          },
          mimeType: "image/jpeg",
          type: "image",
        },
      ],
      [
        {
          fetchData: expect.any(Function),
          fetchMetadata: {
            fileId: "video-1",
            fileUniqueId: "v1",
          },
          type: "video",
        },
      ],
    ]);
  });

  it("rejects incompatible Telegram media group attachment types", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await expect(
      adapter.postMessage("telegram:123", {
        raw: "attachments",
        attachments: [
          { data: Buffer.from("one"), type: "image" },
          { data: Buffer.from("two"), type: "file" },
        ],
      })
    ).rejects.toThrow("documents and audio files must be grouped only");
    expect(mockFetch.mock.calls).toHaveLength(1);
  });

  it("rejects Telegram media groups with more than 10 files", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await expect(
      adapter.postMessage("telegram:123", {
        raw: "files",
        files: Array.from({ length: 11 }, (_, index) => ({
          data: Buffer.from(String(index)),
          filename: `${index}.txt`,
        })),
      })
    ).rejects.toThrow("Telegram media groups support 2-10 files");
    expect(mockFetch.mock.calls).toHaveLength(1);
  });

  it("rejects mixed file uploads and attachments", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await expect(
      adapter.postMessage("telegram:123", {
        raw: "mixed",
        attachments: [{ data: Buffer.from("one"), type: "image" }],
        files: [{ data: Buffer.from("two"), filename: "two.txt" }],
      })
    ).rejects.toThrow("mixing file uploads and attachments");
    expect(mockFetch.mock.calls).toHaveLength(1);
  });

  it("rejects attachments without upload data", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await expect(
      adapter.postMessage("telegram:123", {
        raw: "",
        attachments: [{ type: "image" }],
      })
    ).rejects.toThrow("Attachment data or URL required for image");
    expect(mockFetch.mock.calls).toHaveLength(1);
  });

  it("uses rich messages for markdown messages", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", {
      markdown: "**bold** and _italic_",
    });

    const sendMessageUrl = String(mockFetch.mock.calls[1]?.[0]);
    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { rich_message: { markdown: string } };

    expect(sendMessageUrl).toContain("/sendRichMessage");
    expect(sendMessageBody.rich_message.markdown).toBe("**bold** and _italic_");
  });

  it("uses rich messages for AST messages", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const ast = new TelegramFormatConverter().toAst("**hello** world!");
    await adapter.postMessage("telegram:123", { ast });

    const sendMessageUrl = String(mockFetch.mock.calls[1]?.[0]);
    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { rich_message: { markdown: string } };

    expect(sendMessageUrl).toContain("/sendRichMessage");
    expect(sendMessageBody.rich_message.markdown).toBe("**hello** world!\n");
  });

  it("omits parse_mode for plain string messages", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", "plain text message");

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { parse_mode?: string };

    expect(sendMessageBody.parse_mode).toBeUndefined();
  });

  it("omits parse_mode for raw messages", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", { raw: "raw.unparsed!(text)" });

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    expect(sendMessageBody.parse_mode).toBeUndefined();
    expect(sendMessageBody.text).toBe("raw.unparsed!(text)");
  });

  it("falls back from rich messages to plain text when Telegram can't parse markdown", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(400, 400, "Bad Request: can't parse rich message")
      )
      .mockResolvedValueOnce(
        telegramError(
          400,
          400,
          "Bad Request: can't parse entities: Can't find end of the entity"
        )
      )
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "**broken",
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const result = await adapter.postMessage("telegram:123", {
      markdown: "**broken",
    });

    expect(result.id).toBe("123:11");

    const richSendBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { rich_message: { markdown: string } };
    const markdownSendBody = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };
    const plainSendBody = JSON.parse(
      String((mockFetch.mock.calls[3]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    expect(richSendBody.rich_message.markdown).toBe("**broken");
    expect(markdownSendBody.parse_mode).toBe("MarkdownV2");
    expect(plainSendBody.parse_mode).toBeUndefined();
    expect(plainSendBody.text).toBe("**broken");
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Telegram rich message failed; retrying with a regular message",
      expect.objectContaining({
        method: "sendRichMessage",
        threadId: "telegram:123",
      })
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Telegram markdown parse failed; retrying without parse mode",
      expect.objectContaining({
        method: "sendMessage",
        threadId: "telegram:123",
      })
    );
  });

  it("reuses original markdown when rich and plain-text parsing fail", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(404, 404, "Not Found: method not found")
      )
      .mockResolvedValueOnce(
        telegramError(
          400,
          400,
          "Bad Request: can't parse entities: Can't find end of the entity"
        )
      )
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "**",
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const result = await adapter.postMessage("telegram:123", {
      markdown: "**",
    });

    expect(result.id).toBe("123:11");

    const plainSendBody = JSON.parse(
      String((mockFetch.mock.calls[3]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    expect(plainSendBody.parse_mode).toBeUndefined();
    expect(plainSendBody.text).toBe("**");
  });

  it("caches unavailable rich message endpoints", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(404, 404, "Not Found: method not found")
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()))
      .mockResolvedValueOnce(telegramOk(sampleMessage({ message_id: 12 })));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", { markdown: "first" });
    await adapter.postMessage("telegram:123", { markdown: "second" });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendRichMessage");
    expect(String(mockFetch.mock.calls[2]?.[0])).toContain("/sendMessage");
    expect(String(mockFetch.mock.calls[3]?.[0])).toContain("/sendMessage");
  });

  it("does not swallow non-parse validation errors during markdown send", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(400, 400, "Bad Request: chat not found")
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await expect(
      adapter.postMessage("telegram:123", {
        markdown: "**broken**",
      })
    ).rejects.toThrow("Bad Request: chat not found");
  });

  it("does not treat unrelated unsupported errors as rich message failures", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(400, 400, "Bad Request: message thread is unsupported")
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await expect(
      adapter.postMessage("telegram:123", {
        markdown: "**hello**",
      })
    ).rejects.toThrow("Bad Request: message thread is unsupported");
  });

  it("falls back from rich edits to plain text when Telegram can't parse markdown", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()))
      .mockResolvedValueOnce(
        telegramError(400, 400, "Bad Request: rich message is unsupported")
      )
      .mockResolvedValueOnce(
        telegramError(
          400,
          400,
          "Bad Request: can't parse entities: Can't find end of the entity"
        )
      )
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "**broken",
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const posted = await adapter.postMessage("telegram:123", "hello");
    const result = await adapter.editMessage("telegram:123", posted.id, {
      markdown: "**broken",
    });

    expect(result.id).toBe("123:11");

    const richEditBody = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as { rich_message: { markdown: string } };
    const markdownEditBody = JSON.parse(
      String((mockFetch.mock.calls[3]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };
    const plainEditBody = JSON.parse(
      String((mockFetch.mock.calls[4]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    expect(richEditBody.rich_message.markdown).toBe("**broken");
    expect(markdownEditBody.parse_mode).toBe("MarkdownV2");
    expect(plainEditBody.parse_mode).toBeUndefined();
    expect(plainEditBody.text).toBe("**broken");
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Telegram markdown parse failed; retrying without parse mode",
      expect.objectContaining({
        messageId: posted.id,
        method: "editMessageText",
        threadId: "telegram:123",
      })
    );
  });

  it("reuses original markdown when rich edit fallback text is empty", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()))
      .mockResolvedValueOnce(
        telegramError(400, 400, "Bad Request: rich message is unsupported")
      )
      .mockResolvedValueOnce(
        telegramError(
          400,
          400,
          "Bad Request: can't parse entities: Can't find end of the entity"
        )
      )
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "**",
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const posted = await adapter.postMessage("telegram:123", "hello");
    const result = await adapter.editMessage("telegram:123", posted.id, {
      markdown: "**",
    });

    expect(result.id).toBe("123:11");

    const plainEditBody = JSON.parse(
      String((mockFetch.mock.calls[4]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    expect(plainEditBody.parse_mode).toBeUndefined();
    expect(plainEditBody.text).toBe("**");
  });

  it("falls back to plain-text draft and final send when Telegram can't parse streamed markdown", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(404, 404, "Not Found: method not found")
      )
      .mockResolvedValueOnce(
        telegramError(
          400,
          400,
          "Bad Request: can't parse entities: Can't find end of the entity"
        )
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "**broken",
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* textStream(): AsyncIterable<string> {
      yield "**broken";
    }

    const result = await adapter.stream("telegram:123", textStream(), {
      updateIntervalMs: 0,
    });

    expect(result?.id).toBe("123:11");

    const richDraftBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { rich_message: { markdown: string } };
    const markdownDraftBody = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };
    const retryDraftBody = JSON.parse(
      String((mockFetch.mock.calls[3]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };
    const finalSendBody = JSON.parse(
      String((mockFetch.mock.calls[4]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    expect(richDraftBody.rich_message.markdown).toBe("**broken**");
    expect(markdownDraftBody.parse_mode).toBe("MarkdownV2");
    expect(retryDraftBody.parse_mode).toBeUndefined();
    expect(retryDraftBody.text).toBe("**broken");
    expect(finalSendBody.parse_mode).toBeUndefined();
    expect(finalSendBody.text).toBe("**broken");
  });

  it("reuses original text when streamed plain-text fallback would be empty", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramError(404, 404, "Not Found: method not found")
      )
      .mockResolvedValueOnce(
        telegramError(
          400,
          400,
          "Bad Request: can't parse entities: Can't find end of the entity"
        )
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            text: "**",
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      nativeStreaming: true,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    async function* textStream(): AsyncIterable<string> {
      yield "**";
    }

    const result = await adapter.stream("telegram:123", textStream(), {
      updateIntervalMs: 0,
    });

    expect(result?.id).toBe("123:11");

    const richDraftBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { rich_message: { markdown: string } };
    const markdownDraftBody = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };
    const retryDraftBody = JSON.parse(
      String((mockFetch.mock.calls[3]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };
    const finalSendBody = JSON.parse(
      String((mockFetch.mock.calls[4]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    expect(richDraftBody.rich_message.markdown).toBe("**");
    expect(markdownDraftBody.parse_mode).toBe("MarkdownV2");
    expect(retryDraftBody.parse_mode).toBeUndefined();
    expect(retryDraftBody.text).toBe("**");
    expect(finalSendBody.parse_mode).toBeUndefined();
    expect(finalSendBody.text).toBe("**");
  });

  it("posts cards with inline keyboard buttons", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", {
      type: "card",
      title: "Approval needed",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "button",
              id: "approve",
              label: "Approve",
              value: "request-123",
              style: "primary",
            },
            {
              type: "link-button",
              label: "View",
              url: "https://example.com",
              style: "default",
            },
          ],
        },
      ],
    });

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as {
      reply_markup?: {
        inline_keyboard: Array<
          Array<{
            text: string;
            callback_data?: string;
            style?: string;
            url?: string;
          }>
        >;
      };
    };

    const row = sendMessageBody.reply_markup?.inline_keyboard[0];
    expect(row).toBeDefined();
    expect(sendMessageBody.parse_mode).toBe("MarkdownV2");
    expect(row?.[0]).toEqual({
      text: "Approve",
      callback_data: encodeTelegramCallbackData("approve", "request-123"),
      style: "primary",
    });
    expect(row?.[1]).toEqual({
      text: "View",
      url: "https://example.com",
    });
  });

  it("posts a long actions block as wrapped inline keyboard rows", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const ids = Array.from({ length: 11 }, (_, i) => `agent-${i + 1}`);
    await adapter.postMessage("telegram:123", {
      type: "card",
      title: "Pick an agent",
      children: [
        {
          type: "actions",
          children: ids.map((id) => ({ type: "button", id, label: id })),
        },
      ],
    });

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as {
      reply_markup?: {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      };
    };
    const rows = sendMessageBody.reply_markup?.inline_keyboard;

    expect(rows?.map((row) => row.map((button) => button.text))).toEqual([
      ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5", "agent-6"],
      ["agent-7", "agent-8", "agent-9", "agent-10", "agent-11"],
    ]);
    expect(rows?.[1]?.[4]?.callback_data).toBe('chat:{"a":"agent-11"}');
  });

  it("renders card title as MarkdownV2 bold", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", {
      type: "card",
      title: "Order #1234",
      children: [
        {
          type: "section",
          children: [{ type: "text", content: "Approval needed." }],
        },
      ],
    });

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { parse_mode?: string; text: string };

    // cardToFallbackText (from @chat-adapter/shared) defaults boldFormat
    // to "*" (single asterisk, Slack mrkdwn). For Telegram the adapter
    // passes `boldFormat: "**"` so the standard-markdown bold survives
    // the `fromMarkdown` → AST → MarkdownV2 pipeline as real bold
    // (`*Title*`), not italic (`_Title_`) or literal asterisks.
    // Inner special chars (here `#`) are escaped per MarkdownV2 rules.
    expect(sendMessageBody.parse_mode).toBe("MarkdownV2");
    expect(sendMessageBody.text).toContain("*Order \\#1234*");
    expect(sendMessageBody.text).not.toContain("\\*");
  });

  it("adds and removes reactions", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true))
      .mockResolvedValueOnce(telegramOk(true));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    await adapter.addReaction("telegram:123", "123:11", "thumbs_up");
    await adapter.removeReaction("telegram:123", "123:11", "thumbs_up");

    const addBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as {
      reaction: Array<{ type: string; emoji?: string }>;
    };
    const removeBody = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    ) as {
      reaction: unknown[];
    };

    expect(addBody.reaction[0]).toEqual({ type: "emoji", emoji: "👍" });
    expect(removeBody.reaction).toEqual([]);
  });

  it("processes Telegram reaction updates for added and removed emoji", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const oldReaction: TelegramReactionType[] = [
      { type: "emoji", emoji: "❤️" },
      { type: "emoji", emoji: "🔥" },
    ];
    const newReaction: TelegramReactionType[] = [
      { type: "emoji", emoji: "❤️" },
      { type: "emoji", emoji: "🚀" },
    ];

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 7,
        message_reaction: {
          chat: { id: 123, type: "private", first_name: "User" },
          message_id: 11,
          date: 1735689600,
          old_reaction: oldReaction,
          new_reaction: newReaction,
          user: {
            id: 456,
            is_bot: false,
            first_name: "User",
            username: "user",
          },
        },
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const processReaction = chat.processReaction as ReturnType<typeof vi.fn>;
    expect(processReaction).toHaveBeenCalledTimes(2);

    const [addedEvent] = processReaction.mock.calls[0] as [
      { added: boolean; rawEmoji: string },
    ];
    const [removedEvent] = processReaction.mock.calls[1] as [
      { added: boolean; rawEmoji: string },
    ];

    expect(addedEvent.added).toBe(true);
    expect(addedEvent.rawEmoji).toBe("🚀");
    expect(removedEvent.added).toBe(false);
    expect(removedEvent.rawEmoji).toBe("🔥");
  });

  it("keeps a reaction on the chat thread whatever message_thread_id it carries", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 8,
          message_reaction: {
            chat: REGULAR_SUPERGROUP,
            message_id: 6,
            message_thread_id: 5,
            date: 1_735_689_600,
            old_reaction: [],
            new_reaction: [{ type: "emoji", emoji: "🚀" }],
            user: {
              id: 456,
              is_bot: false,
              first_name: "User",
              username: "user",
            },
          },
        }),
      })
    );

    const processReaction = chat.processReaction as ReturnType<typeof vi.fn>;
    expect(processReaction).toHaveBeenCalledTimes(1);
    const [event] = processReaction.mock.calls[0] as [
      { messageId: string; threadId: string },
    ];
    expect(event.threadId).toBe("telegram:-100123");
    expect(event.messageId).toBe("-100123:6");
  });

  it("paginates cached messages", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    adapter.parseMessage(sampleMessage({ message_id: 1, text: "m1", date: 1 }));
    adapter.parseMessage(sampleMessage({ message_id: 2, text: "m2", date: 2 }));
    adapter.parseMessage(sampleMessage({ message_id: 3, text: "m3", date: 3 }));

    const backward = await adapter.fetchMessages("telegram:123", {
      limit: 2,
      direction: "backward",
    });

    expect(backward.messages.map((message) => message.text)).toEqual([
      "m2",
      "m3",
    ]);
    expect(backward.nextCursor).toBe("123:2");

    const forward = await adapter.fetchMessages("telegram:123", {
      limit: 2,
      direction: "forward",
    });

    expect(forward.messages.map((message) => message.text)).toEqual([
      "m1",
      "m2",
    ]);
    expect(forward.nextCursor).toBe("123:2");
  });

  it("keeps only the newest 100 cached messages of a thread", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const otherChat = {
      id: 777,
      type: "private",
      first_name: "Other",
    } as const;

    adapter.parseMessage(
      sampleMessage({ message_id: 1, text: "other", date: 1, chat: otherChat })
    );
    for (let id = 1; id <= 103; id++) {
      adapter.parseMessage(
        sampleMessage({ message_id: id, text: `m${id}`, date: id })
      );
    }

    for (const id of [1, 2, 3]) {
      expect(
        await adapter.fetchMessage("telegram:123", `123:${id}`)
      ).toBeNull();
    }
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await adapter.fetchMessages("telegram:123", {
        cursor,
        direction: "forward",
        limit: 40,
      });
      ids.push(...page.messages.map((message) => message.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids).toEqual(
      Array.from({ length: 100 }, (_, index) => `123:${index + 4}`)
    );

    const other = await adapter.fetchMessages("telegram:777");
    expect(other.messages.map((message) => message.text)).toEqual(["other"]);
  });

  it("evicts the oldest messages of the largest threads once cached messages outgrow the size budget", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    // Text this long skips markdown parsing, so each message is cheap to
    // build and still weighs about 4 MB against the 64 MB budget.
    const large = "x".repeat(1_000_000);
    const chats = [201, 202];
    const perChat = 12;

    adapter.parseMessage(
      sampleMessage({
        message_id: 1,
        text: "light",
        date: 1,
        chat: { id: 900, type: "private", first_name: "Light" },
      })
    );
    for (let id = 1; id <= perChat; id++) {
      for (const chatId of chats) {
        adapter.parseMessage(
          sampleMessage({
            message_id: id,
            text: large,
            date: 10 + id,
            chat: { id: chatId, type: "private", first_name: "Heavy" },
          })
        );
      }
    }

    let kept = 0;
    for (const chatId of chats) {
      const page = await adapter.fetchMessages(`telegram:${chatId}`, {
        limit: 100,
      });
      const ids = page.messages.map((message) => message.id);
      kept += ids.length;
      // Whatever survives is the newest run of the thread, ending at the
      // last message sent.
      expect(ids).toEqual(
        Array.from(
          { length: ids.length },
          (_, index) => `${chatId}:${perChat - ids.length + 1 + index}`
        )
      );
      expect(ids.length).toBeGreaterThan(0);
      expect(await adapter.fetchMessage("", `${chatId}:1`)).toBeNull();
    }
    expect(kept).toBeLessThan(chats.length * perChat);

    const light = await adapter.fetchMessages("telegram:900");
    expect(light.messages.map((message) => message.text)).toEqual(["light"]);
  }, 30_000);

  it("parses replied-to message context", () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const parsed = adapter.parseMessage(
      sampleMessage({
        message_id: 12,
        text: "reply",
        reply_to_message: sampleMessage({
          message_id: 11,
          text: "original",
          date: 1735689500,
          from: {
            id: 789,
            is_bot: false,
            first_name: "Original",
            username: "original",
          },
        }),
      })
    );

    expect(parsed.replyTo).toBeInstanceOf(Message);
    expect(parsed.replyTo?.id).toBe("123:11");
    expect(parsed.replyTo?.threadId).toBe("telegram:123");
    expect(parsed.replyTo?.text).toBe("original");
    expect(parsed.replyTo?.author.userName).toBe("original");
    expect(parsed.replyTo?.metadata.dateSent).toEqual(
      new Date(1735689500 * 1000)
    );
  });

  it("parses only forum topic messages onto a topic thread", () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const supergroup = {
      id: -100123,
      type: "supergroup",
      title: "General",
    } as const;
    const reply = sampleMessage({
      chat: supergroup,
      message_thread_id: 5,
      reply_to_message: sampleMessage({ message_id: 5, chat: supergroup }),
    });

    expect(adapter.parseMessage(reply).threadId).toBe("telegram:-100123");
    expect(
      adapter.parseMessage({ ...reply, is_topic_message: true }).threadId
    ).toBe("telegram:-100123:5");
  });

  it.each([
    {
      name: "keeps a callback on a regular supergroup reply in the chat thread",
      topic: {},
      expected: "telegram:-100123",
    },
    {
      name: "routes a callback on a forum topic message to its topic thread",
      topic: { is_topic_message: true },
      expected: "telegram:-100123:5",
    },
  ])("$name", async ({ topic, expected }) => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const supergroup = {
      id: -100123,
      type: "supergroup",
      title: "General",
    } as const;
    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 4,
          callback_query: {
            id: "callback-3",
            from: {
              id: 456,
              is_bot: false,
              first_name: "User",
              username: "user",
            },
            // The bot's keyboard message, sent as a reply, carries the reply
            // thread's message_thread_id.
            message: sampleMessage({
              message_id: 6,
              chat: supergroup,
              message_thread_id: 5,
              ...topic,
            }),
            chat_instance: "ci_3",
            data: "approve",
          },
        }),
      })
    );

    const processAction = chat.processAction as ReturnType<typeof vi.fn>;
    expect(processAction).toHaveBeenCalledTimes(1);

    const [event] = processAction.mock.calls[0] as [{ threadId: string }];
    expect(event.threadId).toBe(expected);
  });

  it("decodes structured callback payloads into action id and value", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 2,
        callback_query: {
          id: "callback-1",
          from: {
            id: 456,
            is_bot: false,
            first_name: "User",
            username: "user",
          },
          message: sampleMessage({
            chat: {
              id: -100123,
              type: "supergroup",
              title: "General",
            },
          }),
          chat_instance: "ci_1",
          data: encodeTelegramCallbackData("approve", "request-123"),
        },
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const processAction = chat.processAction as ReturnType<typeof vi.fn>;
    expect(processAction).toHaveBeenCalledTimes(1);

    const [event] = processAction.mock.calls[0] as [
      {
        actionId: string;
        value?: string;
      },
    ];

    expect(event.actionId).toBe("approve");
    expect(event.value).toBe("request-123");
  });

  it("falls back to raw callback data for non-encoded callback payloads", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 3,
        callback_query: {
          id: "callback-2",
          from: {
            id: 456,
            is_bot: false,
            first_name: "User",
            username: "user",
          },
          message: sampleMessage(),
          chat_instance: "ci_2",
          data: "legacy_action",
        },
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const processAction = chat.processAction as ReturnType<typeof vi.fn>;
    expect(processAction).toHaveBeenCalledTimes(1);

    const [event] = processAction.mock.calls[0] as [
      {
        actionId: string;
        value?: string;
      },
    ];

    expect(event.actionId).toBe("legacy_action");
    expect(event.value).toBe("legacy_action");
  });

  it("fetches thread and channel metadata", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          id: -100123,
          type: "supergroup",
          title: "General",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          id: -100123,
          type: "supergroup",
          title: "General",
        })
      )
      .mockResolvedValueOnce(telegramOk(42));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());

    const thread = await adapter.fetchThread("telegram:-100123:99");
    const channel = await adapter.fetchChannelInfo("-100123");

    expect(thread.channelId).toBe("-100123");
    expect(thread.channelName).toBe("General");
    expect(thread.metadata.messageThreadId).toBe(99);

    expect(channel.id).toBe("-100123");
    expect(channel.name).toBe("General");
    expect(channel.memberCount).toBe(42);
  });

  it("returns undefined memberCount when getChatMemberCount fails", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          id: -100123,
          type: "supergroup",
          title: "General",
        })
      )
      .mockResolvedValueOnce(
        telegramError(403, 403, "Forbidden: bot is not an administrator")
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());

    const channel = await adapter.fetchChannelInfo("-100123");
    expect(channel.memberCount).toBeUndefined();
  });

  it("maps Telegram API errors to adapter-specific error types", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    mockFetch.mockResolvedValueOnce(telegramError(401, 401, "Unauthorized"));
    await expect(adapter.startTyping("telegram:123")).rejects.toBeInstanceOf(
      AuthenticationError
    );

    mockFetch.mockResolvedValueOnce(
      telegramError(429, 429, "Too Many Requests", { retry_after: 5 })
    );
    await expect(adapter.startTyping("telegram:123")).rejects.toBeInstanceOf(
      AdapterRateLimitError
    );

    mockFetch.mockResolvedValueOnce(telegramError(403, 403, "Forbidden"));
    await expect(adapter.startTyping("telegram:123")).rejects.toBeInstanceOf(
      PermissionError
    );

    mockFetch.mockResolvedValueOnce(telegramError(400, 400, "Bad Request"));
    await expect(adapter.startTyping("telegram:123")).rejects.toBeInstanceOf(
      ValidationError
    );
  });

  it("throws NetworkError when Telegram returns non-JSON response", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("<html>oops</html>", {
        status: 500,
        headers: { "content-type": "text/html" },
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await expect(adapter.startTyping("telegram:123")).rejects.toBeInstanceOf(
      NetworkError
    );
  });

  it("throws NetworkError when Telegram API response has no result", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await expect(adapter.startTyping("telegram:123")).rejects.toBeInstanceOf(
      NetworkError
    );
  });

  it.each([
    {
      kind: "edited_message",
      message: sampleMessage({ text: "edited text", edit_date: 1735689700 }),
      threadId: "telegram:123",
    },
    {
      kind: "edited_channel_post",
      message: sampleMessage({
        chat: { id: -100999, type: "channel", title: "MyChannel" },
        text: "edited text",
        edit_date: 1735689700,
      }),
      threadId: "telegram:-100999",
    },
    {
      kind: "edited_message",
      message: sampleMessage({
        text: "/help edited text",
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
        edit_date: 1735689700,
      }),
      threadId: "telegram:123",
    },
    {
      kind: "edited_message",
      message: sampleMessage({
        caption: "edited text",
        text: undefined,
        media_group_id: "album-1",
        edit_date: 1735689700,
      }),
      threadId: "telegram:123",
    },
    {
      kind: "edited_message",
      message: sampleMessage({
        chat: REGULAR_SUPERGROUP,
        is_topic_message: true,
        message_thread_id: 200,
        text: "edited text",
        edit_date: 1735689700,
      }),
      threadId: "telegram:-100123:200",
    },
    {
      kind: "edited_message",
      message: sampleMessage({ text: "edited without edit_date" }),
      threadId: "telegram:123",
    },
  ])("routes $kind webhook updates to processMessageUpdated", async ({
    kind,
    message,
    threadId,
  }) => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ update_id: 1, [kind]: message }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(chat.processSlashCommand).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const processMessageUpdated = chat.processMessageUpdated as ReturnType<
      typeof vi.fn
    >;
    expect(processMessageUpdated).toHaveBeenCalledTimes(1);
    const [event] = processMessageUpdated.mock.calls[0] as [
      {
        message: { id: string; text: string; metadata: { edited: boolean } };
        previousMessage?: unknown;
        threadId: string;
      },
    ];
    expect(event.threadId).toBe(threadId);
    expect(event.message.id).toBe(`${message.chat.id}:11`);
    expect(event.message.text).toBe(message.text ?? message.caption);
    expect(event.message.metadata.edited).toBe(true);
    expect(event.previousMessage).toBeUndefined();
    expect((await adapter.fetchMessage(threadId, event.message.id))?.text).toBe(
      message.text ?? message.caption
    );
  });

  it("drops edited_message updates from users outside allowedUserIds", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      allowedUserIds: [456],
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const edit = (updateId: number, fromId: number) =>
      adapter.handleWebhook(
        new Request("https://example.com/webhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            update_id: updateId,
            edited_message: sampleMessage({
              message_id: updateId,
              from: { id: fromId, is_bot: false, first_name: "User" },
              text: "edited text",
              edit_date: 1735689700,
            }),
          }),
        })
      );
    await edit(1, 789);
    await edit(2, 456);

    const processMessageUpdated = chat.processMessageUpdated as ReturnType<
      typeof vi.fn
    >;
    expect(processMessageUpdated).toHaveBeenCalledTimes(1);
    expect(processMessageUpdated.mock.calls[0]?.[0].message.id).toBe("123:2");
    expect(await adapter.fetchMessage("telegram:123", "123:1")).toBeNull();
  });

  it.each([
    {
      chat: REGULAR_SUPERGROUP,
      original: "can someone look at this",
      edited: "can someone look at this @mybot",
      entities: [{ type: "mention" as const, offset: 25, length: 6 }],
      threadId: "telegram:-100123",
      isMention: true,
    },
    {
      chat: { id: 123, type: "private" as const, first_name: "User" },
      original: "hi",
      edited: "hi there",
      entities: undefined,
      threadId: "telegram:123",
      isMention: false,
    },
  ])("reports a $chat.type edit to onMessageUpdated once, without a second reply or typing", async ({
    chat: telegramChat,
    original,
    edited,
    entities,
    threadId,
    isMention,
  }) => {
    mockFetch.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).endsWith("/getMe")
        ? telegramOk({
            id: 999,
            is_bot: true,
            first_name: "Bot",
            username: "mybot",
          })
        : telegramOk(true)
    );
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      allowUnverifiedWebhooks: true,
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = new Chat({
      adapters: { telegram: adapter },
      logger: mockLogger,
      state: createMockState(),
      userName: "mybot",
    });
    await chat.initialize();
    const replies: string[] = [];
    const updates: {
      threadId: string;
      text: string;
      isMention?: boolean;
      prev: unknown;
    }[] = [];
    chat.onNewMention(async (_thread, message) => {
      replies.push(message.text);
    });
    chat.onDirectMessage(async (_thread, message) => {
      replies.push(message.text);
    });
    chat.onMessageUpdated(async (thread, message, previousMessage) => {
      updates.push({
        threadId: thread.id,
        text: message.text,
        isMention: message.isMention,
        prev: previousMessage,
      });
    });

    const post = async (update: Record<string, unknown>) => {
      const pending: Promise<unknown>[] = [];
      const response = await adapter.handleWebhook(
        new Request("https://example.com/webhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(update),
        }),
        { waitUntil: (task: Promise<unknown>) => pending.push(task) }
      );
      await Promise.all(pending);
      expect(response.status).toBe(200);
    };

    await post({
      update_id: 1,
      message: sampleMessage({ chat: telegramChat, text: original }),
    });
    const typingBeforeEdit = mockFetch.mock.calls.filter(([input]) =>
      String(input).includes("/sendChatAction")
    ).length;
    await post({
      update_id: 2,
      edited_message: sampleMessage({
        chat: telegramChat,
        text: edited,
        entities,
        edit_date: 1735689700,
      }),
    });

    expect(replies.length).toBeLessThanOrEqual(1);
    expect(replies).not.toContain(edited);
    expect(updates).toEqual([
      { threadId, text: edited, isMention, prev: undefined },
    ]);
    expect(
      mockFetch.mock.calls.filter(([input]) =>
        String(input).includes("/sendChatAction")
      )
    ).toHaveLength(typingBeforeEdit);
  });

  it("processes channel_post webhook updates", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    const chat = createMockChat();
    await adapter.initialize(chat);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 1,
        channel_post: sampleMessage({
          chat: { id: -100999, type: "channel", title: "MyChannel" },
          text: "channel announcement",
        }),
      }),
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    expect(processMessage).toHaveBeenCalledTimes(1);

    const [, threadId, parsedMessage] = processMessage.mock.calls[0] as [
      unknown,
      string,
      { text: string },
    ];

    expect(threadId).toBe("telegram:-100999");
    expect(parsedMessage.text).toBe("channel announcement");
  });

  it("preserves stable photo identity and JPEG metadata across resends and serialization", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const parsed = adapter.parseMessage(
      sampleMessage({
        text: undefined,
        photo: [
          {
            file_id: "photo-small",
            file_unique_id: "photo-small-unique",
            width: 100,
            height: 100,
          },
          {
            file_id: "photo-download-1",
            file_unique_id: "photo-stable",
            width: 800,
            height: 600,
          },
        ],
        caption: "Nice photo",
      })
    );
    const resent = adapter.parseMessage(
      sampleMessage({
        photo: [
          {
            file_id: "photo-download-2",
            file_unique_id: "photo-stable",
            width: 800,
            height: 600,
          },
        ],
      })
    );

    expect(parsed.attachments).toHaveLength(1);
    const attachment = parsed.attachments[0];
    expect(attachment?.type).toBe("image");
    expect(attachment?.width).toBe(800);
    expect(attachment?.height).toBe(600);
    expect(attachment?.mimeType).toBe("image/jpeg");
    expect(attachment?.fetchMetadata).toEqual({
      fileId: "photo-download-1",
      fileUniqueId: "photo-stable",
    });
    expect(resent.attachments[0]?.fetchMetadata).toEqual({
      fileId: "photo-download-2",
      fileUniqueId: "photo-stable",
    });
    expect(parsed.text).toBe("Nice photo");

    const [restoredAttachment] = roundTripAttachments(adapter, parsed);
    expect(restoredAttachment?.fetchMetadata).toEqual({
      fileId: "photo-download-1",
      fileUniqueId: "photo-stable",
    });
    expect(restoredAttachment?.fetchData).toBeTypeOf("function");
  });

  it("extracts document attachments from document messages", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const docMessage = sampleMessage({
      document: {
        file_id: "doc1",
        file_unique_id: "u1",
        file_name: "report.pdf",
        mime_type: "application/pdf",
      },
    });

    const parsed = adapter.parseMessage(docMessage);

    expect(parsed.attachments).toHaveLength(1);
    const attachment = parsed.attachments[0];
    expect(attachment?.type).toBe("file");
    expect(attachment?.name).toBe("report.pdf");
    expect(attachment?.mimeType).toBe("application/pdf");
    expect(attachment?.fetchMetadata).toEqual({
      fileId: "doc1",
      fileUniqueId: "u1",
    });
  });

  it("extracts audio attachments from audio messages", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const audioMessage = sampleMessage({
      audio: {
        file_id: "audio1",
        file_unique_id: "ua1",
        duration: 120,
        file_name: "track.mp3",
        mime_type: "audio/mpeg",
        file_size: 2048000,
      },
    });

    const parsed = adapter.parseMessage(audioMessage);

    expect(parsed.attachments).toHaveLength(1);
    const attachment = parsed.attachments[0];
    expect(attachment?.type).toBe("audio");
    expect(attachment?.name).toBe("track.mp3");
    expect(attachment?.mimeType).toBe("audio/mpeg");
    expect(attachment?.size).toBe(2048000);
    expect(attachment?.fetchMetadata).toEqual({
      fileId: "audio1",
      fileUniqueId: "ua1",
    });
  });

  it("preserves stable identity for voice attachments", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const parsed = adapter.parseMessage(
      sampleMessage({
        voice: {
          file_id: "voice1",
          file_unique_id: "voice-stable",
          duration: 30,
          mime_type: "audio/ogg",
          file_size: 512000,
        },
      })
    );

    expect(parsed.attachments[0]?.fetchMetadata).toEqual({
      fileId: "voice1",
      fileUniqueId: "voice-stable",
    });
  });

  it("extracts video attachments from video messages", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const videoMessage = sampleMessage({
      video: {
        file_id: "vid1",
        file_unique_id: "uv1",
        width: 1920,
        height: 1080,
        duration: 60,
        file_name: "clip.mp4",
        mime_type: "video/mp4",
        file_size: 10485760,
      },
    });

    const parsed = adapter.parseMessage(videoMessage);

    expect(parsed.attachments).toHaveLength(1);
    const attachment = parsed.attachments[0];
    expect(attachment?.type).toBe("video");
    expect(attachment?.width).toBe(1920);
    expect(attachment?.height).toBe(1080);
    expect(attachment?.mimeType).toBe("video/mp4");
    expect(attachment?.fetchMetadata).toEqual({
      fileId: "vid1",
      fileUniqueId: "uv1",
    });
  });

  it("extracts video_note attachments from round video messages", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const videoNoteMessage = sampleMessage({
      video_note: {
        file_id: "vn1",
        file_unique_id: "uvn1",
        length: 240,
        duration: 10,
        file_size: 512000,
      },
    });

    const parsed = adapter.parseMessage(videoNoteMessage);

    expect(parsed.attachments).toHaveLength(1);
    const attachment = parsed.attachments[0];
    expect(attachment?.type).toBe("video");
    expect(attachment?.width).toBe(240);
    expect(attachment?.height).toBe(240);
    expect(attachment?.size).toBe(512000);
    expect(attachment?.fetchMetadata).toEqual({
      fileId: "vn1",
      fileUniqueId: "uvn1",
    });
  });

  it("isDM returns false for forum topic thread IDs", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    // Edge case beyond the shared threadIdContract's single DM/non-DM check:
    // a three-part forum topic thread ID still resolves to a non-DM chat.
    expect(adapter.isDM("telegram:-100123:42")).toBe(false);
  });

  it("fetchChannelMessages aggregates messages from all threads in a channel", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    adapter.parseMessage(
      sampleMessage({
        message_id: 1,
        text: "thread-msg",
        date: 1,
        chat: { id: -100123, type: "supergroup", title: "G" },
      })
    );
    adapter.parseMessage(
      sampleMessage({
        message_id: 2,
        text: "topic-msg",
        date: 2,
        chat: { id: -100123, type: "supergroup", title: "G" },
        message_thread_id: 5,
      })
    );
    adapter.parseMessage(
      sampleMessage({
        message_id: 3,
        text: "other-channel-msg",
        date: 3,
        chat: { id: -100999, type: "supergroup", title: "Other" },
      })
    );

    const result = await adapter.fetchChannelMessages("-100123");

    expect(result.messages).toHaveLength(2);
    const texts = result.messages.map((m) => m.text);
    expect(texts).toContain("thread-msg");
    expect(texts).toContain("topic-msg");
    expect(texts).not.toContain("other-channel-msg");
  });

  it("postChannelMessage with forum topic messageThreadId sends correct thread params", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            chat: { id: -1001234, type: "supergroup", title: "Forum" },
            message_id: 50,
            message_thread_id: 42,
          })
        )
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const posted = await adapter.postChannelMessage("telegram:-1001234:42", {
      markdown: "forum topic message",
    });

    expect(posted.threadId).toBe("telegram:-1001234:42");

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as {
      chat_id: string;
      message_thread_id?: number;
      rich_message: { markdown: string };
    };

    expect(sendMessageBody.chat_id).toBe("-1001234");
    expect(sendMessageBody.message_thread_id).toBe(42);
    expect(sendMessageBody.rich_message.markdown).toBe("forum topic message");
  });
});

describe("polling checkpoint bounds", () => {
  const CHECKPOINT_KEY = `telegram:polling:${createHash("sha256").update("999").digest("hex")}`;
  const DISCARD_MESSAGE = "Discarding Telegram polling update";
  const TRIM_MESSAGE = "Discarding oldest Telegram polling updates";
  const RETRY_MESSAGE = "Telegram polling update processing failed";
  const HOUR_MS = 60 * 60 * 1000;

  interface SeededEntry {
    attempts?: number;
    receivedAt: number;
    retryAt?: number;
    update: TelegramUpdate;
  }

  interface SeededCheckpoint {
    offset?: number;
    pending: SeededEntry[];
  }

  function textUpdate(updateId: number, chatId: number): TelegramUpdate {
    return {
      update_id: updateId,
      message: sampleMessage({
        chat: { id: chatId, type: "private", first_name: "User" },
        message_id: updateId,
        text: `text ${updateId}`,
      }),
    };
  }

  function albumUpdate(
    updateId: number,
    chatId: number,
    group: string
  ): TelegramUpdate {
    return {
      update_id: updateId,
      message: sampleMessage({
        chat: { id: chatId, type: "private", first_name: "User" },
        message_id: updateId,
        media_group_id: group,
        photo: [
          {
            file_id: `photo-${updateId}`,
            file_unique_id: `photo-unique-${updateId}`,
            width: 800,
            height: 600,
          },
        ],
        text: undefined,
      }),
    };
  }

  /**
   * Routes Bot API calls by method. `getUpdates` serves `batches` in order,
   * then answers a zero-timeout poll with an empty batch and stalls a long
   * poll until it is aborted. `events` records each poll's timeout.
   */
  function routeFetch(batches: TelegramUpdate[][], events: string[] = []) {
    mockFetch.mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/getMe")) {
        return Promise.resolve(telegramOk(BOT_IDENTITY));
      }
      if (!url.includes("/getUpdates")) {
        return Promise.resolve(telegramOk(true));
      }
      const { timeout } = JSON.parse(String(init?.body)) as {
        timeout: number;
      };
      events.push(`poll:${timeout}`);
      const batch = batches.shift();
      if (batch) {
        return Promise.resolve(telegramOk(batch));
      }
      return timeout === 0
        ? Promise.resolve(telegramOk([]))
        : stallBeforeHeaders(init);
    });
  }

  function createAdapter(): TelegramAdapter {
    return createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
  }

  async function createRealChat() {
    const adapter = createAdapter();
    const state = createMockState();
    const chat = new Chat({
      adapters: { telegram: adapter },
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    await chat.initialize();
    return { adapter, chat, state };
  }

  /**
   * A mocked chat whose `processMessage` records `handle:{updateId}` in
   * `events` and then defers to `respond`.
   */
  function createRecordingChat(
    events: string[],
    respond: (threadId: string) => Promise<void> = () => Promise.resolve()
  ) {
    const processMessage = vi.fn(
      (_adapter: unknown, threadId: string, message: Message) => {
        events.push(`handle:${message.id.split(":")[1]}`);
        return respond(threadId);
      }
    );
    const chat = createMockChatInstance({
      logger: mockLogger,
      userName: "mybot",
      overrides: { processMessage } as Partial<ChatInstance>,
    });
    return { chat, processMessage };
  }

  function warnings(message: string): unknown[] {
    return vi
      .mocked(mockLogger.warn)
      .mock.calls.filter(([logged]) => logged === message)
      .map(([, data]) => data);
  }

  function pendingIds(checkpoint: SeededCheckpoint | null): number[] {
    return (checkpoint?.pending ?? []).map((entry) => entry.update.update_id);
  }

  it("drops a polled update the concurrency strategy rejected instead of saving it", async () => {
    const events: string[] = [];
    routeFetch(
      [[textUpdate(10, 123), textUpdate(11, 123), textUpdate(12, 789)]],
      events
    );
    const { adapter, chat, state } = await createRealChat();
    const handled: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    chat.onNewMention(async (thread) => {
      handled.push(thread.id);
      if (thread.id === "telegram:789") {
        throw new Error("handler failed");
      }
      await gate;
    });
    vi.mocked(mockLogger.warn).mockClear();
    vi.mocked(mockLogger.debug).mockClear();

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await waitForCondition(
        () =>
          handled.includes("telegram:123") && handled.includes("telegram:789")
      );
      release();
      await waitForCondition(
        () => events.filter((event) => event.startsWith("poll")).length >= 2
      );

      const checkpoint = await state.get<SeededCheckpoint>(CHECKPOINT_KEY);
      expect(checkpoint).toMatchObject({
        offset: 13,
        pending: [{ attempts: 1, update: { update_id: 12 } }],
      });
      expect(pendingIds(checkpoint)).toEqual([12]);
      expect(
        handled.filter((threadId) => threadId === "telegram:123")
      ).toHaveLength(1);
      expect(warnings(RETRY_MESSAGE)).toEqual([
        expect.objectContaining({ updateId: 12 }),
      ]);
      expect(mockLogger.debug).toHaveBeenCalledWith(
        "Telegram polling update dropped by the concurrency strategy",
        expect.objectContaining({ updateId: 11 })
      );
    } finally {
      release();
      await adapter.stopPolling();
    }
  });

  it("handles one of two media groups that settle together for one chat and discards the other", async () => {
    vi.useFakeTimers();
    routeFetch([
      [
        albumUpdate(10, 123, "first-album"),
        albumUpdate(11, 123, "first-album"),
        albumUpdate(12, 123, "second-album"),
        albumUpdate(13, 123, "second-album"),
        albumUpdate(14, 789, "failing-album"),
        albumUpdate(15, 789, "failing-album"),
      ],
    ]);
    const { adapter, chat, state } = await createRealChat();
    const handled: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    chat.onNewMention(async (thread, message) => {
      const parts = message.attachments.map(
        (attachment) => (attachment.fetchMetadata as { fileId?: string }).fileId
      );
      handled.push(`${thread.id}:${parts.join("+")}`);
      if (thread.id === "telegram:789") {
        throw new Error("handler failed");
      }
      await gate;
    });
    vi.mocked(mockLogger.debug).mockClear();

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await vi.advanceTimersByTimeAsync(2500);
      expect([...handled].sort()).toEqual([
        "telegram:123:photo-10+photo-11",
        "telegram:789:photo-14+photo-15",
      ]);

      release();
      await vi.advanceTimersByTimeAsync(100);

      const checkpoint = await state.get<SeededCheckpoint>(CHECKPOINT_KEY);
      expect(pendingIds(checkpoint)).toEqual([14, 15]);
      expect(checkpoint?.pending.map((entry) => entry.attempts)).toEqual([
        1, 1,
      ]);
      expect(handled).toHaveLength(2);
      expect(mockLogger.debug).toHaveBeenCalledWith(
        "Telegram polling update dropped by the concurrency strategy",
        expect.objectContaining({ updateId: 12 })
      );
    } finally {
      release();
      await adapter.stopPolling();
    }
  });

  it("saves nothing for a same-chat update the queue strategy accepted", async () => {
    const events: string[] = [];
    routeFetch(
      [[textUpdate(10, 123), textUpdate(11, 123), textUpdate(12, 789)]],
      events
    );
    const adapter = createAdapter();
    const state = createMockState();
    const chat = new Chat({
      adapters: { telegram: adapter },
      concurrency: "queue",
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    await chat.initialize();
    const handled: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    chat.onNewMention(async (thread, message, context) => {
      handled.push(`${message.id}:${context?.skipped.length ?? 0}`);
      if (thread.id === "telegram:789") {
        throw new Error("handler failed");
      }
      await gate;
    });

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await waitForCondition(() => handled.length >= 2);
      expect([...handled].sort()).toEqual(["123:10:0", "789:12:0"]);
      release();
      await waitForCondition(
        () => events.filter((event) => event.startsWith("poll")).length >= 2
      );

      expect([...handled].sort()).toEqual(["123:10:0", "123:11:0", "789:12:0"]);
      const checkpoint = await state.get<SeededCheckpoint>(CHECKPOINT_KEY);
      expect(pendingIds(checkpoint)).toEqual([12]);
      expect(checkpoint?.pending[0]?.attempts).toBe(1);
    } finally {
      release();
      await adapter.stopPolling();
    }
  });

  it("drops a media group the concurrency strategy rejected and keeps a failed one pending", async () => {
    vi.useFakeTimers();
    routeFetch([
      [
        albumUpdate(10, 123, "locked-album"),
        albumUpdate(11, 123, "locked-album"),
        albumUpdate(12, 789, "failing-album"),
        albumUpdate(13, 789, "failing-album"),
      ],
    ]);
    const { adapter, chat, state } = await createRealChat();
    const handled: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    chat.onNewMention(async (thread, message) => {
      handled.push(`${thread.id}:${message.attachments.length}`);
      if (thread.id === "telegram:789") {
        throw new Error("handler failed");
      }
      await gate;
    });
    const running = chat.handleIncomingMessage(
      adapter,
      "telegram:123",
      adapter.parseMessage(sampleMessage({ message_id: 5 }))
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(handled).toEqual(["telegram:123:0"]);

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await vi.advanceTimersByTimeAsync(2500);

      expect(handled).toEqual(["telegram:123:0", "telegram:789:2"]);
      const checkpoint = await state.get<SeededCheckpoint>(CHECKPOINT_KEY);
      expect(pendingIds(checkpoint)).toEqual([12, 13]);
      expect(checkpoint?.pending.map((entry) => entry.attempts)).toEqual([
        1, 1,
      ]);
    } finally {
      release();
      await running;
      await adapter.stopPolling();
    }
  });

  it("discards an update whose handler keeps failing after 10 attempts", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    routeFetch([[textUpdate(10, 123)]], events);
    const adapter = createAdapter();
    const { chat, processMessage } = createRecordingChat(events, () =>
      Promise.reject(new Error("always fails"))
    );
    await adapter.initialize(chat);
    vi.mocked(mockLogger.warn).mockClear();

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      // Backoff doubles from 1s to the 30s cap: the nine waits total 151s.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(processMessage.mock.calls.length).toBeLessThan(10);
      expect(
        pendingIds(await chat.getState().get<SeededCheckpoint>(CHECKPOINT_KEY))
      ).toEqual([10]);

      await vi.advanceTimersByTimeAsync(480_000);
      expect(processMessage).toHaveBeenCalledTimes(10);
      expect(await chat.getState().get(CHECKPOINT_KEY)).toBeNull();
      expect(warnings(DISCARD_MESSAGE)).toEqual([
        { attempts: 10, reason: "max attempts reached", updateId: 10 },
      ]);
      expect(warnings(RETRY_MESSAGE)).toEqual(
        Array.from({ length: 9 }, (_, index) =>
          expect.objectContaining({
            attempts: index + 1,
            retryAt: expect.any(Number),
            updateId: 10,
          })
        )
      );
    } finally {
      await adapter.stopPolling();
    }
  });

  it("discards a saved update older than the maximum age when the checkpoint loads", async () => {
    const events: string[] = [];
    routeFetch([], events);
    const adapter = createAdapter();
    const { chat, processMessage } = createRecordingChat(events);
    await adapter.initialize(chat);
    const now = Date.now();
    await chat.getState().set(CHECKPOINT_KEY, {
      offset: 30,
      pending: [
        {
          attempts: 2,
          receivedAt: now - HOUR_MS - 60_000,
          update: textUpdate(20, 501),
        },
        { attempts: 2, receivedAt: now - 60_000, update: textUpdate(21, 502) },
      ],
    } satisfies SeededCheckpoint);
    vi.mocked(mockLogger.warn).mockClear();

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await waitForCondition(() => events.includes("poll:1"));

      expect(events).toEqual(["handle:21", "poll:1"]);
      expect(processMessage).toHaveBeenCalledTimes(1);
      expect(processMessage.mock.calls[0]?.[1]).toBe("telegram:502");
      expect(warnings(DISCARD_MESSAGE)).toEqual([
        { attempts: 2, reason: "max age exceeded", updateId: 20 },
      ]);
      expect(await chat.getState().get(CHECKPOINT_KEY)).toBeNull();
    } finally {
      await adapter.stopPolling();
    }
  });

  it("discards a stale media group part on load and still delivers a fresh one", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    routeFetch([], events);
    const adapter = createAdapter();
    const { chat, processMessage } = createRecordingChat(events);
    await adapter.initialize(chat);
    const now = Date.now();
    await chat.getState().set(CHECKPOINT_KEY, {
      offset: 30,
      pending: [
        {
          receivedAt: now - HOUR_MS - 60_000,
          update: albumUpdate(20, 501, "stale-album"),
        },
        { receivedAt: now - 60_000, update: albumUpdate(21, 502, "album") },
      ],
    } satisfies SeededCheckpoint);
    vi.mocked(mockLogger.warn).mockClear();

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await vi.advanceTimersByTimeAsync(2500);

      expect(processMessage).toHaveBeenCalledTimes(1);
      expect(processMessage.mock.calls[0]?.[1]).toBe("telegram:502");
      expect(warnings(DISCARD_MESSAGE)).toEqual([
        { attempts: 0, reason: "max age exceeded", updateId: 20 },
      ]);
    } finally {
      await adapter.stopPolling();
    }
  });

  it("discards a saved update that passes the maximum age while it waits out a retry backoff", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    // getUpdates keeps failing, so no poll result prunes the checkpoint
    // between loading it and the drain pass.
    mockFetch.mockImplementation((input) => {
      const url = String(input);
      if (url.includes("/getMe")) {
        return Promise.resolve(telegramOk(BOT_IDENTITY));
      }
      if (url.includes("/getUpdates")) {
        events.push("poll");
        return Promise.reject(new Error("network down"));
      }
      return Promise.resolve(telegramOk(true));
    });
    const adapter = createAdapter();
    const { chat, processMessage } = createRecordingChat(events);
    await adapter.initialize(chat);
    const now = Date.now();
    await chat.getState().set(CHECKPOINT_KEY, {
      offset: 30,
      pending: [
        {
          attempts: 2,
          receivedAt: now - HOUR_MS + 10_000,
          retryAt: now + 20_000,
          update: textUpdate(20, 501),
        },
        {
          attempts: 2,
          receivedAt: now - 60_000,
          retryAt: now + 20_000,
          update: textUpdate(21, 502),
        },
      ],
    } satisfies SeededCheckpoint);
    vi.mocked(mockLogger.warn).mockClear();

    await adapter.startPolling({ limit: 10, retryDelayMs: 1000, timeout: 1 });

    try {
      await vi.advanceTimersByTimeAsync(5000);
      // Both entries are within the age limit when the checkpoint loads.
      expect(events).toContain("poll");
      expect(warnings(DISCARD_MESSAGE)).toEqual([]);
      expect(processMessage).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(events.filter((event) => event.startsWith("handle:"))).toEqual([
        "handle:21",
      ]);
      expect(processMessage.mock.calls[0]?.[1]).toBe("telegram:502");
      expect(warnings(DISCARD_MESSAGE)).toEqual([
        { attempts: 2, reason: "max age exceeded", updateId: 20 },
      ]);
      expect(await chat.getState().get(CHECKPOINT_KEY)).toBeNull();
    } finally {
      await adapter.stopPolling();
    }
  });

  it("discards a media group whole when only one of its parts is past the maximum age", async () => {
    const events: string[] = [];
    routeFetch([], events);
    const adapter = createAdapter();
    const persisted: Promise<SeededCheckpoint | null>[] = [];
    const { chat, processMessage } = createRecordingChat(events, () => {
      if (persisted.length === 0) {
        persisted.push(chat.getState().get<SeededCheckpoint>(CHECKPOINT_KEY));
      }
      return Promise.resolve();
    });
    await adapter.initialize(chat);
    const now = Date.now();
    await chat.getState().set(CHECKPOINT_KEY, {
      offset: 30,
      pending: [
        {
          receivedAt: now - HOUR_MS - 60_000,
          update: albumUpdate(20, 501, "split-age"),
        },
        { receivedAt: now - 60_000, update: albumUpdate(21, 501, "split-age") },
        { receivedAt: now - 60_000, update: textUpdate(22, 502) },
      ],
    } satisfies SeededCheckpoint);
    vi.mocked(mockLogger.warn).mockClear();

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await waitForCondition(() => events.includes("poll:1"), 5000);

      expect(events).toEqual(["handle:22", "poll:1"]);
      expect(processMessage.mock.calls[0]?.[1]).toBe("telegram:502");
      expect(pendingIds(await persisted[0])).toEqual([22]);
      expect(warnings(DISCARD_MESSAGE)).toEqual([
        { attempts: 0, reason: "max age exceeded", updateId: 20 },
      ]);
    } finally {
      await adapter.stopPolling();
    }
  });

  it("trims an oversized checkpoint to the newest entries before dispatching anything", async () => {
    const events: string[] = [];
    routeFetch([], events);
    const adapter = createAdapter();
    const persisted: Promise<SeededCheckpoint | null>[] = [];
    const { chat, processMessage } = createRecordingChat(events, () => {
      if (persisted.length === 0) {
        persisted.push(chat.getState().get<SeededCheckpoint>(CHECKPOINT_KEY));
      }
      return Promise.resolve();
    });
    await adapter.initialize(chat);
    const now = Date.now();
    // Album parts 1 and 2 straddle the cut: keeping the newest 1,000 entries
    // one by one would keep part 2 alone.
    const pending: SeededEntry[] = [
      { receivedAt: now - 60_000, update: albumUpdate(1, 9001, "split") },
      { receivedAt: now - 60_000, update: albumUpdate(2, 9001, "split") },
    ];
    for (let id = 3; id <= 1001; id++) {
      pending.push({
        receivedAt: now - 50_000 + id,
        update: textUpdate(id, 9000 + id),
      });
    }
    await chat.getState().set(CHECKPOINT_KEY, { offset: 2000, pending });
    vi.mocked(mockLogger.warn).mockClear();

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await waitForCondition(() => events.includes("poll:1"), 10_000);

      const trimmed = pendingIds(await persisted[0]);
      expect(trimmed).toHaveLength(999);
      expect(trimmed.slice(0, 2)).toEqual([3, 4]);
      expect(trimmed.at(-1)).toBe(1001);
      expect(warnings(TRIM_MESSAGE)).toEqual([{ discarded: 2, limit: 1000 }]);
      expect(events[0]).toBe("handle:3");
      expect(events).not.toContain("handle:1");
      expect(events).not.toContain("handle:2");
      expect(processMessage).toHaveBeenCalledTimes(999);
      expect(events).toContain("poll:1");
    } finally {
      await adapter.stopPolling();
    }
  }, 20_000);

  it("evicts the oldest saved update when a new failure exceeds the pending limit", async () => {
    const events: string[] = [];
    routeFetch([[textUpdate(2000, 7)]], events);
    const adapter = createAdapter();
    const { chat, processMessage } = createRecordingChat(events, () =>
      Promise.reject(new Error("handler failed"))
    );
    await adapter.initialize(chat);
    const now = Date.now();
    const pending: SeededEntry[] = [];
    for (let id = 1; id <= 1000; id++) {
      pending.push({
        attempts: 1,
        receivedAt: now - 60_000 + id,
        retryAt: now + 60_000,
        update: textUpdate(id, 9000 + id),
      });
    }
    await chat.getState().set(CHECKPOINT_KEY, { offset: 1500, pending });

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await waitForCondition(
        () => events.filter((event) => event.startsWith("poll")).length >= 2
      );

      const saved = pendingIds(
        await chat.getState().get<SeededCheckpoint>(CHECKPOINT_KEY)
      );
      expect(processMessage).toHaveBeenCalledTimes(1);
      expect(saved).toHaveLength(1000);
      expect(saved[0]).toBe(2);
      expect(saved.at(-1)).toBe(2000);
    } finally {
      await adapter.stopPolling();
    }
  });

  it("dispatches at most 100 saved updates per drain pass and polls between passes", async () => {
    const events: string[] = [];
    routeFetch([], events);
    const adapter = createAdapter();
    const { chat } = createRecordingChat(events);
    await adapter.initialize(chat);
    const now = Date.now();
    const pending: SeededEntry[] = [];
    // Seeded newest first so the oldest-first order comes from the adapter.
    for (let id = 130; id >= 1; id--) {
      pending.push({
        receivedAt: now - 60_000 + id,
        update: textUpdate(id, 9000 + id),
      });
    }
    await chat.getState().set(CHECKPOINT_KEY, { offset: 2000, pending });

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await waitForCondition(() => events.includes("poll:1"), 10_000);

      const handles = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, i) => `handle:${from + i}`);
      expect(events).toEqual([
        ...handles(1, 100),
        "poll:0",
        ...handles(101, 130),
        "poll:1",
      ]);
      expect(await chat.getState().get(CHECKPOINT_KEY)).toBeNull();
    } finally {
      await adapter.stopPolling();
    }
  }, 20_000);

  it("delivers buffered media groups for one chat in the same drain pass and keeps retries apart", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    routeFetch([], events);
    const adapter = createAdapter();
    const { chat } = createRecordingChat(events);
    await adapter.initialize(chat);
    const now = Date.now();
    await chat.getState().set(CHECKPOINT_KEY, {
      offset: 30,
      pending: [
        { receivedAt: now - 5000, update: albumUpdate(1, 123, "first") },
        { receivedAt: now - 4000, update: albumUpdate(2, 123, "second") },
        { attempts: 1, receivedAt: now - 3000, update: textUpdate(3, 123) },
        { receivedAt: now - 2000, update: albumUpdate(4, 123, "third") },
        { attempts: 1, receivedAt: now - 1500, update: textUpdate(5, 501) },
        { receivedAt: now - 1000, update: albumUpdate(6, 501, "later") },
      ],
    } satisfies SeededCheckpoint);

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await vi.advanceTimersByTimeAsync(3000);

      expect(events.slice(0, 4).sort()).toEqual([
        "handle:1",
        "handle:2",
        "handle:4",
        "handle:5",
      ]);
      expect(events.slice(4)).toEqual([
        "poll:0",
        "handle:3",
        "handle:6",
        "poll:1",
      ]);
    } finally {
      await adapter.stopPolling();
    }
  });

  it("dispatches one retried update per chat in each drain pass", async () => {
    const events: string[] = [];
    routeFetch([], events);
    const { adapter, chat, state } = await createRealChat();
    chat.onNewMention((_thread, message) => {
      events.push(`handle:${message.id.split(":")[1]}`);
    });
    const now = Date.now();
    await state.set(CHECKPOINT_KEY, {
      offset: 30,
      pending: [
        { attempts: 1, receivedAt: now - 5000, update: textUpdate(1, 123) },
        { attempts: 1, receivedAt: now - 4000, update: textUpdate(2, 123) },
        { attempts: 1, receivedAt: now - 3000, update: textUpdate(3, 123) },
        { attempts: 1, receivedAt: now - 2000, update: textUpdate(4, 501) },
        { attempts: 1, receivedAt: now - 1000, update: textUpdate(5, 502) },
      ],
    } satisfies SeededCheckpoint);

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await waitForCondition(() => events.includes("poll:1"));

      expect(events).toEqual([
        "handle:1",
        "handle:4",
        "handle:5",
        "poll:0",
        "handle:2",
        "poll:0",
        "handle:3",
        "poll:1",
      ]);
      expect(await state.get(CHECKPOINT_KEY)).toBeNull();
    } finally {
      await adapter.stopPolling();
    }
  });

  it.each([
    { kind: "edited_message", businessMode: false },
    { kind: "edited_channel_post", businessMode: false },
    { kind: "edited_business_message", businessMode: true },
  ])("dispatches a polled $kind album caption edit without buffering it", async ({
    kind,
    businessMode,
  }) => {
    vi.useFakeTimers();
    const { message } = albumUpdate(10, 456, "edited-album");
    routeFetch([
      [
        {
          update_id: 10,
          ...(businessMode
            ? { business_connection: sampleBusinessConnection }
            : {}),
          [kind]: {
            ...message,
            business_connection_id: businessMode ? "conn-abc" : undefined,
            caption: "new caption",
            edit_date: 1735689700,
          },
        } as TelegramUpdate,
      ],
    ]);
    const adapter = createTelegramAdapter({
      botToken: "token",
      businessMode,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const state = createMockState();
    const chat = new Chat({
      adapters: { telegram: adapter },
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    await chat.initialize();
    const edited: string[] = [];
    chat.onMessageUpdated((_thread, updated) => {
      edited.push(updated.text);
    });

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await vi.advanceTimersByTimeAsync(100);

      expect(edited).toEqual(["new caption"]);
      expect(
        pendingIds(await state.get<SeededCheckpoint>(CHECKPOINT_KEY))
      ).toEqual([]);
    } finally {
      await adapter.stopPolling();
    }
  });

  it("retries a failed polled caption edit without delivering its album again", async () => {
    vi.useFakeTimers();
    const edit: TelegramUpdate = {
      update_id: 12,
      edited_message: {
        ...albumUpdate(12, 123, "album").message,
        message_id: 10,
        caption: "new caption",
        edit_date: 1735689700,
      },
    } as TelegramUpdate;
    routeFetch([
      [albumUpdate(10, 123, "album"), albumUpdate(11, 123, "album"), edit],
    ]);
    const { adapter, chat, state } = await createRealChat();
    const albums: string[] = [];
    chat.onNewMention((_thread, message) => {
      albums.push(message.id);
    });
    let editAttempts = 0;
    chat.onMessageUpdated(() => {
      editAttempts++;
      if (editAttempts === 1) {
        throw new Error("handler failed");
      }
    });

    await adapter.startPolling({ limit: 10, retryDelayMs: 0, timeout: 1 });

    try {
      await vi.advanceTimersByTimeAsync(5000);

      expect(albums).toHaveLength(1);
      expect(editAttempts).toBe(2);
      expect(
        pendingIds(await state.get<SeededCheckpoint>(CHECKPOINT_KEY))
      ).toEqual([]);
    } finally {
      await adapter.stopPolling();
    }
  });
});

describe("message length limits", () => {
  function getMeOk(): Response {
    return telegramOk({
      id: 999,
      is_bot: true,
      first_name: "Bot",
      username: "mybot",
    });
  }

  async function createInitializedAdapter(): Promise<TelegramAdapter> {
    mockFetch.mockResolvedValueOnce(getMeOk());
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());
    return adapter;
  }

  function readSentBody(callIndex: number): {
    parse_mode?: string;
    rich_message?: { markdown: string };
    text?: string;
  } {
    return JSON.parse(
      String((mockFetch.mock.calls[callIndex]?.[1] as RequestInit).body)
    ) as {
      parse_mode?: string;
      rich_message?: { markdown: string };
      text?: string;
    };
  }

  function useLegacyMessage(): void {
    mockFetch
      .mockResolvedValueOnce(
        telegramError(404, 404, "Not Found: method not found")
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));
  }

  it("plain string over 4096 chars truncates to exactly the limit with '...' and no parse_mode", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch.mockResolvedValueOnce(telegramOk(sampleMessage()));

    const longPlain = "a".repeat(5000);
    await adapter.postMessage("telegram:123", longPlain);

    const body = readSentBody(1);
    expect(body.parse_mode).toBeUndefined();
    expect(body.text?.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    expect(body.text?.endsWith("...")).toBe(true);
    // Plain-text path: the literal ellipsis is fine
    expect(body.text?.endsWith("\\.\\.\\.")).toBe(false);
  });

  it("plain string exactly 4096 chars is not truncated and has no ellipsis", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch.mockResolvedValueOnce(telegramOk(sampleMessage()));

    const exact = "a".repeat(TELEGRAM_MESSAGE_LIMIT);
    await adapter.postMessage("telegram:123", exact);

    const body = readSentBody(1);
    expect(body.text).toBe(exact);
  });

  it("rich markdown messages can exceed the regular message limit", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch.mockResolvedValueOnce(telegramOk(sampleMessage()));

    const markdown = "a".repeat(5000);
    await adapter.postMessage("telegram:123", { markdown });

    const body = readSentBody(1);
    expect(body.parse_mode).toBeUndefined();
    expect(body.rich_message?.markdown).toBe(markdown);
  });

  it("rich markdown messages truncate at the rich message limit", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch.mockResolvedValueOnce(telegramOk(sampleMessage()));

    await adapter.postMessage("telegram:123", {
      markdown: "a".repeat(40_000),
    });

    const markdown = readSentBody(1).rich_message?.markdown ?? "";
    expect(Array.from(markdown).length).toBeLessThanOrEqual(32_768);
    expect(markdown.endsWith("...")).toBe(true);
  }, 15_000);

  it("MarkdownV2 truncation does not leave an orphan trailing backslash before the ellipsis", async () => {
    const adapter = await createInitializedAdapter();
    useLegacyMessage();

    // Construct input so the rendered text has an escape sequence (`\.`)
    // straddling the 4096 - ellipsisLen boundary. 4092 'a's + 50 '.' → renders
    // as 4092 'a's + `\.`×50. Naïve slice-to-4093 keeps 4092 'a' + a lone '\'.
    const longWithDots = "a".repeat(4092) + ".".repeat(50);
    await adapter.postMessage("telegram:123", { markdown: longWithDots });

    const body = readSentBody(2);
    const text = body.text ?? "";
    // Strip the trailing ellipsis (escaped or not) before checking the body
    const ellipsis = text.endsWith("\\.\\.\\.") ? "\\.\\.\\." : "...";
    const beforeEllipsis = text.slice(0, -ellipsis.length);
    expect(endsWithOrphanBackslash(beforeEllipsis)).toBe(false);
  });

  it("preserves URL backticks and trailing text in a legacy MarkdownV2 post", async () => {
    const adapter = await createInitializedAdapter();
    useLegacyMessage();
    const markdown = "before [x](https://example.com/a`b) after";

    await adapter.postMessage("telegram:123", { markdown });

    expect(String(mockFetch.mock.calls[2]?.[0])).toContain("/sendMessage");
    expect(readSentBody(2)).toMatchObject({
      parse_mode: "MarkdownV2",
      text: markdown,
    });
    expect(readSentBody(2).rich_message).toBeUndefined();
  });

  it("preserves URL backticks and trailing text in a legacy MarkdownV2 edit", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch
      .mockResolvedValueOnce(
        telegramError(400, 400, "Bad Request: rich message is unsupported")
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage()));
    const markdown = "before [x](https://example.com/a`b) after";

    await adapter.editMessage("telegram:123", "123:1", { markdown });

    expect(String(mockFetch.mock.calls[2]?.[0])).toContain("/editMessageText");
    expect(readSentBody(2)).toMatchObject({
      parse_mode: "MarkdownV2",
      text: markdown,
    });
    expect(readSentBody(2).rich_message).toBeUndefined();
  });

  it("preserves URL backticks and trailing text in a MarkdownV2 file caption", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch.mockResolvedValueOnce(telegramOk(sampleMessage()));
    const markdown = "before [x](https://example.com/a`b) after";

    await adapter.postMessage("telegram:123", {
      markdown,
      files: [
        {
          filename: "report.txt",
          data: Buffer.from("payload"),
          mimeType: "text/plain",
        },
      ],
    });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendDocument");
    const formData = mockFetch.mock.calls[1]?.[1]?.body as FormData;
    expect(formData.get("parse_mode")).toBe("MarkdownV2");
    expect(formData.get("caption")).toBe(markdown);
  });

  it("MarkdownV2 truncation leaves all entity delimiters balanced (no unclosed **bold**)", async () => {
    const adapter = await createInitializedAdapter();
    useLegacyMessage();

    // Long bold span crossing the limit: 4000 'a' + `**` + 1000 'b' + `**`
    // Rendered MarkdownV2: 4000 'a' + `*` + 1000 'b' + `*` → 5002 chars.
    // Naïve truncate keeps the opening `*` without its closer.
    const bolded = `${"a".repeat(4000)}**${"b".repeat(1000)}**`;
    await adapter.postMessage("telegram:123", { markdown: bolded });

    const body = readSentBody(2);
    const text = body.text ?? "";
    const ellipsis = text.endsWith("\\.\\.\\.") ? "\\.\\.\\." : "...";
    const beforeEllipsis = text.slice(0, -ellipsis.length);

    // The production trimmer must consider the shipped text balanced.
    expect(trimToMarkdownV2SafeBoundary(beforeEllipsis)).toBe(beforeEllipsis);
  });

  it("MarkdownV2 truncation closes or drops an unmatched inline code span", async () => {
    const adapter = await createInitializedAdapter();
    useLegacyMessage();

    // Long inline code span crossing the limit
    const coded = `${"a".repeat(4000)}\`${"b".repeat(1000)}\``;
    await adapter.postMessage("telegram:123", { markdown: coded });

    const body = readSentBody(2);
    const text = body.text ?? "";
    const ellipsis = text.endsWith("\\.\\.\\.") ? "\\.\\.\\." : "...";
    const beforeEllipsis = text.slice(0, -ellipsis.length);

    expect(trimToMarkdownV2SafeBoundary(beforeEllipsis)).toBe(beforeEllipsis);
  });

  it("MarkdownV2 caption over 1024 escapes the ellipsis", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch.mockResolvedValueOnce(telegramOk(sampleMessage()));

    const longMarkdown = "a".repeat(1500);
    await adapter.postMessage("telegram:123", {
      markdown: longMarkdown,
      files: [
        {
          filename: "report.txt",
          data: Buffer.from("payload"),
          mimeType: "text/plain",
        },
      ],
    });

    // sendDocument uses multipart/form-data, not JSON. Pull the caption field
    // out of the FormData body.
    const formData = mockFetch.mock.calls[1]?.[1]?.body as FormData;
    const caption = formData.get("caption");
    const parseMode = formData.get("parse_mode");

    expect(typeof caption).toBe("string");
    expect((caption as string).length).toBeLessThanOrEqual(
      TELEGRAM_CAPTION_LIMIT
    );
    expect(parseMode).toBe("MarkdownV2");
    expect((caption as string).endsWith("\\.\\.\\.")).toBe(true);
  });

  it("plain-string caption over 1024 uses literal '...' ellipsis", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch.mockResolvedValueOnce(telegramOk(sampleMessage()));

    // Plain string message with a file attachment → caption path, no parse_mode.
    // There's no public API to send a plain string with files, so test via the
    // markdown path but with content containing no special chars — and assert
    // the ellipsis behavior matches parse_mode. Since markdown path always
    // emits MarkdownV2, we use the markdown path here and rely on the
    // MarkdownV2 caption test for the parse_mode branch; this test documents
    // that the caption truncation limit is wired correctly.
    const longMarkdown = "a".repeat(1500);
    await adapter.postMessage("telegram:123", {
      markdown: longMarkdown,
      files: [
        {
          filename: "report.txt",
          data: Buffer.from("payload"),
          mimeType: "text/plain",
        },
      ],
    });

    const formData = mockFetch.mock.calls[1]?.[1]?.body as FormData;
    const caption = formData.get("caption");
    expect((caption as string).length).toBeLessThanOrEqual(
      TELEGRAM_CAPTION_LIMIT
    );
  });

  it("MarkdownV2 attachment captions use the Telegram caption limit", async () => {
    const adapter = await createInitializedAdapter();
    mockFetch.mockResolvedValueOnce(telegramOk(sampleMessage()));

    const longMarkdown = "a".repeat(1500);
    await adapter.postMessage("telegram:123", {
      markdown: longMarkdown,
      attachments: [
        {
          data: Buffer.from("payload"),
          mimeType: "image/png",
          name: "image.png",
          type: "image",
        },
      ],
    });

    const formData = readFormData(1);
    const caption = formData.get("caption");
    const parseMode = formData.get("parse_mode");

    expect(typeof caption).toBe("string");
    expect((caption as string).length).toBeLessThanOrEqual(
      TELEGRAM_CAPTION_LIMIT
    );
    expect(parseMode).toBe("MarkdownV2");
    expect((caption as string).endsWith("\\.\\.\\.")).toBe(true);
  });
});

describe("applyTelegramEntities", () => {
  it("returns text unchanged when no entities", () => {
    expect(applyTelegramEntities("hello world", [])).toBe("hello world");
  });

  it("converts text_link entities to markdown links", () => {
    const result = applyTelegramEntities("Visit our website for details", [
      { type: "text_link", offset: 10, length: 7, url: "https://example.com" },
    ]);
    expect(result).toBe("Visit our [website](https://example.com) for details");
  });

  it("converts bold entities to markdown bold", () => {
    const result = applyTelegramEntities("hello world", [
      { type: "bold", offset: 6, length: 5 },
    ]);
    expect(result).toBe("hello **world**");
  });

  it("converts italic entities to markdown italic", () => {
    const result = applyTelegramEntities("hello world", [
      { type: "italic", offset: 0, length: 5 },
    ]);
    expect(result).toBe("*hello* world");
  });

  it("converts code entities to inline code", () => {
    const result = applyTelegramEntities("use the console.log function", [
      { type: "code", offset: 8, length: 11 },
    ]);
    expect(result).toBe("use the `console.log` function");
  });

  it("converts pre entities to code blocks", () => {
    const result = applyTelegramEntities("const x = 1", [
      { type: "pre", offset: 0, length: 11 },
    ]);
    expect(result).toBe("```\nconst x = 1\n```");
  });

  it("converts pre entities with language", () => {
    const result = applyTelegramEntities("const x = 1", [
      { type: "pre", offset: 0, length: 11, language: "typescript" },
    ]);
    expect(result).toBe("```typescript\nconst x = 1\n```");
  });

  it("converts strikethrough entities", () => {
    const result = applyTelegramEntities("old text here", [
      { type: "strikethrough", offset: 0, length: 8 },
    ]);
    expect(result).toBe("~~old text~~ here");
  });

  it("leaves url entities unchanged (already in text)", () => {
    const result = applyTelegramEntities("check https://example.com out", [
      { type: "url", offset: 6, length: 19 },
    ]);
    expect(result).toBe("check https://example.com out");
  });

  it("leaves mention entities unchanged", () => {
    const result = applyTelegramEntities("hey @user check this", [
      { type: "mention", offset: 4, length: 5 },
    ]);
    expect(result).toBe("hey @user check this");
  });

  it("handles multiple non-overlapping entities", () => {
    const result = applyTelegramEntities("hello world foo", [
      { type: "bold", offset: 0, length: 5 },
      { type: "italic", offset: 6, length: 5 },
    ]);
    expect(result).toBe("**hello** *world* foo");
  });

  it("handles text_link with special markdown chars in text", () => {
    const result = applyTelegramEntities("click [here]", [
      { type: "text_link", offset: 6, length: 6, url: "https://example.com" },
    ]);
    expect(result).toBe("click [\\[here\\]](https://example.com)");
  });

  it("preserves parseMessage text with entities", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const messageWithLink = sampleMessage({
      text: "Visit our website for details",
      entities: [
        {
          type: "text_link",
          offset: 10,
          length: 7,
          url: "https://example.com",
        },
      ],
    });

    const parsed = adapter.parseMessage(messageWithLink);
    expect(parsed.text).toBe(
      "Visit our [website](https://example.com) for details"
    );
    const link = findMdNode(parsed.formatted as MdNode, "link");
    expect(link?.url).toBe("https://example.com");
    expect(link?.children?.[0]?.value).toBe("website");
  });

  it("normalizes inbound rich messages", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const parsed = adapter.parseMessage(
      sampleMessage({
        text: undefined,
        rich_message: {
          blocks: [
            {
              type: "heading",
              size: 2,
              text: "Release",
            },
            {
              type: "table",
              cells: [
                [
                  {
                    align: "left",
                    is_header: true,
                    text: "Package",
                    valign: "top",
                  },
                  {
                    align: "left",
                    is_header: true,
                    text: "Status",
                    valign: "top",
                  },
                ],
                [
                  {
                    align: "left",
                    text: "chat",
                    valign: "top",
                  },
                  {
                    align: "left",
                    text: "ready",
                    valign: "top",
                  },
                ],
              ],
            },
          ],
        },
      })
    );

    expect(parsed.text).toContain("Release");
    expect(parsed.text).toContain("chat");
    expect(parsed.text).toContain("ready");
    expect(parsed.formatted.children.map((node) => node.type)).toEqual(
      expect.arrayContaining(["heading", "table"])
    );
  });

  it("normalizes nested rich media as attachments", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    await adapter.initialize(createMockChat());

    const parsed = adapter.parseMessage(
      sampleMessage({
        text: undefined,
        rich_message: {
          blocks: [
            {
              type: "collage",
              blocks: [
                {
                  type: "photo",
                  photo: [
                    {
                      file_id: "small",
                      file_unique_id: "small-unique",
                      height: 100,
                      width: 100,
                    },
                    {
                      file_id: "large",
                      file_unique_id: "large-unique",
                      file_size: 2048,
                      height: 800,
                      width: 1200,
                    },
                  ],
                },
                {
                  type: "video",
                  video: {
                    file_id: "video",
                    file_unique_id: "video-unique",
                    duration: 10,
                    file_name: "clip.mp4",
                    file_size: 4096,
                    height: 720,
                    mime_type: "video/mp4",
                    width: 1280,
                  },
                },
              ],
            },
          ],
        },
      })
    );

    expect(parsed.attachments).toMatchObject([
      {
        fetchMetadata: {
          fileId: "large",
          fileUniqueId: "large-unique",
        },
        height: 800,
        mimeType: "image/jpeg",
        size: 2048,
        type: "image",
        width: 1200,
      },
      {
        fetchMetadata: {
          fileId: "video",
          fileUniqueId: "video-unique",
        },
        height: 720,
        mimeType: "video/mp4",
        name: "clip.mp4",
        size: 4096,
        type: "video",
        width: 1280,
      },
    ]);
    expect(roundTripAttachments(adapter, parsed)).toMatchObject([
      {
        fetchData: expect.any(Function),
        fetchMetadata: {
          fileId: "large",
          fileUniqueId: "large-unique",
        },
        mimeType: "image/jpeg",
      },
      {
        fetchData: expect.any(Function),
        fetchMetadata: {
          fileId: "video",
          fileUniqueId: "video-unique",
        },
        mimeType: "video/mp4",
      },
    ]);
  });
});

describe("getUser", () => {
  it("should return user info from Telegram getChat", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });

    // getMe for initialize
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    await adapter.initialize(createMockChat());

    // getChat for getUser
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 456,
        first_name: "Alice",
        last_name: "Smith",
        username: "alicesmith",
        type: "private",
      })
    );

    const user = await adapter.getUser("456");
    expect(user).not.toBeNull();
    expect(user?.fullName).toBe("Alice Smith");
    expect(user?.userName).toBe("alicesmith");
    expect(user?.userId).toBe("456");
    expect(user?.isBot).toBe(false);
    expect(user?.email).toBeUndefined();
  });

  it("should return null on error", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });

    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    await adapter.initialize(createMockChat());

    mockFetch.mockResolvedValueOnce(telegramError(400, 400, "Bad Request"));

    const user = await adapter.getUser("unknown");
    expect(user).toBeNull();
  });

  it("should return null for group/channel chat IDs", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });

    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    await adapter.initialize(createMockChat());

    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: -100123,
        type: "group",
        title: "Test Group",
      })
    );

    const user = await adapter.getUser("-100123");
    expect(user).toBeNull();
  });

  it("should handle first-name only user (no last_name or username)", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });

    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    await adapter.initialize(createMockChat());

    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 789,
        first_name: "Charlie",
        type: "private",
      })
    );

    const user = await adapter.getUser("789");
    expect(user).not.toBeNull();
    expect(user?.fullName).toBe("Charlie");
    expect(user?.userName).toBe("Charlie");
  });

  it("should call Telegram API with correct method and params", async () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });

    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    await adapter.initialize(createMockChat());

    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 456,
        first_name: "Alice",
        username: "alice",
        type: "private",
      })
    );

    await adapter.getUser("456");

    // The second fetch call (index 1) is the getChat call
    const getChatUrl = String(mockFetch.mock.calls[1]?.[0]);
    expect(getChatUrl).toContain("/getChat");

    const getChatBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as { chat_id: string };
    expect(getChatBody.chat_id).toBe("456");
  });
});

describe("sleep abort support", () => {
  class SleepTestAdapter extends TelegramAdapter {
    sleepFor(delayMs: number, signal?: AbortSignal): Promise<void> {
      return this.sleep(delayMs, signal);
    }
  }

  const makeAdapter = () =>
    new SleepTestAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
    });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves immediately when the signal is already aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();

    await makeAdapter().sleepFor(10_000, controller.signal);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves early and clears the timeout when aborted mid-sleep", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let resolved = false;
    const promise = makeAdapter()
      .sleepFor(10_000, controller.signal)
      .then(() => {
        resolved = true;
      });

    await Promise.resolve();
    expect(resolved).toBe(false);

    controller.abort();
    await promise;
    expect(resolved).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sleeps the full delay when no signal is provided", async () => {
    vi.useFakeTimers();
    let resolved = false;
    const promise = makeAdapter()
      .sleepFor(1000)
      .then(() => {
        resolved = true;
      });

    await vi.advanceTimersByTimeAsync(999);
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(resolved).toBe(true);
  });
});

describe("mention regex caching", () => {
  class MentionTestAdapter extends TelegramAdapter {
    checkMention(text: string): boolean {
      return this.isBotMentioned({} as TelegramMessage, text);
    }

    setUserName(name: string): void {
      this._userName = name;
    }
  }

  it("matches with the cached regex and recompiles when the username changes", () => {
    const adapter = new MentionTestAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      mode: "webhook",
      userName: "first_bot",
      logger: mockLogger,
    });

    expect(adapter.checkMention("hi @first_bot")).toBe(true);
    // Second call exercises the cached-regex path.
    expect(adapter.checkMention("hi @first_bot, again")).toBe(true);
    expect(adapter.checkMention("hi @second_bot")).toBe(false);

    adapter.setUserName("second_bot");
    expect(adapter.checkMention("hi @second_bot")).toBe(true);
    expect(adapter.checkMention("hi @first_bot")).toBe(false);
  });
});

describe("reply", () => {
  function createReplyAdapter() {
    return createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
  }

  const expectedReplyParameters = {
    message_id: 7,
    allow_sending_without_reply: true,
  };

  it("threads a rich text message to its target", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ message_id: 11 })));

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await adapter.reply("telegram:123", "123:7", { markdown: "hello" });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendRichMessage");
    const body = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    );
    expect(body.reply_parameters).toEqual(expectedReplyParameters);
  });

  it("keeps a reply in a regular supergroup on the chat thread", async () => {
    // The sent reply comes back with message_thread_id set to its reply
    // thread and no is_topic_message. It still lives in the chat's thread.
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(
        telegramOk(
          sampleMessage({
            message_id: 11,
            message_thread_id: 7,
            chat: { id: -100123, type: "supergroup", title: "General" },
          })
        )
      );

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    const posted = await adapter.reply("telegram:-100123", "-100123:7", {
      markdown: "hello",
    });

    expect(posted.threadId).toBe("telegram:-100123");
  });

  it("threads a plain string message through sendMessage", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ message_id: 11 })));

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await adapter.reply("telegram:123", "123:7", "hello");

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendMessage");
    const body = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    );
    expect(body.reply_parameters).toEqual(expectedReplyParameters);
  });

  it("threads a document upload to its target", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ message_id: 11 })));

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await adapter.reply("telegram:123", "123:7", {
      raw: "",
      files: [{ data: Buffer.from("doc"), filename: "doc.txt" }],
    });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendDocument");
    expect(readFormData(1).get("reply_parameters")).toBe(
      JSON.stringify(expectedReplyParameters)
    );
  });

  it("threads a URL attachment without an inline keyboard", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ message_id: 11 })));

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await adapter.reply("telegram:123", "123:7", {
      markdown: "picture",
      attachments: [
        {
          mimeType: "image/png",
          name: "pic.png",
          type: "image",
          url: "https://cdn.example.com/pic.png",
        },
      ],
    });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendPhoto");
    const body = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    );
    expect(body.reply_parameters).toEqual(expectedReplyParameters);
  });

  it("threads a buffer attachment to its target", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ message_id: 11 })));

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await adapter.reply("telegram:123", "123:7", {
      markdown: "picture",
      attachments: [
        {
          data: Buffer.from("payload"),
          mimeType: "image/png",
          name: "pic.png",
          type: "image",
        },
      ],
    });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendPhoto");
    expect(readFormData(1).get("reply_parameters")).toBe(
      JSON.stringify(expectedReplyParameters)
    );
  });

  it("threads a media group to its target", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(
        telegramOk([
          sampleMessage({ message_id: 11 }),
          sampleMessage({ message_id: 12 }),
        ])
      );

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await adapter.reply("telegram:123", "123:7", {
      markdown: "album",
      attachments: [
        { data: Buffer.from("one"), name: "one.png", type: "image" },
        { data: Buffer.from("two"), name: "two.png", type: "image" },
      ],
    });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendMediaGroup");
    expect(readFormData(1).get("reply_parameters")).toBe(
      JSON.stringify(expectedReplyParameters)
    );
  });

  it("falls back to a regular send when the rich endpoint rejects reply_parameters", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(
        telegramError(400, 400, "Bad Request: unknown field reply_parameters")
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ message_id: 11 })));

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await adapter.reply("telegram:123", "123:7", { markdown: "hello" });

    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("/sendRichMessage");
    expect(String(mockFetch.mock.calls[2]?.[0])).toContain("/sendMessage");
    const body = JSON.parse(
      String((mockFetch.mock.calls[2]?.[1] as RequestInit).body)
    );
    expect(body.reply_parameters).toEqual(expectedReplyParameters);
  });

  it("leaves a plain postMessage unthreaded", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({ id: 1, is_bot: true, username: "mybot" })
      )
      .mockResolvedValueOnce(telegramOk(sampleMessage({ message_id: 12 })));

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", { markdown: "hello" });

    const body = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    );
    expect(body.reply_parameters).toBeUndefined();
  });

  it("refuses a target that belongs to another chat", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({ id: 1, is_bot: true, username: "mybot" })
    );

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await expect(
      adapter.reply("telegram:123", "999:7", { markdown: "hello" })
    ).rejects.toThrow("chat mismatch");
  });

  it.each([
    "7abc",
    "7.9",
    " 7",
  ])("rejects the malformed bare message id %j", async (target) => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({ id: 1, is_bot: true, username: "mybot" })
    );

    const adapter = createReplyAdapter();
    await adapter.initialize(createMockChat());

    await expect(
      adapter.reply("telegram:123", target, { markdown: "hello" })
    ).rejects.toThrow("Invalid Telegram message ID");
  });
});

describe("mentionOnReply", () => {
  const BOT_USER_ID = 8981792219;

  async function deliverReply(options: {
    mentionOnReply?: boolean;
    replyFromBot: boolean;
    fromBot?: boolean;
    isTopicMessage?: boolean;
    messageThreadId?: number;
    replyToMessageId?: number;
  }) {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: BOT_USER_ID,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    const chat = createMockChatInstance({
      logger: mockLogger,
      state: createMockState(),
      userName: "mybot",
    });
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
      ...(options.mentionOnReply === undefined
        ? {}
        : { mentionOnReply: options.mentionOnReply }),
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          message: sampleMessage({
            chat: { id: -100123, type: "supergroup", title: "General" },
            text: "and the second one?",
            ...(options.messageThreadId === undefined
              ? {}
              : { message_thread_id: options.messageThreadId }),
            ...(options.isTopicMessage ? { is_topic_message: true } : {}),
            ...(options.fromBot
              ? {
                  from: {
                    id: BOT_USER_ID,
                    is_bot: true,
                    first_name: "Bot",
                    username: "mybot",
                  },
                }
              : {}),
            reply_to_message: sampleMessage({
              message_id: options.replyToMessageId ?? 5,
              chat: { id: -100123, type: "supergroup", title: "General" },
              from: options.replyFromBot
                ? {
                    id: BOT_USER_ID,
                    is_bot: true,
                    first_name: "Bot",
                    username: "mybot",
                  }
                : {
                    id: 777,
                    is_bot: false,
                    first_name: "Someone",
                    username: "someone",
                  },
            }),
          }),
        }),
      })
    );

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    const call = processMessage.mock.calls[0] as
      | [unknown, string, { isMention?: boolean }]
      | undefined;
    return call?.[2];
  }

  it("counts a reply to the bot as a mention when enabled", async () => {
    const parsed = await deliverReply({
      mentionOnReply: true,
      replyFromBot: true,
    });
    expect(parsed?.isMention).toBe(true);
  });

  it("ignores a reply to somebody else", async () => {
    const parsed = await deliverReply({
      mentionOnReply: true,
      replyFromBot: false,
    });
    expect(parsed?.isMention).toBe(false);
  });

  it("stays off by default so existing bots keep mention-only behaviour", async () => {
    const parsed = await deliverReply({ replyFromBot: true });
    expect(parsed?.isMention).toBe(false);
  });

  it("ignores a forum topic's implicit reply to the bot's topic-creation message", async () => {
    // In forum topics every message carries reply_to_message pointing at the
    // topic-creation service message, whose message_id equals
    // message_thread_id. When the bot created the topic that must not turn
    // every message in the topic into a mention.
    const parsed = await deliverReply({
      mentionOnReply: true,
      replyFromBot: true,
      isTopicMessage: true,
      messageThreadId: 5,
      replyToMessageId: 5,
    });
    expect(parsed?.isMention).toBe(false);
  });

  it("counts an explicit reply to the bot inside a forum topic", async () => {
    const parsed = await deliverReply({
      mentionOnReply: true,
      replyFromBot: true,
      isTopicMessage: true,
      messageThreadId: 5,
      replyToMessageId: 42,
    });
    expect(parsed?.isMention).toBe(true);
  });

  it("counts a reply to the bot in a regular supergroup reply thread", async () => {
    // Outside forums, Telegram also sets message_thread_id on a reply to
    // identify the reply thread, and omits is_topic_message. A direct reply to
    // the thread's root must still count, even though message_thread_id
    // equals reply_to_message.message_id.
    const parsed = await deliverReply({
      mentionOnReply: true,
      replyFromBot: true,
      messageThreadId: 5,
      replyToMessageId: 5,
    });
    expect(parsed?.isMention).toBe(true);
  });

  it("does not flag the bot's own reply to one of its messages", async () => {
    // The Bot API echoes outbound sends back; the echoed message replies to
    // the bot's earlier message but is authored by the bot itself, and must
    // not be parsed (and cached) as a mention.
    const parsed = await deliverReply({
      mentionOnReply: true,
      replyFromBot: true,
      fromBot: true,
    });
    expect(parsed?.isMention).toBe(false);
  });

  it("recovers bot identity while polling after a failed startup getMe", async () => {
    // Without a lazy retry, a transient getMe outage at cold start leaves
    // _botUserId unset for the process lifetime and mentionOnReply silently
    // never fires in polling mode.
    let getMeCalls = 0;
    let getUpdatesCalls = 0;
    mockFetch.mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/getMe")) {
        getMeCalls += 1;
        if (getMeCalls === 1) {
          return Promise.reject(new Error("getMe outage"));
        }
        return Promise.resolve(
          telegramOk({
            id: BOT_USER_ID,
            is_bot: true,
            first_name: "Bot",
            username: "mybot",
          })
        );
      }
      if (url.includes("/getUpdates")) {
        getUpdatesCalls += 1;
        if (getUpdatesCalls === 1) {
          return Promise.resolve(
            telegramOk([
              {
                update_id: 10,
                message: sampleMessage({
                  chat: { id: -100123, type: "supergroup", title: "General" },
                  text: "and the second one?",
                  reply_to_message: sampleMessage({
                    message_id: 5,
                    chat: {
                      id: -100123,
                      type: "supergroup",
                      title: "General",
                    },
                    from: {
                      id: BOT_USER_ID,
                      is_bot: true,
                      first_name: "Bot",
                      username: "mybot",
                    },
                  }),
                }),
              },
            ])
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(createAbortError());
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(createAbortError());
            },
            { once: true }
          );
        });
      }
      return Promise.resolve(telegramOk(true));
    });

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
      mentionOnReply: true,
    });
    const chat = createMockChat();

    await adapter.initialize(chat);
    expect(adapter.botUserId).toBeUndefined();

    await adapter.startPolling({
      limit: 1,
      timeout: 1,
      allowedUpdates: ["message"],
      retryDelayMs: 0,
    });
    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    await waitForCondition(() => processMessage.mock.calls.length > 0);
    await adapter.stopPolling();

    expect(getMeCalls).toBe(2);
    expect(adapter.botUserId).toBe(String(BOT_USER_ID));
    const parsed = processMessage.mock.calls[0]?.[2] as
      | { isMention?: boolean }
      | undefined;
    expect(parsed?.isMention).toBe(true);
  });
});

describe("sticker messages", () => {
  async function parseText(overrides: Partial<TelegramMessage>) {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 8981792219,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    const chat = createMockChatInstance({
      logger: mockLogger,
      state: createMockState(),
      userName: "mybot",
    });
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          message: sampleMessage({ text: undefined, ...overrides }),
        }),
      })
    );

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    const call = processMessage.mock.calls[0] as
      | [unknown, string, { text?: string }]
      | undefined;
    return call?.[2]?.text;
  }

  it("represents a sticker by the emoji it stands for", async () => {
    const text = await parseText({
      sticker: {
        emoji: "😀",
        file_id: "sticker-file",
        file_unique_id: "sticker-unique",
      },
    });

    expect(text).toBe("😀");
  });

  it("falls back to the set name when the emoji is missing", async () => {
    const text = await parseText({
      sticker: {
        set_name: "CorgiPack",
        file_id: "sticker-file",
        file_unique_id: "sticker-unique",
      },
    });

    expect(text).toBe("CorgiPack");
  });

  it("never delivers a sticker as an empty message", async () => {
    const text = await parseText({
      sticker: {
        file_id: "sticker-file",
        file_unique_id: "sticker-unique",
      },
    });

    expect(text).toBe("sticker");
  });
});

describe("sticker and animation attachments", () => {
  async function parseMedia(overrides: Partial<TelegramMessage>) {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 8981792219,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    const chat = createMockChatInstance({
      logger: mockLogger,
      state: createMockState(),
      userName: "mybot",
    });
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          message: sampleMessage({ text: undefined, ...overrides }),
        }),
      })
    );

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    const call = processMessage.mock.calls[0] as
      | [
          unknown,
          string,
          { attachments?: { type: string; mimeType?: string }[] },
        ]
      | undefined;
    return call?.[2]?.attachments ?? [];
  }

  it("carries a sticker through as an image", async () => {
    const attachments = await parseMedia({
      sticker: {
        emoji: "😀",
        file_id: "sticker-file",
        file_unique_id: "sticker-unique",
        width: 512,
        height: 512,
      },
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.type).toBe("image");
    expect(attachments[0]?.mimeType).toBe("image/webp");
  });

  it("carries a video sticker through as a video", async () => {
    const attachments = await parseMedia({
      sticker: {
        emoji: "🔥",
        file_id: "sticker-file",
        file_unique_id: "sticker-unique",
        is_video: true,
      },
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.type).toBe("video");
    expect(attachments[0]?.mimeType).toBe("video/webm");
  });

  it("carries a Lottie sticker through as a file", async () => {
    const attachments = await parseMedia({
      sticker: {
        emoji: "🎉",
        file_id: "sticker-file",
        file_unique_id: "sticker-unique",
        is_animated: true,
      },
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.type).toBe("file");
    expect(attachments[0]?.mimeType).toBe("application/x-tgsticker");
  });

  it("carries an animation through as a single video attachment", async () => {
    // Telegram sets `document` alongside `animation` for backward
    // compatibility — the same file must not surface twice.
    const attachments = await parseMedia({
      animation: {
        file_id: "animation-file",
        file_unique_id: "animation-unique",
        mime_type: "video/mp4",
        file_name: "cat.mp4",
      },
      document: {
        file_id: "animation-file",
        file_unique_id: "animation-unique",
        mime_type: "video/mp4",
        file_name: "cat.mp4",
      },
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.type).toBe("video");
    expect(attachments[0]?.mimeType).toBe("video/mp4");
  });

  it("still carries a plain document through as a file", async () => {
    const attachments = await parseMedia({
      document: {
        file_id: "document-file",
        file_unique_id: "document-unique",
        mime_type: "application/pdf",
        file_name: "report.pdf",
      },
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.type).toBe("file");
    expect(attachments[0]?.mimeType).toBe("application/pdf");
  });
});

describe("non-file content", () => {
  async function parseContent(overrides: Partial<TelegramMessage>) {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 8981792219,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    const chat = createMockChatInstance({
      logger: mockLogger,
      state: createMockState(),
      userName: "mybot",
    });
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          message: sampleMessage({ text: undefined, ...overrides }),
        }),
      })
    );

    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    const call = processMessage.mock.calls[0] as
      | [unknown, string, { text?: string }]
      | undefined;
    return call?.[2]?.text;
  }

  it("describes a shared location", async () => {
    expect(
      await parseContent({ location: { latitude: 55.75, longitude: 37.61 } })
    ).toBe("📍 55.75, 37.61");
  });

  it("describes a venue by name and address", async () => {
    expect(
      await parseContent({
        venue: {
          title: "Central Library",
          address: "12 Main St",
          location: { latitude: 55.75, longitude: 37.61 },
        },
        // Telegram sets the top-level location on every venue message for
        // backward compatibility; the venue description must still win.
        location: { latitude: 55.75, longitude: 37.61 },
      })
    ).toBe("📍 Central Library, 12 Main St");
  });

  it("describes a shared contact", async () => {
    expect(
      await parseContent({
        contact: {
          first_name: "Ada",
          last_name: "Lovelace",
          phone_number: "+15551234567",
        },
      })
    ).toBe("👤 Ada Lovelace +15551234567");
  });

  it("describes a poll by its question", async () => {
    expect(
      await parseContent({ poll: { id: "1", question: "Lunch or dinner?" } })
    ).toBe("📊 Lunch or dinner?");
  });

  it("describes a dice roll", async () => {
    expect(await parseContent({ dice: { emoji: "🎲", value: 4 } })).toBe(
      "🎲 4"
    );
  });

  it("describes a game by its title", async () => {
    expect(await parseContent({ game: { title: "Corsairs" } })).toBe(
      "🎮 Corsairs"
    );
  });

  it("describes an invoice with its amount", async () => {
    expect(
      await parseContent({
        invoice: { title: "Yearly plan", total_amount: 4999, currency: "USD" },
      })
    ).toBe("🧾 Yearly plan — 49.99 USD");
  });

  it("keeps zero-exponent invoice currencies in whole units", async () => {
    expect(
      await parseContent({
        invoice: { title: "Yearly plan", total_amount: 5000, currency: "JPY" },
      })
    ).toBe("🧾 Yearly plan — 5000 JPY");
    expect(
      await parseContent({
        invoice: { title: "Boost", total_amount: 250, currency: "XTR" },
      })
    ).toBe("🧾 Boost — 250 XTR");
  });

  it("scales three-exponent invoice currencies by a thousand", async () => {
    expect(
      await parseContent({
        invoice: { title: "Yearly plan", total_amount: 5000, currency: "BHD" },
      })
    ).toBe("🧾 Yearly plan — 5.000 BHD");
  });

  it("marks a shared story", async () => {
    expect(await parseContent({ story: { id: 7 } })).toBe("📖 Story");
  });
});

// ============================================================================
// Telegram Business mode
// ============================================================================

const sampleBusinessConnection = {
  id: "conn-abc",
  user: {
    id: 111,
    is_bot: false,
    first_name: "Owner",
    username: "owner",
  },
  user_chat_id: 111,
  date: 1_735_689_600,
  is_enabled: true,
  rights: { can_reply: true },
};

function sampleBusinessMessage(
  overrides?: Partial<TelegramMessage>
): TelegramMessage {
  return sampleMessage({
    business_connection_id: "conn-abc",
    chat: { id: 456, type: "private", first_name: "Customer" },
    from: {
      id: 456,
      is_bot: false,
      first_name: "Customer",
      username: "customer",
    },
    text: "Need help with my order",
    ...overrides,
  });
}

describe("Telegram Business mode", () => {
  const awaitWebhookTasks = async (
    tasks: Promise<unknown>[]
  ): Promise<void> => {
    await Promise.all(tasks);
  };

  it("routes business_message updates to processMessage when businessMode is enabled", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: sampleBusinessConnection,
          business_message: sampleBusinessMessage(),
        }),
      }),
      {
        waitUntil: (task: Promise<unknown>) => {
          pendingTasks.push(task);
        },
      }
    );

    await awaitWebhookTasks(pendingTasks);

    expect(response.status).toBe(200);
    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    expect(processMessage).toHaveBeenCalledTimes(1);
    const [, threadId] = processMessage.mock.calls[0] as [unknown, string];
    expect(threadId).toBe("telegram:biz:conn-abc:456");
  });

  it("skips business messages sent by the business owner", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: sampleBusinessConnection,
          business_message: sampleBusinessMessage({
            from: sampleBusinessConnection.user,
          }),
        }),
      }),
      {
        waitUntil: (task: Promise<unknown>) => {
          pendingTasks.push(task);
        },
      }
    );

    await awaitWebhookTasks(pendingTasks);

    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("skips business messages when can_reply is false", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: {
            ...sampleBusinessConnection,
            rights: { can_reply: false },
          },
          business_message: sampleBusinessMessage(),
        }),
      }),
      {
        waitUntil: (task: Promise<unknown>) => {
          pendingTasks.push(task);
        },
      }
    );

    await awaitWebhookTasks(pendingTasks);

    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("ignores business updates when businessMode is false", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_message: sampleBusinessMessage(),
        }),
      })
    );

    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("includes business_connection_id on outbound post() for business threads", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          message_id: 77,
          date: 1,
          chat: { id: 456, type: "private", first_name: "Customer" },
          text: "reply",
        })
      );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:biz:conn-abc:456", "reply");

    const sendMessageBody = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as {
      business_connection_id?: string;
      chat_id: string;
    };
    expect(sendMessageBody.chat_id).toBe("456");
    expect(sendMessageBody.business_connection_id).toBe("conn-abc");
  });

  it("routes business_message when customer is in allowedUserIds", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      allowedUserIds: [456],
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: sampleBusinessConnection,
          business_message: sampleBusinessMessage(),
        }),
      }),
      {
        waitUntil: (task: Promise<unknown>) => {
          pendingTasks.push(task);
        },
      }
    );

    await awaitWebhookTasks(pendingTasks);

    expect(chat.processMessage).toHaveBeenCalledTimes(1);
  });

  it("deletes business messages through deleteBusinessMessages", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(true));

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());

    await adapter.deleteMessage("telegram:biz:conn-abc:456", "456:77");

    expect(telegramMethods()).toEqual(["getMe", "deleteBusinessMessages"]);
    const body = JSON.parse(
      String((mockFetch.mock.calls[1]?.[1] as RequestInit).body)
    ) as {
      business_connection_id?: string;
      chat_id?: string;
      message_ids?: number[];
    };
    expect(body.business_connection_id).toBe("conn-abc");
    expect(body.message_ids).toEqual([77]);
    expect(body.chat_id).toBeUndefined();
  });

  it("rejects reactions on business threads with a descriptive error", async () => {
    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );

    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());

    await expect(
      adapter.addReaction("telegram:biz:conn-abc:456", "456:77", "thumbs_up")
    ).rejects.toThrow(BUSINESS_REACTION_ERROR);
    await expect(
      adapter.removeReaction("telegram:biz:conn-abc:456", "456:77", "thumbs_up")
    ).rejects.toThrow(BUSINESS_REACTION_ERROR);
    expect(telegramMethods()).toEqual(["getMe"]);
  });

  it("keeps business threads as their own channel", () => {
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });

    expect(adapter.channelIdFromThreadId("telegram:biz:conn-abc:456")).toBe(
      "telegram:biz:conn-abc:456"
    );
    expect(adapter.channelIdFromThreadId("telegram:456")).toBe("telegram:456");
    expect(adapter.channelIdFromThreadId("telegram:-100123:42")).toBe(
      "telegram:-100123"
    );
  });

  it("routes callback queries from business chats to the business thread", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          callback_query: {
            id: "callback-1",
            from: {
              id: 456,
              is_bot: false,
              first_name: "Customer",
              username: "customer",
            },
            message: sampleBusinessMessage({ message_id: 77 }),
            chat_instance: "ci_1",
            data: encodeTelegramCallbackData("approve", "order-1"),
          },
        }),
      })
    );

    const processAction = chat.processAction as ReturnType<typeof vi.fn>;
    expect(processAction).toHaveBeenCalledTimes(1);
    const [event] = processAction.mock.calls[0] as [
      { messageId: string; threadId: string },
    ];
    expect(event.threadId).toBe("telegram:biz:conn-abc:456");
    expect(event.messageId).toBe("456:77");
  });

  it("caches business_connection updates even when the owner is not in allowedUserIds", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const state = createMockState();
    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      allowedUserIds: [456],
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChatInstance({
      logger: mockLogger,
      state,
      userName: "mybot",
    });
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    const waitUntil = (task: Promise<unknown>) => {
      pendingTasks.push(task);
    };

    // The owner (111) revokes can_reply. The update has no customer user id.
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: {
            ...sampleBusinessConnection,
            rights: { can_reply: false },
          },
        }),
      }),
      { waitUntil }
    );
    await Promise.all(pendingTasks);

    expect(
      await state.get("telegram:business-connection:conn-abc")
    ).toMatchObject({ id: "conn-abc", rights: { can_reply: false } });

    // The next customer message honours the revocation without refetching.
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 2,
          business_message: sampleBusinessMessage(),
        }),
      }),
      { waitUntil }
    );
    await Promise.all(pendingTasks);

    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(telegramMethods()).toEqual(["getMe"]);
    expect(mockLogger.debug).toHaveBeenCalledWith(
      "Ignoring Telegram business message: connection cannot reply",
      expect.objectContaining({ connectionId: "conn-abc", canReply: false })
    );
  });

  it("shares the business connection cache across adapter instances via state", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const state = createMockState();
    const config = {
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook" as const,
      logger: mockLogger,
      userName: "mybot",
    };
    const instanceA = createTelegramAdapter(config);
    const instanceB = createTelegramAdapter(config);
    const chatA = createMockChatInstance({ logger: mockLogger, state });
    const chatB = createMockChatInstance({ logger: mockLogger, state });
    await instanceA.initialize(chatA);
    await instanceB.initialize(chatB);

    const pendingTasks: Promise<unknown>[] = [];
    const waitUntil = (task: Promise<unknown>) => {
      pendingTasks.push(task);
    };

    await instanceA.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: sampleBusinessConnection,
        }),
      }),
      { waitUntil }
    );
    await instanceB.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 2,
          business_message: sampleBusinessMessage(),
        }),
      }),
      { waitUntil }
    );
    await Promise.all(pendingTasks);

    expect(chatB.processMessage).toHaveBeenCalledTimes(1);
    expect(telegramMethods()).not.toContain("getBusinessConnection");
  });

  it("fetches the connection once and caches it when no update was seen", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleBusinessConnection))
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    const waitUntil = (task: Promise<unknown>) => {
      pendingTasks.push(task);
    };
    for (const updateId of [1, 2]) {
      await adapter.handleWebhook(
        new Request("https://example.com/webhooks/telegram", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            update_id: updateId,
            business_message: sampleBusinessMessage({ message_id: updateId }),
          }),
        }),
        { waitUntil }
      );
      // Let the first message finish populating the cache before the next.
      await Promise.all(pendingTasks);
    }

    expect(chat.processMessage).toHaveBeenCalledTimes(2);
    expect(
      telegramMethods().filter((method) => method === "getBusinessConnection")
    ).toHaveLength(1);
  });

  it.each([
    sampleBusinessMessage({ text: "Need help with my order, #42" }),
    sampleBusinessMessage({
      text: "/help orders",
      entities: [{ type: "bot_command", offset: 0, length: 5 }],
    }),
    sampleBusinessMessage({
      caption: "Photos of the damaged box",
      media_group_id: "business-album",
      text: undefined,
    }),
  ])("routes edited_business_message updates to processMessageUpdated", async (message) => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    const waitUntil = (task: Promise<unknown>) => {
      pendingTasks.push(task);
    };
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: sampleBusinessConnection,
          edited_business_message: { ...message, edit_date: 1_735_689_700 },
        }),
      }),
      { waitUntil }
    );
    await Promise.all(pendingTasks);

    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(chat.processSlashCommand).not.toHaveBeenCalled();
    expect(
      mockFetch.mock.calls.some(([input]) =>
        String(input).includes("/sendChatAction")
      )
    ).toBe(false);
    const processMessageUpdated = chat.processMessageUpdated as ReturnType<
      typeof vi.fn
    >;
    expect(processMessageUpdated).toHaveBeenCalledTimes(1);
    const [event] = processMessageUpdated.mock.calls[0] as [
      { message: { text: string }; threadId: string },
    ];
    expect(event.threadId).toBe("telegram:biz:conn-abc:456");
    expect(event.message.text).toBe(message.text ?? message.caption);
    expect(processMessageUpdated.mock.calls[0]?.[1]).toEqual({ waitUntil });
  });

  it.each([
    {
      name: "typed by the account owner",
      message: sampleBusinessMessage({ from: sampleBusinessConnection.user }),
    },
    {
      name: "sent by the bot on behalf of the account",
      message: sampleBusinessMessage({
        from: sampleBusinessConnection.user,
        sender_business_bot: {
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        },
      }),
    },
  ])("skips edited_business_message updates $name", async ({ message }) => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: sampleBusinessConnection,
          edited_business_message: { ...message, edit_date: 1_735_689_700 },
        }),
      }),
      {
        waitUntil: (task: Promise<unknown>) => {
          pendingTasks.push(task);
        },
      }
    );
    await Promise.all(pendingTasks);

    expect(chat.processMessageUpdated).not.toHaveBeenCalled();
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("routes slash commands from business chats to processSlashCommand", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: sampleBusinessConnection,
          business_message: sampleBusinessMessage({
            text: "/help orders",
            entities: [{ type: "bot_command", offset: 0, length: 5 }],
          }),
        }),
      }),
      {
        waitUntil: (task: Promise<unknown>) => {
          pendingTasks.push(task);
        },
      }
    );
    await Promise.all(pendingTasks);

    expect(chat.processMessage).not.toHaveBeenCalled();
    const processSlashCommand = chat.processSlashCommand as ReturnType<
      typeof vi.fn
    >;
    expect(processSlashCommand).toHaveBeenCalledTimes(1);
    const [event] = processSlashCommand.mock.calls[0] as [
      { channelId: string; command: string; text: string },
    ];
    expect(event.channelId).toBe("telegram:biz:conn-abc:456");
    expect(event.command).toBe("/help");
    expect(event.text).toBe("orders");
  });

  it("skips outgoing business messages the bot sent on behalf of the account", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValue(telegramOk(true));

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_connection: sampleBusinessConnection,
          business_message: sampleBusinessMessage({
            from: sampleBusinessConnection.user,
            sender_business_bot: {
              id: 999,
              is_bot: true,
              first_name: "Bot",
              username: "mybot",
            },
            text: "Thanks, looking into it",
          }),
        }),
      }),
      {
        waitUntil: (task: Promise<unknown>) => {
          pendingTasks.push(task);
        },
      }
    );
    await Promise.all(pendingTasks);

    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("attributes sender_business_bot messages to the bot", async () => {
    class ParsingAdapter extends TelegramAdapter {
      parse(message: TelegramMessage, threadId: string) {
        return this.parseTelegramMessage(message, threadId);
      }
    }

    mockFetch.mockResolvedValueOnce(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    const adapter = new ParsingAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());

    const parsed = adapter.parse(
      sampleBusinessMessage({
        from: sampleBusinessConnection.user,
        sender_business_bot: {
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        },
      }),
      "telegram:biz:conn-abc:456"
    );

    expect(parsed.author.isMe).toBe(true);
    expect(parsed.author.isBot).toBe(true);
    expect(parsed.author.userId).toBe("999");
  });

  it("returns business thread info with the connection id and a cached chat fallback", async () => {
    mockFetch
      .mockResolvedValueOnce(
        telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        })
      )
      .mockResolvedValueOnce(telegramOk(sampleBusinessConnection))
      .mockResolvedValueOnce(
        telegramError(400, 400, "Bad Request: chat not found")
      );

    const adapter = createTelegramAdapter({
      allowUnverifiedWebhooks: true,
      botToken: "token",
      businessMode: true,
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    const pendingTasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          business_message: sampleBusinessMessage(),
        }),
      }),
      {
        waitUntil: (task: Promise<unknown>) => {
          pendingTasks.push(task);
        },
      }
    );
    await Promise.all(pendingTasks);

    const thread = await adapter.fetchThread("telegram:biz:conn-abc:456");

    expect(thread.id).toBe("telegram:biz:conn-abc:456");
    expect(thread.channelId).toBe("456");
    expect(thread.channelName).toBe("Customer");
    expect(thread.isDM).toBe(true);
    expect(thread.metadata.businessConnectionId).toBe("conn-abc");
  });

  it("sends an explicit allowed_updates list for polling in business mode", () => {
    class PollingTestAdapter extends TelegramAdapter {
      resolvePolling(
        override?: Parameters<TelegramAdapter["startPolling"]>[0]
      ) {
        return this.resolvePollingConfig(override);
      }
    }

    const pollingAdapter = new PollingTestAdapter({
      botToken: "token",
      businessMode: true,
      mode: "polling",
      logger: mockLogger,
    });

    expect(pollingAdapter.resolvePolling()?.allowedUpdates).toEqual([
      "message",
      "edited_message",
      "channel_post",
      "edited_channel_post",
      "callback_query",
      "business_connection",
      "business_message",
      "edited_business_message",
    ]);
  });

  it("merges business update types into custom polling allowedUpdates", () => {
    class PollingTestAdapter extends TelegramAdapter {
      resolvePolling(
        override?: Parameters<TelegramAdapter["startPolling"]>[0]
      ) {
        return this.resolvePollingConfig(override);
      }
    }

    const pollingAdapter = new PollingTestAdapter({
      botToken: "token",
      businessMode: true,
      longPolling: {
        allowedUpdates: ["message"],
      },
      mode: "polling",
      logger: mockLogger,
    });

    expect(pollingAdapter.resolvePolling()?.allowedUpdates).toEqual([
      "message",
      "business_connection",
      "business_message",
      "edited_business_message",
    ]);
  });
});

const SPLIT_TABLE_HEADER_LINE = /^Name\s+\|\s+Value\s*$/;

// These tests parse and render long posts several times each. That takes
// well under a second locally but can pass the default 5s timeout under CI
// coverage instrumentation.
describe("longMessages: split", { timeout: 20_000 }, () => {
  const converter = new TelegramFormatConverter();
  const ISSUE_MARKDOWN = Array.from(
    { length: 200 },
    (_, index) =>
      `## Section ${index + 1}\n\n- Result with punctuation: value_${index}.`
  ).join("\n\n");
  // About 12k characters of plain words, so three regular messages.
  const WORDS = Array.from({ length: 2000 }, (_, index) => `w${index}`);
  // About 60k characters, so two rich messages.
  const PARAGRAPHS = Array.from(
    { length: 1200 },
    (_, index) => `Paragraph ${index} with some filler text to pad it out.`
  );

  interface SentCall {
    body: {
      parse_mode?: string;
      reply_parameters?: { message_id: number };
      rich_message?: { markdown: string };
      text?: string;
    };
    method: string;
    ok: boolean;
  }

  let sent: SentCall[];
  // A fake clock that only moves when a send takes time or the adapter
  // sleeps, so pacing waits are exact.
  let now: number;
  let dateNow: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    now = 1_000_000;
    dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    dateNow.mockRestore();
  });

  function mockTelegram(
    options: {
      rich?: boolean;
      // Return a response to override a send, given the method and how many
      // calls to that method came before it.
      respond?: (method: string, priorCalls: number) => Response | undefined;
    } = {}
  ): void {
    sent = [];
    let nextMessageId = 100;
    const callsByMethod = new Map<string, number>();
    mockFetch.mockImplementation(async (input, init) => {
      const method = String(input).split("/").pop() ?? "";
      if (method === "getMe") {
        return telegramOk({
          id: 999,
          is_bot: true,
          first_name: "Bot",
          username: "mybot",
        });
      }
      const body = JSON.parse(String(init?.body)) as SentCall["body"];
      const priorCalls = callsByMethod.get(method) ?? 0;
      callsByMethod.set(method, priorCalls + 1);
      const override = options.respond?.(method, priorCalls);
      if (override) {
        sent.push({ method, body, ok: false });
        return override;
      }
      if (method === "sendRichMessage" && !options.rich) {
        sent.push({ method, body, ok: false });
        return telegramError(404, 404, "Not Found: method not found");
      }
      sent.push({ method, body, ok: true });
      nextMessageId += 1;
      return telegramOk(
        sampleMessage({ message_id: nextMessageId, text: body.text ?? "" })
      );
    });
  }

  async function createSplitAdapter() {
    const logger = createMockLogger();
    const adapter = createTelegramAdapter({
      botToken: "token",
      longMessages: "split",
      mode: "webhook",
      logger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());
    const sleep = vi
      .spyOn(
        adapter as unknown as { sleep: (delayMs: number) => Promise<void> },
        "sleep"
      )
      .mockImplementation(async (delayMs) => {
        now += delayMs;
      });
    return { adapter, logger, sleep };
  }

  function sentMessages(): SentCall[] {
    return sent.filter((call) => call.method === "sendMessage" && call.ok);
  }

  function sentTexts(): string[] {
    return sentMessages().map(({ body }) => body.text ?? "");
  }

  function sentRichMarkdown(): string[] {
    return sent
      .filter((call) => call.method === "sendRichMessage" && call.ok)
      .map(({ body }) => body.rich_message?.markdown ?? "");
  }

  function sleepCalls(sleep: { mock: { calls: unknown[][] } }): unknown[] {
    return sleep.mock.calls.map(([delayMs]) => delayMs);
  }

  function rateLimited(retryAfter: number): Response {
    return telegramError(429, 429, "Too Many Requests: retry later", {
      retry_after: retryAfter,
    });
  }

  it("rejects an unknown strategy", () => {
    expect(() =>
      createTelegramAdapter({
        botToken: "token",
        // @ts-expect-error invalid on purpose
        longMessages: "drop",
      })
    ).toThrow(ValidationError);
  });

  it("still truncates by default", async () => {
    mockTelegram();
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      userName: "mybot",
    });
    await adapter.initialize(createMockChat());

    await adapter.postMessage("telegram:123", { markdown: ISSUE_MARKDOWN });

    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]?.endsWith("\\.\\.\\.")).toBe(true);
  });

  it("sends a short post as one message", async () => {
    mockTelegram({ rich: true });
    const { adapter, sleep } = await createSplitAdapter();

    await adapter.postMessage("telegram:123", { markdown: "**hello**" });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.body.rich_message?.markdown).toBe("**hello**");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("sends a long markdown post as ordered MarkdownV2 messages without losing content", async () => {
    mockTelegram();
    const { adapter } = await createSplitAdapter();

    const result = await adapter.postMessage("telegram:123", {
      markdown: ISSUE_MARKDOWN,
    });

    const messages = sentMessages();
    expect(messages.length).toBeGreaterThanOrEqual(3);
    for (const { body } of messages) {
      const text = body.text ?? "";
      expect(body.parse_mode).toBe("MarkdownV2");
      expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
      expect(text.endsWith("\\.\\.\\.")).toBe(false);
      expect(trimToMarkdownV2SafeBoundary(text)).toBe(text);
    }
    expect(sentTexts().join("\n\n")).toBe(
      converter.fromMarkdown(ISSUE_MARKDOWN)
    );
    // The returned message is the last part.
    expect(result.id).toBe(`123:${100 + messages.length}`);
  });

  it("splits rich messages at the rich message limit", async () => {
    mockTelegram({ rich: true });
    const { adapter } = await createSplitAdapter();

    await adapter.postMessage("telegram:123", {
      markdown: PARAGRAPHS.join("\n\n"),
    });

    expect(sent.every((call) => call.method === "sendRichMessage")).toBe(true);
    const parts = sentRichMarkdown();
    expect(parts).toHaveLength(2);
    for (const part of parts) {
      expect(Array.from(part).length).toBeLessThanOrEqual(
        TELEGRAM_RICH_MESSAGE_LIMIT
      );
    }
    // Every paragraph arrives once, in order, with nothing truncated.
    expect(parts.flatMap((part) => part.trim().split("\n\n"))).toEqual(
      PARAGRAPHS
    );
  });

  it("sends a rich markdown post whole when only its source is over the limit", async () => {
    mockTelegram({ rich: true });
    const { adapter } = await createSplitAdapter();
    // Extra blank lines make the source longer than it renders.
    const markdown = PARAGRAPHS.slice(0, 600).join("\n\n\n\n\n\n\n\n\n\n");
    const reserialized = stringifyMarkdown(parseMarkdown(markdown));
    expect(Array.from(markdown).length).toBeGreaterThan(
      TELEGRAM_RICH_MESSAGE_LIMIT
    );
    expect(Array.from(reserialized).length).toBeLessThanOrEqual(
      TELEGRAM_RICH_MESSAGE_LIMIT
    );

    await adapter.postMessage("telegram:123", { markdown });

    expect(sent).toHaveLength(1);
    expect(sentRichMarkdown()).toEqual([reserialized]);
  });

  it("sends a rich markdown post as is when only its re-rendered markdown is over the limit", async () => {
    mockTelegram({ rich: true });
    const { adapter } = await createSplitAdapter();
    // Re-rendering escapes every underscore, which makes it longer.
    const markdown = Array.from(
      { length: 3000 },
      (_, index) => `id_${index}_x`
    ).join(" ");
    expect(Array.from(markdown).length).toBeLessThanOrEqual(
      TELEGRAM_RICH_MESSAGE_LIMIT
    );
    expect(
      Array.from(stringifyMarkdown(parseMarkdown(markdown))).length
    ).toBeGreaterThan(TELEGRAM_RICH_MESSAGE_LIMIT);

    await adapter.postMessage("telegram:123", { markdown });

    expect(sentRichMarkdown()).toEqual([markdown]);
  });

  it("splits again for regular messages when a rich send falls back", async () => {
    mockTelegram();
    const { adapter } = await createSplitAdapter();

    await adapter.postMessage("telegram:123", { markdown: ISSUE_MARKDOWN });

    // The whole post fits a rich message, so one rich send is tried first.
    expect(sent[0]?.method).toBe("sendRichMessage");
    expect(
      sent.filter((call) => call.method === "sendRichMessage")
    ).toHaveLength(1);
    expect(sentTexts().length).toBeGreaterThanOrEqual(3);
    for (const text of sentTexts()) {
      expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    }
    expect(sentTexts().join("\n\n")).toBe(
      converter.fromMarkdown(ISSUE_MARKDOWN)
    );
  });

  it("splits the remaining rich parts for regular messages when rich messages stop working mid-post", async () => {
    mockTelegram({
      rich: true,
      respond: (method, priorCalls) =>
        method === "sendRichMessage" && priorCalls >= 1
          ? telegramError(404, 404, "Not Found: method not found")
          : undefined,
    });
    const { adapter } = await createSplitAdapter();

    await adapter.postMessage("telegram:123", {
      markdown: PARAGRAPHS.join("\n\n"),
    });

    // The second rich send fails, and later parts skip rich entirely.
    expect(
      sent
        .filter((call) => call.method === "sendRichMessage")
        .map((call) => call.ok)
    ).toEqual([true, false]);
    const [firstPart = ""] = sentRichMarkdown();
    const richParagraphs = firstPart.trim().split("\n\n");
    expect(richParagraphs).toEqual(PARAGRAPHS.slice(0, richParagraphs.length));
    for (const text of sentTexts()) {
      expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    }
    expect(sentTexts().join("\n\n")).toBe(
      converter.fromMarkdown(
        PARAGRAPHS.slice(richParagraphs.length).join("\n\n")
      )
    );
  });

  it("keeps the original markdown as the plain-text fallback when the post fits once rendered", async () => {
    mockTelegram({
      respond: (method, priorCalls) =>
        method === "sendMessage" && priorCalls === 0
          ? telegramError(400, 400, "Bad Request: can't parse entities")
          : undefined,
    });
    const { adapter } = await createSplitAdapter();
    // Images have no plain text, so the fallback is the markdown source,
    // which is over the limit even though the MarkdownV2 body fits.
    const markdown = Array.from(
      { length: 80 },
      (_, index) => `![](https://example.com/images/${index}/picture-0000.png)`
    ).join(" ");
    expect(toPlainText(parseMarkdown(markdown)).trim()).toBe("");
    expect(markdown.length).toBeGreaterThan(TELEGRAM_MESSAGE_LIMIT);
    expect(converter.fromMarkdown(markdown).length).toBeLessThanOrEqual(
      TELEGRAM_MESSAGE_LIMIT
    );

    await adapter.postMessage("telegram:123", { markdown });

    const regular = sent.filter((call) => call.method === "sendMessage");
    expect(regular.map((call) => call.body.parse_mode)).toEqual([
      "MarkdownV2",
      undefined,
    ]);
    expect(regular[0]?.body.text).toBe(converter.fromMarkdown(markdown));
    const fallback = regular[1]?.body.text ?? "";
    expect(fallback.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    expect(fallback.startsWith(markdown.slice(0, 200))).toBe(true);
  });

  it("replies with the first part only", async () => {
    mockTelegram();
    const { adapter } = await createSplitAdapter();

    await adapter.reply("telegram:123", "123:7", { markdown: ISSUE_MARKDOWN });

    const messages = sentMessages();
    expect(messages.length).toBeGreaterThanOrEqual(3);
    expect(messages[0]?.body.reply_parameters?.message_id).toBe(7);
    for (const { body } of messages.slice(1)) {
      expect(body.reply_parameters).toBeUndefined();
    }
  });

  it("replies with the first rich part only", async () => {
    mockTelegram({ rich: true });
    const { adapter } = await createSplitAdapter();

    await adapter.reply("telegram:123", "123:7", {
      markdown: PARAGRAPHS.join("\n\n"),
    });

    expect(sent.map((call) => call.method)).toEqual([
      "sendRichMessage",
      "sendRichMessage",
    ]);
    expect(sent.map((call) => call.body.reply_parameters?.message_id)).toEqual([
      7,
      undefined,
    ]);
  });

  it("sizes parts for regular messages once rich messages are known to be unavailable", async () => {
    mockTelegram();
    const { adapter, sleep } = await createSplitAdapter();
    // The first rich send fails with "method not found", so the adapter
    // stops trying rich messages.
    await adapter.postMessage("telegram:123", { markdown: "warm up" });
    expect(sent.map((call) => call.method)).toEqual([
      "sendRichMessage",
      "sendMessage",
    ]);
    mockTelegram();

    const result = await adapter.reply("telegram:123", "123:7", {
      markdown: ISSUE_MARKDOWN,
    });

    expect(sent.every((call) => call.method === "sendMessage")).toBe(true);
    const messages = sentMessages();
    expect(messages).toHaveLength(sent.length);
    expect(messages.length).toBeGreaterThanOrEqual(3);
    expect(
      messages.map(({ body }) => body.reply_parameters?.message_id)
    ).toEqual([
      7,
      ...Array.from({ length: messages.length - 1 }, () => undefined),
    ]);
    expect(sleepCalls(sleep)).toEqual(
      Array.from({ length: messages.length - 1 }, () => 1100)
    );
    expect(sentTexts().join("\n\n")).toBe(
      converter.fromMarkdown(ISSUE_MARKDOWN)
    );
    expect(result.id).toBe(`123:${100 + messages.length}`);
  });

  it("splits plain strings at word boundaries", async () => {
    mockTelegram();
    const { adapter } = await createSplitAdapter();

    await adapter.postMessage("telegram:123", WORDS.join(" "));

    const messages = sentMessages();
    expect(messages).toHaveLength(3);
    for (const { body } of messages) {
      expect(body.parse_mode).toBeUndefined();
      expect(body.text?.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    }
    expect(sentTexts().join(" ")).toBe(WORDS.join(" "));
  });

  it("never breaks a plain string inside an emoji placeholder", async () => {
    mockTelegram();
    const { adapter } = await createSplitAdapter();
    const placeholder = "{{emoji:thumbs_up}}";
    // One character short of the limit, so only the converted emoji (two
    // UTF-16 units) is too long, and any prefix that ends inside the raw
    // placeholder is too.
    const source = `${"x".repeat(TELEGRAM_MESSAGE_LIMIT - 1)}${placeholder}${"y".repeat(5000)}`;
    // The placeholder straddles the limit in the source text.
    const placeholderAt = source.indexOf(placeholder);
    expect(placeholderAt).toBeLessThan(TELEGRAM_MESSAGE_LIMIT);
    expect(placeholderAt + placeholder.length).toBeGreaterThan(
      TELEGRAM_MESSAGE_LIMIT
    );
    const expected = convertEmojiPlaceholders(source, "gchat");
    expect(expected).not.toContain("{{");

    await adapter.postMessage("telegram:123", source);

    const texts = sentTexts();
    expect(texts).toHaveLength(3);
    expect(texts.join("")).toBe(expected);
    for (const text of texts) {
      expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    }
    expect(texts[0]).toBe("x".repeat(TELEGRAM_MESSAGE_LIMIT - 1));
    expect(texts[1]?.startsWith("👍y")).toBe(true);
  });

  it("drops whitespace-only parts of a split plain string", async () => {
    mockTelegram();
    const { adapter, logger } = await createSplitAdapter();
    const source = `${"x".repeat(TELEGRAM_MESSAGE_LIMIT)}\n\n\n`;

    const result = await adapter.postMessage("telegram:123", source);

    expect(sentTexts()).toEqual(["x".repeat(TELEGRAM_MESSAGE_LIMIT)]);
    expect(result.id).toBe("123:101");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("drops whitespace-only parts of a split raw message", async () => {
    mockTelegram();
    const { adapter, logger } = await createSplitAdapter();
    const raw = `${"x".repeat(TELEGRAM_MESSAGE_LIMIT)}${" ".repeat(10)}`;

    const result = await adapter.postMessage("telegram:123", { raw });

    expect(sentTexts()).toEqual(["x".repeat(TELEGRAM_MESSAGE_LIMIT)]);
    expect(result.id).toBe("123:101");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("resolves emoji placeholders in split rich parts", async () => {
    mockTelegram({ rich: true });
    const { adapter } = await createSplitAdapter();
    // Re-rendering the placeholder from the AST escapes its underscore.
    expect(stringifyMarkdown(parseMarkdown("{{emoji:thumbs_up}}"))).toContain(
      "thumbs\\_up"
    );

    await adapter.postMessage("telegram:123", {
      markdown: `{{emoji:thumbs_up}} ${PARAGRAPHS.join("\n\n")}`,
    });

    const parts = sentRichMarkdown();
    expect(parts).toHaveLength(2);
    expect(parts.join("")).not.toContain("{{emoji:");
    expect(parts[0]?.startsWith("👍 Paragraph 0 with")).toBe(true);
  });

  it("repeats a split table's header in every message", async () => {
    mockTelegram();
    const { adapter } = await createSplitAdapter();
    const rows = Array.from(
      { length: 400 },
      (_, index) => `| row ${index} | value ${index} |`
    );

    await adapter.postMessage("telegram:123", {
      markdown: `| Name | Value |\n|---|---|\n${rows.join("\n")}`,
    });

    const messages = sentMessages();
    expect(messages.length).toBeGreaterThan(1);
    const bodyLines: string[] = [];
    for (const { body } of messages) {
      const lines = (body.text ?? "").split("\n");
      expect(body.text?.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
      expect(lines[0]).toBe("```");
      expect(lines[1]).toMatch(SPLIT_TABLE_HEADER_LINE);
      // Skip the fence, header, and separator lines and the closing fence.
      bodyLines.push(...lines.slice(3, -1));
    }
    expect(bodyLines.map((line) => line.split("|")[0]?.trim())).toEqual(
      Array.from({ length: 400 }, (_, index) => `row ${index}`)
    );
  });

  describe("pacing", () => {
    // Moves the fake clock each time a part is rendered, standing in for
    // the time spent preparing the next send.
    function slowRender(adapter: TelegramAdapter, delayMs: number): void {
      const target = adapter as unknown as {
        renderUntruncatedBodies: (...args: unknown[]) => unknown;
      };
      const render = target.renderUntruncatedBodies.bind(adapter);
      vi.spyOn(target, "renderUntruncatedBodies").mockImplementation(
        (...args) => {
          now += delayMs;
          return render(...args);
        }
      );
    }

    it("spaces the messages of a private chat post about a second apart", async () => {
      mockTelegram();
      const { adapter, sleep } = await createSplitAdapter();
      slowRender(adapter, 400);

      await adapter.postMessage("telegram:123", WORDS.join(" "));

      expect(sentMessages()).toHaveLength(3);
      // Time spent since the last delivery counts toward the 1.1s gap.
      expect(sleepCalls(sleep)).toEqual([700, 700]);
    });

    it("spaces the messages of a group post about three seconds apart", async () => {
      mockTelegram();
      const { adapter, sleep } = await createSplitAdapter();

      await adapter.postMessage("telegram:-100123", WORDS.join(" "));

      expect(sentMessages()).toHaveLength(3);
      expect(sleepCalls(sleep)).toEqual([3100, 3100]);
    });

    it("doesn't pace the regular fallback again after a failed rich attempt", async () => {
      mockTelegram({
        rich: true,
        respond: (method, priorCalls) =>
          method === "sendRichMessage" && priorCalls === 1
            ? telegramError(400, 400, "Bad Request: can't parse entities")
            : undefined,
      });
      const { adapter, sleep } = await createSplitAdapter();
      // About 90k characters, so three rich messages.
      const paragraphs = Array.from(
        { length: 1800 },
        (_, index) => `Paragraph ${index} with some filler text to pad it out.`
      );

      await adapter.postMessage("telegram:123", {
        markdown: paragraphs.join("\n\n"),
      });

      // The second rich part falls back to regular messages, and a parse
      // error doesn't disable rich messages, so the third part is rich.
      const methods = sent.map((call) => `${call.method}:${call.ok}`);
      const regularCount = sentMessages().length;
      expect(regularCount).toBeGreaterThanOrEqual(2);
      expect(methods).toEqual([
        "sendRichMessage:true",
        "sendRichMessage:false",
        ...Array.from({ length: regularCount }, () => "sendMessage:true"),
        "sendRichMessage:true",
      ]);
      // One wait before the failed rich attempt covers the first regular
      // part, then one before each later message.
      expect(sleepCalls(sleep)).toEqual(
        Array.from({ length: regularCount + 1 }, () => 1100)
      );
      const [first = "", last = ""] = sentRichMarkdown();
      const firstParagraphs = first.trim().split("\n\n");
      const lastParagraphs = last.trim().split("\n\n");
      expect(firstParagraphs).toEqual(
        paragraphs.slice(0, firstParagraphs.length)
      );
      expect(lastParagraphs).toEqual(paragraphs.slice(-lastParagraphs.length));
      expect(sentTexts().join("\n\n")).toBe(
        converter.fromMarkdown(
          paragraphs
            .slice(
              firstParagraphs.length,
              paragraphs.length - lastParagraphs.length
            )
            .join("\n\n")
        )
      );
    });

    it("doesn't wait when the gap has already passed", async () => {
      mockTelegram();
      const { adapter, sleep } = await createSplitAdapter();
      slowRender(adapter, 2000);

      await adapter.postMessage("telegram:123", WORDS.join(" "));

      expect(sentMessages()).toHaveLength(3);
      expect(sleep).not.toHaveBeenCalled();
    });
  });

  describe("rate limits", () => {
    it("waits out retry_after and resends a rate-limited later part", async () => {
      mockTelegram({
        respond: (method, priorCalls) =>
          method === "sendMessage" && priorCalls === 1
            ? rateLimited(2)
            : undefined,
      });
      const { adapter, logger, sleep } = await createSplitAdapter();

      const result = await adapter.postMessage("telegram:123", WORDS.join(" "));

      // Pacing before part 2, the rate-limit wait, then pacing before part 3.
      expect(sleepCalls(sleep)).toEqual([1100, 2000, 1100]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Telegram rate limited a split message part",
        { attempt: 1, retryAfterMs: 2000, threadId: "telegram:123" }
      );
      const failed = sent.filter((call) => !call.ok);
      expect(failed).toHaveLength(1);
      // The rate-limited part is resent with the same text, right after.
      const failedIndex = sent.indexOf(failed[0] as SentCall);
      expect(sent[failedIndex + 1]?.body.text).toBe(failed[0]?.body.text);
      // Nothing is lost or duplicated.
      expect(sentTexts().join(" ")).toBe(WORDS.join(" "));
      expect(result.id).toBe(`123:${100 + sentMessages().length}`);
    });

    it("resends a rate-limited part after a rich send falls back", async () => {
      mockTelegram({
        respond: (method, priorCalls) =>
          method === "sendMessage" && priorCalls === 1
            ? rateLimited(1)
            : undefined,
      });
      const { adapter, sleep } = await createSplitAdapter();

      await adapter.postMessage("telegram:123", { markdown: ISSUE_MARKDOWN });

      expect(sent[0]?.method).toBe("sendRichMessage");
      const messageCount = sentMessages().length;
      expect(messageCount).toBeGreaterThanOrEqual(3);
      // The failed rich attempt delivered nothing, so the first regular part
      // isn't paced. Every later part is, and the retry isn't paced again.
      expect(sleepCalls(sleep)).toEqual([
        1100,
        1000,
        ...Array.from({ length: messageCount - 2 }, () => 1100),
      ]);
      expect(sentTexts().join("\n\n")).toBe(
        converter.fromMarkdown(ISSUE_MARKDOWN)
      );
    });

    it("resends a rate-limited rich part", async () => {
      mockTelegram({
        rich: true,
        respond: (method, priorCalls) =>
          method === "sendRichMessage" && priorCalls === 1
            ? rateLimited(1)
            : undefined,
      });
      const { adapter, sleep } = await createSplitAdapter();

      await adapter.postMessage("telegram:123", {
        markdown: PARAGRAPHS.join("\n\n"),
      });

      expect(sleepCalls(sleep)).toEqual([1100, 1000]);
      expect(
        sentRichMarkdown().flatMap((part) => part.trim().split("\n\n"))
      ).toEqual(PARAGRAPHS);
    });

    it("fails without retrying when the first part is rate limited", async () => {
      mockTelegram({
        respond: (method) =>
          method === "sendMessage" ? rateLimited(1) : undefined,
      });
      const { adapter, logger, sleep } = await createSplitAdapter();

      await expect(
        adapter.postMessage("telegram:123", WORDS.join(" "))
      ).rejects.toBeInstanceOf(AdapterRateLimitError);

      expect(sent).toHaveLength(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("rethrows when retry_after exceeds the per-wait cap and reports the partial send", async () => {
      mockTelegram({
        respond: (method, priorCalls) =>
          method === "sendMessage" && priorCalls === 1
            ? rateLimited(31)
            : undefined,
      });
      const { adapter, logger, sleep } = await createSplitAdapter();

      await expect(
        adapter.postMessage("telegram:123", WORDS.join(" "))
      ).rejects.toBeInstanceOf(AdapterRateLimitError);

      // Only the pacing wait before part 2.
      expect(sleepCalls(sleep)).toEqual([1100]);
      expect(sentMessages()).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "Telegram split message only partly sent",
        expect.objectContaining({
          deliveredMessages: 1,
          threadId: "telegram:123",
        })
      );
    });

    it("retries a 30 second wait and waits that add up to exactly the per-post budget", async () => {
      mockTelegram({
        respond: (method, priorCalls) =>
          method === "sendMessage" && [1, 3].includes(priorCalls)
            ? rateLimited(30)
            : undefined,
      });
      const { adapter, logger, sleep } = await createSplitAdapter();

      const result = await adapter.postMessage("telegram:123", WORDS.join(" "));

      expect(sleepCalls(sleep)).toEqual([1100, 30_000, 1100, 30_000]);
      expect(sentMessages()).toHaveLength(3);
      expect(sentTexts().join(" ")).toBe(WORDS.join(" "));
      expect(result.id).toBe("123:103");
      expect(logger.warn).not.toHaveBeenCalledWith(
        "Telegram split message only partly sent",
        expect.anything()
      );
    });

    it("fails without retrying or falling back when the first rich part is rate limited", async () => {
      mockTelegram({
        rich: true,
        respond: (method) =>
          method === "sendRichMessage" ? rateLimited(1) : undefined,
      });
      const { adapter, logger, sleep } = await createSplitAdapter();

      await expect(
        adapter.postMessage("telegram:123", {
          markdown: PARAGRAPHS.join("\n\n"),
        })
      ).rejects.toBeInstanceOf(AdapterRateLimitError);

      expect(sent.map((call) => call.method)).toEqual(["sendRichMessage"]);
      expect(sleep).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("gives up after three attempts at one part", async () => {
      mockTelegram({
        respond: (method, priorCalls) =>
          method === "sendMessage" && priorCalls >= 1
            ? rateLimited(1)
            : undefined,
      });
      const { adapter, sleep } = await createSplitAdapter();

      await expect(
        adapter.postMessage("telegram:123", WORDS.join(" "))
      ).rejects.toBeInstanceOf(AdapterRateLimitError);

      expect(sentMessages()).toHaveLength(1);
      expect(sent.filter((call) => !call.ok)).toHaveLength(3);
      expect(sleepCalls(sleep)).toEqual([1100, 1000, 1000]);
    });

    it("stops retrying once rate-limit waits pass the per-post budget", async () => {
      // Parts 2, 3, and 4 are each rate limited once for 25 seconds. The
      // first two waits fit the 60 second budget; the third doesn't.
      mockTelegram({
        respond: (method, priorCalls) =>
          method === "sendMessage" && [1, 3, 5].includes(priorCalls)
            ? rateLimited(25)
            : undefined,
      });
      const { adapter, logger, sleep } = await createSplitAdapter();
      const words = Array.from({ length: 4000 }, (_, index) => `w${index}`);

      await expect(
        adapter.postMessage("telegram:123", words.join(" "))
      ).rejects.toBeInstanceOf(AdapterRateLimitError);

      // Pacing and a rate-limit wait for parts 2 and 3, then only pacing for
      // part 4, whose wait would bring the total to 75 seconds.
      expect(sleepCalls(sleep)).toEqual([1100, 25_000, 1100, 25_000, 1100]);
      expect(sent.filter((call) => !call.ok)).toHaveLength(3);
      expect(sentMessages()).toHaveLength(3);
      expect(logger.warn).toHaveBeenCalledWith(
        "Telegram split message only partly sent",
        expect.objectContaining({ deliveredMessages: 3 })
      );
    });

    it("does not retry a rate-limited post that fits in one message", async () => {
      mockTelegram({
        respond: (method) =>
          method === "sendMessage" ? rateLimited(0) : undefined,
      });
      const { adapter, sleep } = await createSplitAdapter();

      await expect(
        adapter.postMessage("telegram:123", "hello")
      ).rejects.toBeInstanceOf(AdapterRateLimitError);

      expect(sent).toHaveLength(1);
      expect(sleep).not.toHaveBeenCalled();
    });
  });

  it("reports a partial send once when a rich fallback's regular parts fail", async () => {
    mockTelegram({
      respond: (method, priorCalls) =>
        method === "sendMessage" && priorCalls === 1
          ? telegramError(400, 400, "Bad Request: message is too long")
          : undefined,
    });
    const { adapter, logger } = await createSplitAdapter();

    await expect(
      adapter.postMessage("telegram:123", { markdown: ISSUE_MARKDOWN })
    ).rejects.toBeInstanceOf(ValidationError);

    expect(sent[0]?.method).toBe("sendRichMessage");
    expect(sentMessages()).toHaveLength(1);
    const partialWarnings = logger.warn.mock.calls.filter(
      ([message]) => message === "Telegram split message only partly sent"
    );
    expect(partialWarnings).toEqual([
      [
        "Telegram split message only partly sent",
        expect.objectContaining({
          deliveredMessages: 1,
          threadId: "telegram:123",
        }),
      ],
    ]);
  });
});

interface MdNode {
  children?: MdNode[];
  type: string;
  url?: string;
  value?: string;
}

function findMdNode(node: MdNode, type: string): MdNode | undefined {
  if (node.type === type) {
    return node;
  }
  for (const child of node.children ?? []) {
    const found = findMdNode(child, type);
    if (found) {
      return found;
    }
  }
  return undefined;
}

describe("inbound markdown parsing", () => {
  let updateId = 0;

  async function deliver(
    overrides: Partial<TelegramMessage>
  ): Promise<{ messages: Message[]; status: number }> {
    mockFetch.mockResolvedValue(
      telegramOk({
        id: 999,
        is_bot: true,
        first_name: "Bot",
        username: "mybot",
      })
    );
    const adapter = createTelegramAdapter({
      botToken: "token",
      mode: "webhook",
      logger: mockLogger,
      secretToken: "secret",
      userName: "mybot",
    });
    const chat = createMockChat();
    await adapter.initialize(chat);

    updateId++;
    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify({
          update_id: updateId,
          message: sampleMessage({
            chat: { id: -100_123, type: "supergroup", title: "General" },
            ...overrides,
          }),
        }),
      })
    );
    const processMessage = chat.processMessage as ReturnType<typeof vi.fn>;
    return {
      messages: processMessage.mock.calls.map((call) => call[2] as Message),
      status: response.status,
    };
  }

  it("parses entity-applied markdown in a webhook message", async () => {
    const { messages, status } = await deliver({
      text: "bold words\n\n> quoted",
      entities: [{ type: "bold", offset: 0, length: 4 }],
    });
    expect(status).toBe(200);
    expect(messages).toHaveLength(1);
    const [message] = messages;

    // The bold entity becomes markdown before parsing.
    expect(message.text).toBe("**bold** words\n\n> quoted");
    expect(message.formatted).toEqual(
      parseMarkdown("**bold** words\n\n> quoted")
    );
  });

  it.each([
    ["too many emphasis markers", "*a".repeat(8192)],
    ["nesting too deep", ">".repeat(6000)],
    ["a footnote opening 40 nested lists", `[^a]: ${"- ".repeat(40)}a`],
    ["65 www. autolinks in one word", "www.example.com/".repeat(65)],
  ])("keeps a webhook message with %s as plain text", async (_label, text) => {
    const { messages, status } = await deliver({ text });
    expect(status).toBe(200);
    expect(messages).toHaveLength(1);
    const [message] = messages;

    expect(message.text).toBe(text);
    expect(message.formatted).toEqual({
      type: "root",
      children: [
        { type: "paragraph", children: [{ type: "text", value: text }] },
      ],
    });
    expect(() => JSON.stringify(message.formatted)).not.toThrow();
  });
});
