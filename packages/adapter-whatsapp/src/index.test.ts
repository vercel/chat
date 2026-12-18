import { createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { NetworkError, ValidationError } from "@chat-adapter/shared";
import {
  createMockChatInstance,
  createMockLogger,
  createMockState,
  markdownFallbackCases,
  threadIdContract,
  unsupportedMessageContract,
} from "@chat-adapter/tests";
import type { CardElement, Logger, Message } from "chat";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  type MockInstance,
  onTestFinished,
  vi,
} from "vitest";
import coexistence from "../fixtures/coexistence.json";
import events from "../fixtures/events.json";
import {
  createWhatsAppAdapter,
  getWhatsAppMediaType,
  splitMessage,
  WHATSAPP_HISTORY_SHARING_DECLINED_ERROR_CODE,
  WhatsAppAdapter,
  WhatsAppApiError,
  type WhatsAppThreadId,
} from "./index";
import { WhatsAppFormatConverter } from "./markdown";
import type {
  WhatsAppAdapterConfig,
  WhatsAppContact,
  WhatsAppInboundMessage,
  WhatsAppMessageEcho,
  WhatsAppMessageEchoContext,
  WhatsAppStatus,
  WhatsAppStatusContext,
  WhatsAppUserIdUpdate,
  WhatsAppWebhookChange,
  WhatsAppWebhookPayload,
} from "./types";

function mediaResponse(
  body: string,
  status = 200,
  headers: IncomingMessage["headers"] = {}
): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    headers,
    statusCode: status,
    statusMessage: "OK",
  }) as IncomingMessage;
}

const ACCESS_TOKEN_PATTERN = /accessToken/i;
const APP_SECRET_PATTERN = /appSecret/i;
const WHATSAPP_IMAGE_SIZE_LIMIT_PATTERN = /exceeds WhatsApp image limit/;
const NO_MESSAGE_ID_PATTERN = /did not return a message ID/i;

/**
 * Create a minimal WhatsAppAdapter for testing thread ID methods.
 * Credentials are dummy values — they won't be used for encoding/decoding.
 */
function createTestAdapter(): WhatsAppAdapter {
  return new WhatsAppAdapter({
    accessToken: "test-token",
    appSecret: "test-secret",
    phoneNumberId: "123456789",
    verifyToken: "test-verify-token",
    userName: "test-bot",
    logger: createMockLogger(),
  });
}

// `encodeThreadId`/`decodeThreadId` are pure, so a single adapter instance (no
// init, no network) is enough to exercise the shared thread-id codec contract.
const threadIdAdapter = createTestAdapter();

// Encode/decode/round-trip coverage lives in the shared `threadIdContract`.
// WhatsApp threads are always 1:1 DMs, so `isDM` has no non-DM case to feed the
// contract's optional check — that edge stays in the local `isDM` suite below.
threadIdContract<WhatsAppThreadId>({
  name: "whatsapp",
  encode: (decoded) => threadIdAdapter.encodeThreadId(decoded),
  decode: (id) => threadIdAdapter.decodeThreadId(id),
  cases: [
    {
      decoded: { phoneNumberId: "123456789", userWaId: "15551234567" },
      encoded: "whatsapp:123456789:15551234567",
    },
    {
      decoded: { phoneNumberId: "987654321", userWaId: "44771234567" },
      encoded: "whatsapp:987654321:44771234567",
    },
    {
      // international numbers must survive the round-trip untouched.
      decoded: { phoneNumberId: "999888777", userWaId: "919876543210" },
      encoded: "whatsapp:999888777:919876543210",
    },
  ],
  invalidIds: [
    ["slack:C123:ts123", "Invalid WhatsApp thread ID"],
    ["whatsapp:", "Invalid WhatsApp thread ID format"],
    ["whatsapp:123456789:", "Invalid WhatsApp thread ID format"],
    ["nonsense", "Invalid WhatsApp thread ID"],
    ["whatsapp:123:456:extra", "Invalid WhatsApp thread ID format"],
  ],
  channelIdFromThreadId: {
    fn: (id) => threadIdAdapter.channelIdFromThreadId(id),
    cases: [
      ["whatsapp:123456789:15551234567", "whatsapp:123456789:15551234567"],
      ["whatsapp:987654321:44771234567", "whatsapp:987654321:44771234567"],
    ],
  },
});

describe("isDM", () => {
  it("should always return true", () => {
    const adapter = createTestAdapter();
    expect(adapter.isDM("whatsapp:123456789:15551234567")).toBe(true);
  });
});

describe("renderFormatted", () => {
  it("should render markdown from AST", () => {
    const adapter = createTestAdapter();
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
  it("should parse a raw WhatsApp text message", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.ABC123",
        from: "15551234567",
        timestamp: "1700000000",
        type: "text" as const,
        text: { body: "Hello from WhatsApp!" },
      },
      phoneNumberId: "123456789",
      contact: {
        profile: { name: "Alice" },
        wa_id: "15551234567",
      },
    };
    const message = adapter.parseMessage(raw);
    expect(message.id).toBe("wamid.ABC123");
    expect(message.text).toBe("Hello from WhatsApp!");
    expect(message.author.userId).toBe("15551234567");
    expect(message.author.userName).toBe("Alice");
  });

  it("should parse a message without contact info", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.DEF456",
        from: "15559876543",
        timestamp: "1700000100",
        type: "text" as const,
        text: { body: "No contact info" },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.author.userName).toBe("15559876543");
  });

  it("should parse an image message with caption", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.IMG001",
        from: "15551234567",
        timestamp: "1700000200",
        type: "image" as const,
        image: {
          id: "media-123",
          mime_type: "image/jpeg",
          sha256: "abc",
          caption: "Check this out",
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("Check this out");
  });

  it("should parse an image message without caption", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.IMG002",
        from: "15551234567",
        timestamp: "1700000300",
        type: "image" as const,
        image: {
          id: "media-456",
          mime_type: "image/png",
          sha256: "def",
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("[Image]");
  });

  it("should set correct dateSent from unix timestamp", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.TIME001",
        from: "15551234567",
        timestamp: "1700000000",
        type: "text" as const,
        text: { body: "test" },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.metadata.dateSent.getTime()).toBe(1700000000000);
  });

  it("preserves canonical identity when reparsing raw messages", () => {
    const adapter = createTestAdapter();
    const message = adapter.parseMessage({
      message: {
        id: "wamid.BSUID",
        from_user_id: "US.13491208655302741918",
        timestamp: "1700000000",
        type: "text",
        text: { body: "Hello" },
      },
      phoneNumberId: "123456789",
      userId: "15551234567",
    });

    expect(message.threadId).toBe("whatsapp:123456789:15551234567");
    expect(message.author.userId).toBe("15551234567");
  });

  it("parses BSUID-only raw messages without stored identity", () => {
    const adapter = createTestAdapter();
    const message = adapter.parseMessage({
      message: {
        id: "wamid.BSUID",
        from_user_id: "US.13491208655302741918",
        timestamp: "1700000000",
        type: "text",
        text: { body: "Hello" },
      },
      phoneNumberId: "123456789",
    });

    expect(message.threadId).toBe("whatsapp:123456789:US.13491208655302741918");
    expect(message.author.userId).toBe("US.13491208655302741918");
  });
});

describe("parseMessage - media attachments", () => {
  it("should create an image attachment with fetchData", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.IMG001",
        from: "15551234567",
        timestamp: "1700000200",
        type: "image" as const,
        image: {
          id: "media-img-123",
          mime_type: "image/jpeg",
          sha256: "abc",
          caption: "A photo",
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("A photo");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].type).toBe("image");
    expect(message.attachments[0].mimeType).toBe("image/jpeg");
    expect(typeof message.attachments[0].fetchData).toBe("function");
  });

  it("should create a document attachment with filename", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.DOC001",
        from: "15551234567",
        timestamp: "1700000300",
        type: "document" as const,
        document: {
          id: "media-doc-456",
          mime_type: "application/pdf",
          sha256: "def",
          filename: "report.pdf",
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("[Document: report.pdf]");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].type).toBe("file");
    expect(message.attachments[0].mimeType).toBe("application/pdf");
    expect(message.attachments[0].name).toBe("report.pdf");
  });

  it("should create an audio attachment", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.AUD001",
        from: "15551234567",
        timestamp: "1700000400",
        type: "audio" as const,
        audio: {
          id: "media-aud-789",
          mime_type: "audio/ogg",
          sha256: "ghi",
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("[Audio message]");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].type).toBe("audio");
    expect(message.attachments[0].mimeType).toBe("audio/ogg");
  });

  it("should create a video attachment", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.VID001",
        from: "15551234567",
        timestamp: "1700000500",
        type: "video" as const,
        video: {
          id: "media-vid-101",
          mime_type: "video/mp4",
          sha256: "jkl",
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("[Video]");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].type).toBe("video");
    expect(message.attachments[0].mimeType).toBe("video/mp4");
  });

  it("should create a sticker attachment as image type", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.STK001",
        from: "15551234567",
        timestamp: "1700000600",
        type: "sticker" as const,
        sticker: {
          id: "media-stk-202",
          mime_type: "image/webp",
          sha256: "mno",
          animated: false,
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("[Sticker]");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].type).toBe("image");
    expect(message.attachments[0].mimeType).toBe("image/webp");
    expect(message.attachments[0].name).toBe("sticker");
  });

  it("should create a location attachment with Google Maps URL", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.LOC001",
        from: "15551234567",
        timestamp: "1700000700",
        type: "location" as const,
        location: {
          latitude: 37.7749,
          longitude: -122.4194,
          name: "San Francisco",
          address: "CA, USA",
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("[Location: San Francisco - CA, USA]");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].type).toBe("file");
    expect(message.attachments[0].name).toBe("San Francisco");
    expect(message.attachments[0].url).toBe(
      "https://www.google.com/maps?q=37.7749,-122.4194"
    );
  });

  it("should format location text with coordinates when no name", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.LOC002",
        from: "15551234567",
        timestamp: "1700000800",
        type: "location" as const,
        location: {
          latitude: 48.8566,
          longitude: 2.3522,
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("[Location: 48.8566, 2.3522]");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].name).toBe("Location");
  });

  it("should create a voice message attachment as audio type", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.VOC001",
        from: "15551234567",
        timestamp: "1700000650",
        type: "voice" as const,
        voice: {
          id: "media-voc-303",
          mime_type: "audio/ogg; codecs=opus",
          sha256: "pqr",
        },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.text).toBe("[Voice message]");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].type).toBe("audio");
    expect(message.attachments[0].mimeType).toBe("audio/ogg; codecs=opus");
    expect(message.attachments[0].name).toBe("voice");
  });

  it("should have no attachments for plain text messages", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.TXT001",
        from: "15551234567",
        timestamp: "1700000000",
        type: "text" as const,
        text: { body: "Hello" },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.attachments).toHaveLength(0);
  });
});

describe("downloadMedia", () => {
  it.each([
    "https://attacker.example/media",
    "http://lookaside.fbsbx.com/whatsapp/media",
    "https://evilfbsbx.com/whatsapp/media",
    "https://lookaside.fbsbx.com.attacker.example/whatsapp/media",
    "https://lookaside.fbsbx.com:8443/whatsapp/media",
  ])("rejects untrusted media URL %s", async (url) => {
    const adapter = createTestAdapter();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ url }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      )
      .mockResolvedValueOnce(new Response("leaked", { status: 200 }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    try {
      await expect(adapter.downloadMedia("media-123")).rejects.toBeInstanceOf(
        NetworkError
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    "https://lookaside.fbsbx.com/whatsapp/media",
    "https://scontent.xx.fbcdn.net/whatsapp/media",
  ])("downloads media from trusted Meta URL %s", async (url) => {
    const adapter = createTestAdapter();
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ url }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const transport = vi.fn(async () => mediaResponse("media"));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    try {
      const data = await adapter.downloadMedia("media-123", transport);

      expect(data.toString()).toBe("media");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledWith(
        new URL(url),
        expect.any(AbortSignal),
        expect.objectContaining({ authorization: "Bearer test-token" })
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    "https://sub.graph.example/media/file",
    "https://graph.example:8443/media/file",
  ])("refuses to send the token to off-policy redirect %s", async (location) => {
    const adapter = new WhatsAppAdapter({
      accessToken: "test-token",
      apiUrl: "https://graph.example",
      appSecret: "test-secret",
      phoneNumberId: "123456789",
      verifyToken: "test-verify-token",
      userName: "test-bot",
      logger: createMockLogger(),
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({ url: "https://graph.example/media/file" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      )
    );
    const transport = vi.fn(async () => mediaResponse("", 302, { location }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    try {
      await expect(
        adapter.downloadMedia("media-123", transport)
      ).rejects.toThrow(
        "Refusing to send the access token to an untrusted media URL"
      );
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("downloads media from the configured Graph origin", async () => {
    const adapter = new WhatsAppAdapter({
      accessToken: "test-token",
      apiUrl: "https://graph.example",
      appSecret: "test-secret",
      phoneNumberId: "123456789",
      verifyToken: "test-verify-token",
      userName: "test-bot",
      logger: createMockLogger(),
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({ url: "https://graph.example/media/file" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      )
    );
    const transport = vi.fn(async () => mediaResponse("media"));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    try {
      await adapter.downloadMedia("media-123", transport);

      expect(transport).toHaveBeenCalledWith(
        new URL("https://graph.example/media/file"),
        expect.any(AbortSignal),
        expect.objectContaining({ authorization: "Bearer test-token" })
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("parseMessage - isMention and threadId", () => {
  it("should not set isMention for DMs (handled by Chat SDK)", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.MENTION001",
        from: "15551234567",
        timestamp: "1700000000",
        type: "text" as const,
        text: { body: "Hello" },
      },
      phoneNumberId: "123456789",
    };
    const message = adapter.parseMessage(raw);
    expect(message.isMention).toBeUndefined();
  });

  it("should encode threadId from phoneNumberId and sender", () => {
    const adapter = createTestAdapter();
    const raw = {
      message: {
        id: "wamid.THREAD001",
        from: "15559876543",
        timestamp: "1700000000",
        type: "text" as const,
        text: { body: "test" },
      },
      phoneNumberId: "987654321",
    };
    const message = adapter.parseMessage(raw);
    expect(message.threadId).toBe("whatsapp:987654321:15559876543");
  });
});

describe("handleWebhook - verification challenge", () => {
  it("should respond to valid verification challenge", async () => {
    const adapter = createTestAdapter();
    const url =
      "https://example.com/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=1234567890";
    const request = new Request(url, { method: "GET" });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toBe("1234567890");
  });

  it("should reject invalid verify token", async () => {
    const adapter = createTestAdapter();
    const url =
      "https://example.com/webhook?hub.mode=subscribe&hub.verify_token=wrong-token&hub.challenge=1234567890";
    const request = new Request(url, { method: "GET" });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(403);
  });

  it("should reject wrong mode", async () => {
    const logger = createMockLogger();
    const adapter = new WhatsAppAdapter({
      accessToken: "test-token",
      appSecret: "test-secret",
      phoneNumberId: "123456789",
      verifyToken: "test-verify-token",
      userName: "test-bot",
      logger,
    });
    const url =
      "https://example.com/webhook?hub.mode=unsubscribe&hub.verify_token=test-verify-token&hub.challenge=1234567890";
    const request = new Request(url, { method: "GET" });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(403);
    expect(logger.warn).toHaveBeenCalledWith(
      "WhatsApp webhook verification failed",
      { mode: "unsubscribe" }
    );
  });
});

describe("splitMessage", () => {
  it("should return a single chunk for short messages", () => {
    const result = splitMessage("Hello world");
    expect(result).toEqual(["Hello world"]);
  });

  it("should return a single chunk for exactly 4096 chars", () => {
    const text = "a".repeat(4096);
    const result = splitMessage(text);
    expect(result).toEqual([text]);
  });

  it("should split on paragraph boundaries when possible", () => {
    const paragraph1 = "a".repeat(3000);
    const paragraph2 = "b".repeat(3000);
    const text = `${paragraph1}\n\n${paragraph2}`;
    const result = splitMessage(text);
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(paragraph1);
    expect(result[1]).toBe(paragraph2);
  });

  it("should split on line boundaries when no paragraph break", () => {
    const line1 = "a".repeat(3000);
    const line2 = "b".repeat(3000);
    const text = `${line1}\n${line2}`;
    const result = splitMessage(text);
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(line1);
    expect(result[1]).toBe(line2);
  });

  it("should hard-break when no line boundaries exist", () => {
    const text = "a".repeat(5000);
    const result = splitMessage(text);
    expect(result).toHaveLength(2);
    expect(result[0]).toBe("a".repeat(4096));
    expect(result[1]).toBe("a".repeat(904));
  });

  it("should handle three chunks", () => {
    const p1 = "a".repeat(4000);
    const p2 = "b".repeat(4000);
    const p3 = "c".repeat(4000);
    const text = `${p1}\n\n${p2}\n\n${p3}`;
    const result = splitMessage(text);
    expect(result).toHaveLength(3);
    expect(result[0]).toBe(p1);
    expect(result[1]).toBe(p2);
    expect(result[2]).toBe(p3);
  });

  it("should not split on a break that is too early in the chunk", () => {
    // A paragraph break at position 1000 (< 2048 = limit/2) should be skipped
    const earlyPart = "a".repeat(1000);
    const rest = "b".repeat(4500);
    const text = `${earlyPart}\n\n${rest}`;
    const result = splitMessage(text);
    // Should fall through to line break, then hard break
    expect(result).toHaveLength(2);
    expect(result[0].length).toBe(4096);
    expect(result[1].length).toBe(text.length - 4096);
  });

  it("should preserve all content across chunks", () => {
    const text = "x".repeat(10000);
    const result = splitMessage(text);
    expect(result.join("")).toBe(text);
  });
});

// ---------------------------------------------------------------------------
// Helpers shared across the new suites
// ---------------------------------------------------------------------------

function makeSignature(body: string, secret = "test-secret"): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function webhook(
  payload:
    | WhatsAppWebhookPayload
    | (typeof events)[keyof typeof events]
    | (typeof coexistence)[keyof typeof coexistence]
    | { entry: unknown[]; object: "whatsapp_business_account" }
): Request {
  const body = JSON.stringify(payload);
  return new Request("https://example.com/webhook", {
    method: "POST",
    headers: {
      "x-hub-signature-256": makeSignature(body),
      "content-type": "application/json",
    },
    body,
  });
}

function inbound(
  overrides: Partial<WhatsAppInboundMessage>
): WhatsAppInboundMessage {
  return {
    id: "wamid.inbound",
    timestamp: "1700000000",
    type: "text",
    text: { body: "Hello" },
    ...overrides,
  };
}

function notification(
  messages: WhatsAppInboundMessage[],
  contacts?: WhatsAppContact[]
): WhatsAppWebhookPayload {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: "15550000000",
                phone_number_id: "123456789",
              },
              ...(contacts ? { contacts } : {}),
              messages,
            },
          },
        ],
      },
    ],
  };
}

function userIdUpdateNotification(
  updates: WhatsAppUserIdUpdate[]
): WhatsAppWebhookPayload {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba",
        changes: [
          {
            field: "user_id_update",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: "15550000000",
                phone_number_id: "123456789",
              },
              user_id_update: updates,
            },
          },
        ],
      },
    ],
  };
}

type StatusCallback = NonNullable<WhatsAppAdapterConfig["onStatus"]>;
type WaitUntil = (task: Promise<unknown>) => void;

function statusChange(
  phoneNumberId: string,
  statuses?: WhatsAppStatus[]
): WhatsAppWebhookChange {
  return {
    field: "messages",
    value: {
      messaging_product: "whatsapp",
      metadata: {
        display_phone_number: "15550000000",
        phone_number_id: phoneNumberId,
      },
      ...(statuses ? { statuses } : {}),
    },
  };
}

/** Build a payload with one `entry` per inner array of changes. */
function changesNotification(
  entries: WhatsAppWebhookChange[][]
): WhatsAppWebhookPayload {
  return {
    object: "whatsapp_business_account",
    entry: entries.map((changes, index) => ({
      id: `waba-${index}`,
      changes,
    })),
  };
}

function statusNotification(
  statuses: WhatsAppStatus[],
  phoneNumberId: string
): WhatsAppWebhookPayload {
  return changesNotification([[statusChange(phoneNumberId, statuses)]]);
}

/**
 * Return the promise a `waitUntil` mock was given. Throws unless the mock
 * was called exactly once and with a promise.
 */
function registeredTask(waitUntil: Mock<WaitUntil>): Promise<unknown> {
  const { calls } = waitUntil.mock;
  const task: unknown = calls[0]?.[0];
  if (calls.length !== 1 || !(task instanceof Promise)) {
    throw new Error(
      `Expected waitUntil to be called once with a promise, got ${calls.length} call(s)`
    );
  }
  return task;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Wait one event loop turn, which drains every pending microtask first. */
async function nextLoopTurn(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function makeWebhookPayload(overrides?: {
  field?: string;
  hasMessages?: boolean;
}) {
  const field = overrides?.field ?? "messages";
  const hasMessages = overrides?.hasMessages ?? true;
  return {
    entry: [
      {
        changes: [
          {
            field,
            value: {
              metadata: { phone_number_id: "123456789" },
              contacts: [{ profile: { name: "User" }, wa_id: "15551234567" }],
              ...(hasMessages
                ? {
                    messages: [
                      {
                        id: "wamid.xxx",
                        from: "15551234567",
                        timestamp: "1700000000",
                        type: "text",
                        text: { body: "Hello" },
                      },
                    ],
                  }
                : {}),
            },
          },
        ],
      },
    ],
  };
}

const mockChat = createMockChatInstance();

// ---------------------------------------------------------------------------
// handleWebhook - POST with signature verification
// ---------------------------------------------------------------------------

describe("handleWebhook - POST signature verification", () => {
  it("valid signature processes message and returns 200", async () => {
    const adapter = createTestAdapter();
    const payload = makeWebhookPayload();
    const body = JSON.stringify(payload);
    const sig = makeSignature(body);
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sig,
        "content-type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
  });

  it.each([
    [
      "signed with another secret",
      (body: string) => makeSignature(body, "wrong-secret"),
    ],
    ["signed for another body", (body: string) => makeSignature(`${body} `)],
    ["malformed", () => "sha256=badsignature"],
  ])("signature %s returns 401", async (_name, sign) => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const body = JSON.stringify(makeWebhookPayload());
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sign(body),
        "content-type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("returns 401 with a warning when the signature cannot be computed", async () => {
    const logger = createMockLogger();
    const adapter = new WhatsAppAdapter({
      accessToken: "test-token",
      appSecret: undefined as unknown as string,
      phoneNumberId: "123456789",
      verifyToken: "test-verify-token",
      userName: "test-bot",
      logger,
    });
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(webhook(makeWebhookPayload()));

    expect(response.status).toBe(401);
    expect(logger.warn).toHaveBeenCalledWith(
      "Failed to verify WhatsApp webhook signature"
    );
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("missing signature returns 401", async () => {
    const adapter = createTestAdapter();
    const body = JSON.stringify(makeWebhookPayload());
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("invalid JSON returns 400", async () => {
    const adapter = createTestAdapter();
    const body = "not-json";
    const sig = makeSignature(body);
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sig,
        "content-type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
  });

  it("status update without messages array returns 200 without processing", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const response = await adapter.handleWebhook(webhook(events.delivered));
    expect(response.status).toBe(200);
    expect(chat.processMessage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// handleWebhook - POST message processing (initialized adapter)
// ---------------------------------------------------------------------------

describe("handleWebhook - POST message processing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("text message calls chat.processMessage with correct thread and message", async () => {
    const adapter = createTestAdapter();
    await adapter.initialize(mockChat);

    const payload = makeWebhookPayload();
    const body = JSON.stringify(payload);
    const sig = makeSignature(body);
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sig,
        "content-type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, message] = mockChat.processMessage.mock.calls[0];
    expect(threadId).toBe("whatsapp:123456789:15551234567");
    expect(message.text).toBe("Hello");
  });

  it("routes reactions to the original message", async () => {
    const adapter = createTestAdapter();
    await adapter.initialize(mockChat);
    await adapter.handleWebhook(webhook(events.reaction));
    expect(mockChat.processReaction).toHaveBeenCalledWith(
      expect.objectContaining({
        added: true,
        rawEmoji: "👍",
        messageId: "wamid.original",
      }),
      undefined
    );
  });

  it("uses a plain button ID as the action and value", async () => {
    const adapter = createTestAdapter();
    await adapter.initialize(mockChat);
    await adapter.handleWebhook(webhook(events.buttonReply));
    expect(mockChat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "btn_approve",
        value: "btn_approve",
      }),
      undefined
    );
  });

  it("non-messages field change is skipped", async () => {
    const adapter = createTestAdapter();
    await adapter.initialize(mockChat);

    const payload = makeWebhookPayload({
      field: "statuses",
      hasMessages: false,
    });
    const body = JSON.stringify(payload);
    const sig = makeSignature(body);
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "x-hub-signature-256": sig,
        "content-type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat).not.toHaveDispatched("processMessage");
  });
});

describe("handleWebhook - status updates", () => {
  const CONFIGURED_PHONE_NUMBER_ID = "123456789";
  // Differs from the configured ID, so a matching context can only come from
  // the webhook metadata.
  const WEBHOOK_PHONE_NUMBER_ID = "555000111";
  const webhookContext = { phoneNumberId: WEBHOOK_PHONE_NUMBER_ID };

  const failedStatus: WhatsAppStatus = {
    id: "wamid.outbound",
    status: "failed",
    timestamp: "1700000005",
    recipient_id: "15551234567",
    errors: [
      {
        code: 131_047,
        title: "Re-engagement message",
        message: "Re-engagement message",
        error_data: {
          details:
            "Message failed to send because more than 24 hours have passed since the customer last replied to this number.",
        },
        href: "/documentation/business-messaging/whatsapp/support/error-codes",
      },
    ],
  };

  function statusUpdate(
    id: string,
    status: WhatsAppStatus["status"]
  ): WhatsAppStatus {
    return {
      id,
      status,
      timestamp: "1700000005",
      recipient_id: "15551234567",
    };
  }

  function statusConfig(
    overrides: { logger?: Logger; onStatus?: StatusCallback } = {}
  ) {
    return {
      accessToken: "test-token",
      appSecret: "test-secret",
      phoneNumberId: CONFIGURED_PHONE_NUMBER_ID,
      verifyToken: "test-verify-token",
      userName: "test-bot",
      logger: createMockLogger(),
      ...overrides,
    };
  }

  /**
   * Run `run` and return the reasons of the unhandled rejections it left
   * behind. Other listeners are detached meanwhile, so a rejection reaches
   * only this collector and not the test runner.
   */
  async function unhandledRejectionsDuring(
    run: () => Promise<void>
  ): Promise<unknown[]> {
    const reasons: unknown[] = [];
    const record = (reason: unknown) => {
      reasons.push(reason);
    };
    const listeners = process.listeners("unhandledRejection");
    let detached = true;
    const restore = () => {
      if (!detached) {
        return;
      }
      detached = false;
      process.off("unhandledRejection", record);
      for (const listener of listeners) {
        process.on("unhandledRejection", listener);
      }
    };
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", record);
    // A test that times out inside `run` never reaches the `finally` below.
    onTestFinished(restore);
    try {
      await run();
      // Node reports an unhandled rejection only once the microtask queue has
      // drained, so awaiting promises cannot observe it.
      await nextLoopTurn();
    } finally {
      restore();
    }
    return reasons;
  }

  it("passes a failed status with its errors and the webhook's phone number ID to onStatus through waitUntil", async () => {
    const onStatus = vi.fn<StatusCallback>();
    const adapter = new WhatsAppAdapter(statusConfig({ onStatus }));
    const waitUntil = vi.fn<WaitUntil>();

    const response = await adapter.handleWebhook(
      webhook(statusNotification([failedStatus], WEBHOOK_PHONE_NUMBER_ID)),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(onStatus).toHaveBeenCalledExactlyOnceWith(
      failedStatus,
      webhookContext
    );
  });

  it("logs a throwing onStatus callback without failing the webhook", async () => {
    const error = new Error("boom");
    const logger = createMockLogger();
    const adapter = new WhatsAppAdapter(
      statusConfig({
        logger,
        onStatus: () => {
          throw error;
        },
      })
    );
    const waitUntil = vi.fn<WaitUntil>();

    const response = await adapter.handleWebhook(
      webhook(statusNotification([failedStatus], WEBHOOK_PHONE_NUMBER_ID)),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "WhatsApp onStatus callback failed",
      {
        messageId: "wamid.outbound",
        phoneNumberId: WEBHOOK_PHONE_NUMBER_ID,
        status: "failed",
        error,
      }
    );
  });

  it("logs a rejecting onStatus callback once and still passes the next status", async () => {
    const error = new Error("rejected");
    const logger = createMockLogger();
    const onStatus = vi
      .fn<StatusCallback>()
      .mockImplementationOnce(() => Promise.reject(error));
    const adapter = new WhatsAppAdapter(statusConfig({ logger, onStatus }));
    const waitUntil = vi.fn<WaitUntil>();
    const first = statusUpdate("wamid.first", "sent");
    const second = statusUpdate("wamid.second", "delivered");

    const response = await adapter.handleWebhook(
      webhook(statusNotification([first, second], WEBHOOK_PHONE_NUMBER_ID)),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(onStatus.mock.calls).toEqual([
      [first, webhookContext],
      [second, webhookContext],
    ]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "WhatsApp onStatus callback failed",
      {
        messageId: "wamid.first",
        phoneNumberId: WEBHOOK_PHONE_NUMBER_ID,
        status: "sent",
        error,
      }
    );
  });

  it.each([
    [
      "throws synchronously",
      (error: Error): Promise<void> => {
        throw error;
      },
    ],
    [
      "returns a rejected promise",
      (error: Error): Promise<void> => Promise.reject(error),
    ],
  ])("handles the remaining statuses when a handleStatus override %s", async (_name, fail) => {
    const error = new Error("override failed");
    const logger = createMockLogger();
    const onStatus = vi.fn<StatusCallback>();
    const first = statusUpdate("wamid.first", "sent");
    const second = statusUpdate("wamid.second", "delivered");
    const third = statusUpdate("wamid.third", "read");

    class FailingFirstStatusAdapter extends WhatsAppAdapter {
      // Not `async`, so the synchronous case throws out of the call itself.
      protected override handleStatus(
        status: WhatsAppStatus,
        context: WhatsAppStatusContext
      ): Promise<void> {
        if (status.id === first.id) {
          return fail(error);
        }
        return super.handleStatus(status, context);
      }
    }
    const adapter = new FailingFirstStatusAdapter(
      statusConfig({ logger, onStatus })
    );
    const waitUntil = vi.fn<WaitUntil>();

    const response = await adapter.handleWebhook(
      webhook(
        statusNotification([first, second, third], WEBHOOK_PHONE_NUMBER_ID)
      ),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(onStatus.mock.calls).toEqual([
      [second, webhookContext],
      [third, webhookContext],
    ]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "Failed to handle WhatsApp status update",
      {
        messageId: "wamid.first",
        phoneNumberId: WEBHOOK_PHONE_NUMBER_ID,
        status: "sent",
        error,
      }
    );
  });

  it("logs a waitUntil that throws and still passes every status", async () => {
    const error = new Error("waitUntil unavailable");
    const logger = createMockLogger();
    const onStatus = vi.fn<StatusCallback>();
    const adapter = new WhatsAppAdapter(statusConfig({ logger, onStatus }));
    const waitUntil = vi.fn<WaitUntil>(() => {
      throw error;
    });
    const first = statusUpdate("wamid.first", "sent");
    const second = statusUpdate("wamid.second", "delivered");

    const response = await adapter.handleWebhook(
      webhook(statusNotification([first, second], WEBHOOK_PHONE_NUMBER_ID)),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "WhatsApp waitUntil failed for status updates",
      { error }
    );
    expect(onStatus.mock.calls).toEqual([
      [first, webhookContext],
      [second, webhookContext],
    ]);
  });

  it("passes one status at a time and settles the waitUntil task after the last callback", async () => {
    const firstGate = deferred();
    const secondGate = deferred();
    const secondCalled = deferred();
    const onStatus = vi
      .fn<StatusCallback>()
      .mockImplementationOnce(() => firstGate.promise)
      .mockImplementationOnce(() => {
        secondCalled.resolve();
        return secondGate.promise;
      });
    const adapter = new WhatsAppAdapter(statusConfig({ onStatus }));
    const waitUntil = vi.fn<WaitUntil>();
    const sent = statusUpdate("wamid.outbound", "sent");
    const delivered = statusUpdate("wamid.outbound", "delivered");

    // Resolves while the first callback's promise is still pending.
    const response = await adapter.handleWebhook(
      webhook(statusNotification([sent, delivered], WEBHOOK_PHONE_NUMBER_ID)),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    const task = registeredTask(waitUntil);
    let settled = false;
    const settlement = task.then(() => {
      settled = true;
    });

    await nextLoopTurn();
    expect(onStatus.mock.calls).toEqual([[sent, webhookContext]]);
    expect(settled).toBe(false);

    firstGate.resolve();
    await secondCalled.promise;
    expect(onStatus.mock.calls).toEqual([
      [sent, webhookContext],
      [delivered, webhookContext],
    ]);
    await nextLoopTurn();
    expect(settled).toBe(false);

    secondGate.resolve();
    await settlement;
    expect(onStatus).toHaveBeenCalledTimes(2);
    expect(waitUntil).toHaveBeenCalledOnce();
  });

  it("passes each status with its own change's phone number ID through one waitUntil task", async () => {
    const onStatus = vi.fn<StatusCallback>();
    const adapter = new WhatsAppAdapter(statusConfig({ onStatus }));
    const waitUntil = vi.fn<WaitUntil>();
    const first = statusUpdate("wamid.first", "sent");
    const second = statusUpdate("wamid.second", "delivered");
    const third = statusUpdate("wamid.third", "read");
    const fourth = statusUpdate("wamid.fourth", "failed");

    const response = await adapter.handleWebhook(
      webhook(
        changesNotification([
          [
            statusChange("555000111", [first, second]),
            statusChange("555000222", [third]),
          ],
          [statusChange("555000333", [fourth])],
        ])
      ),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(onStatus.mock.calls).toEqual([
      [first, { phoneNumberId: "555000111" }],
      [second, { phoneNumberId: "555000111" }],
      [third, { phoneNumberId: "555000222" }],
      [fourth, { phoneNumberId: "555000333" }],
    ]);
  });

  it("passes every status when the webhook has no waitUntil", async () => {
    const lastCalled = deferred();
    const first = statusUpdate("wamid.first", "sent");
    const second = statusUpdate("wamid.second", "delivered");
    const onStatus = vi.fn<StatusCallback>((status) => {
      if (status.id === second.id) {
        lastCalled.resolve();
      }
    });
    const adapter = new WhatsAppAdapter(statusConfig({ onStatus }));

    const response = await adapter.handleWebhook(
      webhook(statusNotification([first, second], WEBHOOK_PHONE_NUMBER_ID))
    );

    expect(response.status).toBe(200);
    await lastCalled.promise;
    expect(onStatus.mock.calls).toEqual([
      [first, webhookContext],
      [second, webhookContext],
    ]);
  });

  it.each([
    {
      name: "onStatus",
      create: (logger: Logger, fail: () => Promise<void>) =>
        new WhatsAppAdapter(statusConfig({ logger, onStatus: fail })),
      message: "WhatsApp onStatus callback failed",
      meta: {
        messageId: "wamid.outbound",
        phoneNumberId: WEBHOOK_PHONE_NUMBER_ID,
        status: "failed",
      },
    },
    {
      name: "a handleStatus override",
      create: (logger: Logger, fail: () => Promise<void>) => {
        class RejectingStatusAdapter extends WhatsAppAdapter {
          protected override handleStatus(): Promise<void> {
            return fail();
          }
        }
        return new RejectingStatusAdapter(statusConfig({ logger }));
      },
      message: "Failed to handle WhatsApp status update",
      meta: {
        messageId: "wamid.outbound",
        phoneNumberId: WEBHOOK_PHONE_NUMBER_ID,
        status: "failed",
      },
    },
  ])("leaves no unhandled rejection when $name rejects and the webhook has no waitUntil", async ({
    create,
    message,
    meta,
  }) => {
    const control = new Error("control");
    const error = new Error("rejected");
    const failed = deferred();
    const logger = createMockLogger();
    const adapter = create(logger, () => {
      failed.resolve();
      return Promise.reject(error);
    });

    const reasons = await unhandledRejectionsDuring(async () => {
      // Deliberately unhandled, so the collector is known to observe a
      // rejection in this run before it is trusted to report none.
      Promise.reject(control);
      const response = await adapter.handleWebhook(
        webhook(statusNotification([failedStatus], WEBHOOK_PHONE_NUMBER_ID))
      );
      expect(response.status).toBe(200);
      await failed.promise;
    });

    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBe(control);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(message, {
      ...meta,
      error,
    });
  });

  it.each([
    [
      "an empty statuses array",
      statusNotification([], WEBHOOK_PHONE_NUMBER_ID),
    ],
    [
      "no statuses field",
      changesNotification([[statusChange(WEBHOOK_PHONE_NUMBER_ID)]]),
    ],
    [
      "only an inbound message",
      notification([inbound({ from: "15551234567" })]),
    ],
  ])("starts no status task for a webhook with %s", async (_name, payload) => {
    const onStatus = vi.fn<StatusCallback>();
    const adapter = new WhatsAppAdapter(statusConfig({ onStatus }));
    const waitUntil = vi.fn<WaitUntil>();

    const response = await adapter.handleWebhook(webhook(payload), {
      waitUntil,
    });
    await nextLoopTurn();

    expect(response.status).toBe(200);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
  });

  it("accepts a status webhook without logging when onStatus is not configured", async () => {
    const logger = createMockLogger();
    const adapter = new WhatsAppAdapter(statusConfig({ logger }));

    const response = await adapter.handleWebhook(
      webhook(statusNotification([failedStatus], WEBHOOK_PHONE_NUMBER_ID))
    );
    await nextLoopTurn();

    expect(response.status).toBe(200);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    [
      "signed with another secret",
      (body: string) => makeSignature(body, "wrong-secret"),
    ],
    ["signed for another body", (body: string) => makeSignature(`${body} `)],
  ])("passes no status from a webhook %s", async (_name, sign) => {
    const onStatus = vi.fn<StatusCallback>();
    const adapter = new WhatsAppAdapter(statusConfig({ onStatus }));
    const waitUntil = vi.fn<WaitUntil>();
    const body = JSON.stringify(
      statusNotification([failedStatus], WEBHOOK_PHONE_NUMBER_ID)
    );

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "x-hub-signature-256": sign(body),
          "content-type": "application/json",
        },
        body,
      }),
      { waitUntil }
    );
    await nextLoopTurn();

    expect(response.status).toBe(401);
    expect(onStatus).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("dispatches an inbound message and passes a status from the same webhook", async () => {
    const onStatus = vi.fn<StatusCallback>();
    const adapter = new WhatsAppAdapter(statusConfig({ onStatus }));
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const waitUntil = vi.fn<WaitUntil>();
    const options = { waitUntil };
    const delivered = statusUpdate("wamid.outbound", "delivered");
    const [messageChange] = notification([
      inbound({ from: "15551234567" }),
    ]).entry.flatMap((entry) => entry.changes);

    const response = await adapter.handleWebhook(
      webhook(
        changesNotification([
          [statusChange(WEBHOOK_PHONE_NUMBER_ID, [delivered]), messageChange],
        ])
      ),
      options
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(onStatus).toHaveBeenCalledExactlyOnceWith(delivered, webhookContext);
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, , messageOptions] = vi.mocked(chat.processMessage).mock
      .calls[0];
    expect(threadId).toBe("whatsapp:123456789:15551234567");
    expect(messageOptions).toBe(options);
  });

  it("logs a change with unreadable statuses and still passes the others", async () => {
    const logger = createMockLogger();
    const onStatus = vi.fn<StatusCallback>();
    const adapter = new WhatsAppAdapter(statusConfig({ logger, onStatus }));
    const waitUntil = vi.fn<WaitUntil>();
    const dropped = statusUpdate("wamid.dropped", "sent");
    const kept = statusUpdate("wamid.kept", "delivered");
    const withoutMetadata = statusChange(WEBHOOK_PHONE_NUMBER_ID, [dropped]);
    Reflect.deleteProperty(withoutMetadata.value, "metadata");

    const response = await adapter.handleWebhook(
      webhook(
        changesNotification([
          [withoutMetadata, statusChange(WEBHOOK_PHONE_NUMBER_ID, [kept])],
        ])
      ),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(onStatus.mock.calls).toEqual([[kept, webhookContext]]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "Failed to read WhatsApp status updates",
      { error: expect.any(TypeError) }
    );
  });

  it("accepts a change without statuses or metadata without logging", async () => {
    const logger = createMockLogger();
    const onStatus = vi.fn<StatusCallback>();
    const adapter = new WhatsAppAdapter(statusConfig({ logger, onStatus }));
    const waitUntil = vi.fn<WaitUntil>();
    const bare = statusChange(WEBHOOK_PHONE_NUMBER_ID);
    Reflect.deleteProperty(bare.value, "metadata");

    const response = await adapter.handleWebhook(
      webhook(changesNotification([[bare]])),
      { waitUntil }
    );
    await nextLoopTurn();

    expect(response.status).toBe(200);
    expect(logger.error).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("passes no status when a later change makes the webhook reject", async () => {
    const error = new Error("user ID update failed");
    const onStatus = vi.fn<StatusCallback>();

    class FailingUserIdUpdateAdapter extends WhatsAppAdapter {
      protected override handleUserIdUpdate(): Promise<void> {
        return Promise.reject(error);
      }
    }
    const adapter = new FailingUserIdUpdateAdapter(statusConfig({ onStatus }));
    const waitUntil = vi.fn<WaitUntil>();
    const payload = changesNotification([
      [
        statusChange(WEBHOOK_PHONE_NUMBER_ID, [
          statusUpdate("wamid.first", "sent"),
        ]),
        ...userIdUpdateNotification([
          { user_id: { previous: "US.1", current: "US.2" } },
        ]).entry.flatMap((entry) => entry.changes),
      ],
    ]);

    await expect(
      adapter.handleWebhook(webhook(payload), { waitUntil })
    ).rejects.toBe(error);
    await nextLoopTurn();

    expect(onStatus).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });
});

describe("handleWebhook - WhatsApp Business app and account changes", () => {
  type ChangeCallbacks = Pick<
    WhatsAppAdapterConfig,
    | "onAccountUpdate"
    | "onAppStateSync"
    | "onHistory"
    | "onHistoryMedia"
    | "onMessageEcho"
    | "onUnhandledChange"
  >;
  type Callback<K extends keyof ChangeCallbacks> = NonNullable<
    ChangeCallbacks[K]
  >;

  const phoneNumberContext = {
    displayPhoneNumber: "15550000000",
    entryId: "102290129340398",
    phoneNumberId: "123456789",
  };
  const echoContact = {
    user_id: "US.13491208655302741918",
    wa_id: "15551234567",
  };

  function changeConfig(overrides: ChangeCallbacks & { logger?: Logger } = {}) {
    return {
      accessToken: "test-token",
      appSecret: "test-secret",
      phoneNumberId: "123456789",
      verifyToken: "test-verify-token",
      userName: "test-bot",
      logger: createMockLogger(),
      ...overrides,
    };
  }

  function firstValue<T extends { entry: Array<{ changes: unknown[] }> }>(
    payload: T
  ): T["entry"][number]["changes"][number] extends { value: infer V }
    ? V
    : never {
    return (payload.entry[0].changes[0] as { value: never }).value;
  }

  it("passes each message echo with its contact to onMessageEcho in order and never dispatches it as a chat message", async () => {
    const onMessageEcho = vi.fn<Callback<"onMessageEcho">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onMessageEcho }));
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const waitUntil = vi.fn<WaitUntil>();
    const [textEcho, revokeEcho] = firstValue(
      coexistence.messageEcho
    ).message_echoes;

    const response = await adapter.handleWebhook(
      webhook(coexistence.messageEcho),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    const context = {
      ...phoneNumberContext,
      contact: echoContact,
      field: "smb_message_echoes",
    };
    expect(onMessageEcho.mock.calls).toEqual([
      [textEcho, context],
      [revokeEcho, context],
    ]);
    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(chat.processAction).not.toHaveBeenCalled();
    expect(chat.processReaction).not.toHaveBeenCalled();
  });

  it("passes an edit echo with the edited message and its media URL", async () => {
    const onMessageEcho = vi.fn<Callback<"onMessageEcho">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onMessageEcho }));
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.messageEchoEdit), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    const [echo] = onMessageEcho.mock.calls[0];
    expect(echo.type).toBe("edit");
    expect(echo.edit?.original_message_id).toBe("wamid.echo-image");
    expect(echo.edit?.message.image?.url).toBe(
      "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1234567890"
    );
  });

  it("passes a history chunk with its threads and media placeholders to onHistory", async () => {
    const onHistory = vi.fn<Callback<"onHistory">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onHistory }));
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.history), { waitUntil });
    await registeredTask(waitUntil);

    expect(onHistory).toHaveBeenCalledExactlyOnceWith(
      firstValue(coexistence.history).history[0],
      { ...phoneNumberContext, field: "history" }
    );
    const [chunk] = onHistory.mock.calls[0];
    expect(chunk.metadata).toEqual({ chunk_order: 1, phase: 0, progress: 55 });
    expect(chunk.threads?.[0]?.messages.map((message) => message.type)).toEqual(
      ["text", "media_placeholder", "text"]
    );
  });

  it("passes a declined history share to onHistory with error code 2593109", async () => {
    const onHistory = vi.fn<Callback<"onHistory">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onHistory }));
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.historyDeclined), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    const [chunk] = onHistory.mock.calls[0];
    expect(chunk.threads).toBeUndefined();
    expect(chunk.errors?.[0]?.code).toBe(
      WHATSAPP_HISTORY_SHARING_DECLINED_ERROR_CODE
    );
    expect(WHATSAPP_HISTORY_SHARING_DECLINED_ERROR_CODE).toBe(2_593_109);
  });

  it("passes a business history media follow-up to onHistoryMedia as outbound and not to onMessageEcho", async () => {
    const onHistoryMedia = vi.fn<Callback<"onHistoryMedia">>();
    const onMessageEcho = vi.fn<Callback<"onMessageEcho">>();
    const adapter = new WhatsAppAdapter(
      changeConfig({ onHistoryMedia, onMessageEcho })
    );
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.historyMedia), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    expect(onHistoryMedia).toHaveBeenCalledExactlyOnceWith(
      {
        direction: "outbound",
        message: firstValue(coexistence.historyMedia).message_echoes[0],
      },
      { ...phoneNumberContext, field: "history" }
    );
    expect(onMessageEcho).not.toHaveBeenCalled();
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("passes a user history media follow-up under messages to onHistoryMedia as inbound without dispatching it", async () => {
    const onHistoryMedia = vi.fn<Callback<"onHistoryMedia">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onHistoryMedia }));
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.historyMediaInbound), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    expect(onHistoryMedia).toHaveBeenCalledExactlyOnceWith(
      {
        direction: "inbound",
        message: firstValue(coexistence.historyMediaInbound).messages[0],
      },
      { ...phoneNumberContext, field: "history" }
    );
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("passes each contact change to onAppStateSync in order", async () => {
    const onAppStateSync = vi.fn<Callback<"onAppStateSync">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onAppStateSync }));
    const waitUntil = vi.fn<WaitUntil>();
    const [added, removed] = firstValue(coexistence.appStateSync).state_sync;

    await adapter.handleWebhook(webhook(coexistence.appStateSync), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    const context = { ...phoneNumberContext, field: "smb_app_state_sync" };
    expect(onAppStateSync.mock.calls).toEqual([
      [added, context],
      [removed, context],
    ]);
  });

  it("passes a PARTNER_REMOVED account update with its disconnect reason and the partner entry ID", async () => {
    const onAccountUpdate = vi.fn<Callback<"onAccountUpdate">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onAccountUpdate }));
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.partnerRemoved), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    expect(onAccountUpdate).toHaveBeenCalledExactlyOnceWith(
      firstValue(coexistence.partnerRemoved),
      { entryId: "2949482758682047", field: "account_update", time: 1739212624 }
    );
    const [update] = onAccountUpdate.mock.calls[0];
    expect(update.disconnection_info).toEqual({
      initiated_by: "SYSTEM",
      reason: "PRIMARY_INACTIVITY",
    });
    expect(update.waba_info?.waba_id).toBe("102290129340398");
  });

  it("passes an ACCOUNT_OFFBOARDED account update", async () => {
    const onAccountUpdate = vi.fn<Callback<"onAccountUpdate">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onAccountUpdate }));
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.accountOffboarded), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    expect(onAccountUpdate).toHaveBeenCalledExactlyOnceWith(
      { event: "ACCOUNT_OFFBOARDED" },
      { entryId: "102290129340398", field: "account_update", time: 1768477204 }
    );
  });

  it("passes a field the adapter does not handle to onUnhandledChange with its raw value", async () => {
    const onUnhandledChange = vi.fn<Callback<"onUnhandledChange">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onUnhandledChange }));
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.templateStatusUpdate), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    expect(onUnhandledChange).toHaveBeenCalledExactlyOnceWith(
      "message_template_status_update",
      firstValue(coexistence.templateStatusUpdate),
      {
        entryId: "102290129340398",
        field: "message_template_status_update",
        time: 1739321024,
      }
    );
  });

  it("adds the business phone number to the onUnhandledChange context when the value has metadata", async () => {
    const onUnhandledChange = vi.fn<Callback<"onUnhandledChange">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onUnhandledChange }));
    const waitUntil = vi.fn<WaitUntil>();
    const value = {
      messaging_product: "whatsapp",
      metadata: {
        display_phone_number: "15550000000",
        phone_number_id: "123456789",
      },
      calls: [{ id: "wacid.1", event: "connect" }],
    };

    await adapter.handleWebhook(
      webhook({
        object: "whatsapp_business_account",
        entry: [
          { id: "102290129340398", changes: [{ field: "calls", value }] },
        ],
      }),
      { waitUntil }
    );
    await registeredTask(waitUntil);

    expect(onUnhandledChange).toHaveBeenCalledExactlyOnceWith("calls", value, {
      ...phoneNumberContext,
      field: "calls",
    });
  });

  it("falls through to onUnhandledChange for a typed field whose callback is not set", async () => {
    const onUnhandledChange = vi.fn<Callback<"onUnhandledChange">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onUnhandledChange }));
    const waitUntil = vi.fn<WaitUntil>();
    const payloads = [
      coexistence.messageEcho,
      coexistence.history,
      coexistence.historyMedia,
      coexistence.appStateSync,
      coexistence.partnerRemoved,
    ];

    for (const payload of payloads) {
      await adapter.handleWebhook(webhook(payload), { waitUntil });
    }
    await Promise.all(waitUntil.mock.calls.map(([task]) => task));

    expect(
      onUnhandledChange.mock.calls.map(([field, value]) => [field, value])
    ).toEqual(
      payloads.map((payload) => [
        payload.entry[0].changes[0].field,
        payload.entry[0].changes[0].value,
      ])
    );
  });

  it("does not pass a typed field to onUnhandledChange when its callback is set", async () => {
    const onUnhandledChange = vi.fn<Callback<"onUnhandledChange">>();
    const adapter = new WhatsAppAdapter(
      changeConfig({
        onAccountUpdate: vi.fn(),
        onAppStateSync: vi.fn(),
        onHistory: vi.fn(),
        onHistoryMedia: vi.fn(),
        onMessageEcho: vi.fn(),
        onUnhandledChange,
      })
    );
    const waitUntil = vi.fn<WaitUntil>();

    for (const payload of [
      coexistence.messageEcho,
      coexistence.history,
      coexistence.historyMedia,
      coexistence.appStateSync,
      coexistence.partnerRemoved,
      events.delivered,
    ]) {
      await adapter.handleWebhook(webhook(payload), { waitUntil });
    }
    await Promise.all(waitUntil.mock.calls.map(([task]) => task));

    expect(onUnhandledChange).not.toHaveBeenCalled();
  });

  it("runs an overridden handler without a config callback and does not fall through", async () => {
    const seen: string[] = [];
    const onUnhandledChange = vi.fn<Callback<"onUnhandledChange">>();
    class EchoAdapter extends WhatsAppAdapter {
      protected override async handleMessageEcho(
        echo: WhatsAppMessageEcho,
        context: WhatsAppMessageEchoContext
      ): Promise<void> {
        seen.push(`${context.field}:${echo.id}`);
        await super.handleMessageEcho(echo, context);
      }
    }
    const adapter = new EchoAdapter(changeConfig({ onUnhandledChange }));
    const waitUntil = vi.fn<WaitUntil>();

    await adapter.handleWebhook(webhook(coexistence.messageEcho), {
      waitUntil,
    });
    await registeredTask(waitUntil);

    expect(seen).toEqual([
      "smb_message_echoes:wamid.echo-text",
      "smb_message_echoes:wamid.echo-revoke",
    ]);
    expect(onUnhandledChange).not.toHaveBeenCalled();
  });

  it("creates no task and logs nothing when no change callback is set", async () => {
    const logger = createMockLogger();
    const adapter = new WhatsAppAdapter(changeConfig({ logger }));
    const waitUntil = vi.fn<WaitUntil>();
    const [withoutMetadata] = structuredClone(coexistence.history).entry[0]
      .changes;
    Reflect.deleteProperty(withoutMetadata.value, "metadata");

    for (const payload of [
      ...Object.values(coexistence),
      {
        object: "whatsapp_business_account" as const,
        entry: [{ id: "102290129340398", changes: [withoutMetadata] }],
      },
    ]) {
      const response = await adapter.handleWebhook(webhook(payload), {
        waitUntil,
      });
      expect(response.status).toBe(200);
    }
    await nextLoopTurn();

    expect(waitUntil).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("runs the changes of one webhook in payload order, each after the previous settles", async () => {
    const calls: string[] = [];
    const first = deferred();
    const adapter = new WhatsAppAdapter(
      changeConfig({
        onAccountUpdate: async (update) => {
          calls.push(`account:${update.event}`);
          await first.promise;
          calls.push("account:done");
        },
        onMessageEcho: (echo) => {
          calls.push(`echo:${echo.id}`);
        },
      })
    );
    const waitUntil = vi.fn<WaitUntil>();
    const payload = {
      object: "whatsapp_business_account" as const,
      entry: [
        ...coexistence.accountOffboarded.entry,
        ...coexistence.messageEcho.entry,
      ],
    };

    await adapter.handleWebhook(webhook(payload), { waitUntil });
    await nextLoopTurn();
    expect(calls).toEqual(["account:ACCOUNT_OFFBOARDED"]);

    first.resolve();
    await registeredTask(waitUntil);
    expect(calls).toEqual([
      "account:ACCOUNT_OFFBOARDED",
      "account:done",
      "echo:wamid.echo-text",
      "echo:wamid.echo-revoke",
    ]);
  });

  it("logs a throwing callback and still runs the next change", async () => {
    const error = new Error("boom");
    const logger = createMockLogger();
    const onMessageEcho = vi
      .fn<Callback<"onMessageEcho">>()
      .mockRejectedValueOnce(error);
    const adapter = new WhatsAppAdapter(
      changeConfig({ logger, onMessageEcho })
    );
    const waitUntil = vi.fn<WaitUntil>();

    const response = await adapter.handleWebhook(
      webhook(coexistence.messageEcho),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(onMessageEcho).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "WhatsApp onMessageEcho callback failed",
      {
        entryId: "102290129340398",
        field: "smb_message_echoes",
        phoneNumberId: "123456789",
        error,
      }
    );
  });

  it("logs an overridden handler that throws and still runs the next change", async () => {
    const error = new Error("override failed");
    const logger = createMockLogger();
    const onMessageEcho = vi.fn<Callback<"onMessageEcho">>();
    class FailingAccountAdapter extends WhatsAppAdapter {
      protected override handleAccountUpdate(): Promise<void> {
        return Promise.reject(error);
      }
    }
    const adapter = new FailingAccountAdapter(
      changeConfig({ logger, onMessageEcho })
    );
    const waitUntil = vi.fn<WaitUntil>();
    const payload = {
      object: "whatsapp_business_account" as const,
      entry: [
        ...coexistence.accountOffboarded.entry,
        ...coexistence.messageEcho.entry,
      ],
    };

    await adapter.handleWebhook(webhook(payload), { waitUntil });
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();

    expect(onMessageEcho).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "Failed to handle WhatsApp webhook change",
      { error }
    );
  });

  it("logs a change without metadata when a handler would act and still passes the others", async () => {
    const logger = createMockLogger();
    const onAppStateSync = vi.fn<Callback<"onAppStateSync">>();
    const adapter = new WhatsAppAdapter(
      changeConfig({ logger, onAppStateSync })
    );
    const waitUntil = vi.fn<WaitUntil>();
    const [change] = structuredClone(coexistence.appStateSync).entry[0].changes;
    Reflect.deleteProperty(change.value, "metadata");
    const payload = {
      object: "whatsapp_business_account" as const,
      entry: [
        { id: "102290129340398", changes: [change] },
        ...coexistence.appStateSync.entry,
      ],
    };

    await adapter.handleWebhook(webhook(payload), { waitUntil });
    await registeredTask(waitUntil);

    expect(onAppStateSync).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "WhatsApp webhook change has no metadata",
      { entryId: "102290129340398", field: "smb_app_state_sync" }
    );
  });

  it("logs a throwing waitUntil and still runs the change callbacks", async () => {
    const logger = createMockLogger();
    const onAccountUpdate = vi.fn<Callback<"onAccountUpdate">>();
    const adapter = new WhatsAppAdapter(
      changeConfig({ logger, onAccountUpdate })
    );
    const error = new Error("waitUntil failed");

    const response = await adapter.handleWebhook(
      webhook(coexistence.accountOffboarded),
      {
        waitUntil: () => {
          throw error;
        },
      }
    );
    await nextLoopTurn();

    expect(response.status).toBe(200);
    expect(onAccountUpdate).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "WhatsApp waitUntil failed for webhook changes",
      { error }
    );
  });

  it("registers separate tasks for the statuses and the changes of one webhook", async () => {
    const onStatus = vi.fn<StatusCallback>();
    const onAccountUpdate = vi.fn<Callback<"onAccountUpdate">>();
    const adapter = new WhatsAppAdapter({
      ...changeConfig({ onAccountUpdate }),
      onStatus,
    });
    const waitUntil = vi.fn<WaitUntil>();
    const status: WhatsAppStatus = {
      id: "wamid.outbound",
      status: "delivered",
      timestamp: "1700000005",
      recipient_id: "15551234567",
    };

    const response = await adapter.handleWebhook(
      webhook({
        object: "whatsapp_business_account",
        entry: [
          ...statusNotification([status], "123456789").entry,
          ...coexistence.accountOffboarded.entry,
        ],
      }),
      { waitUntil }
    );
    await Promise.all(waitUntil.mock.calls.map(([task]) => task));

    expect(response.status).toBe(200);
    expect(waitUntil).toHaveBeenCalledTimes(2);
    expect(onStatus).toHaveBeenCalledExactlyOnceWith(status, {
      phoneNumberId: "123456789",
    });
    expect(onAccountUpdate).toHaveBeenCalledOnce();
  });

  it("calls no callback for a webhook with an invalid signature", async () => {
    const onMessageEcho = vi.fn<Callback<"onMessageEcho">>();
    const onUnhandledChange = vi.fn<Callback<"onUnhandledChange">>();
    const adapter = new WhatsAppAdapter(
      changeConfig({ onMessageEcho, onUnhandledChange })
    );
    const waitUntil = vi.fn<WaitUntil>();
    const body = JSON.stringify(coexistence.messageEcho);

    const response = await adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "x-hub-signature-256": makeSignature(body, "wrong-secret"),
          "content-type": "application/json",
        },
        body,
      }),
      { waitUntil }
    );
    await nextLoopTurn();

    expect(response.status).toBe(401);
    expect(onMessageEcho).not.toHaveBeenCalled();
    expect(onUnhandledChange).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("runs the callbacks without waitUntil", async () => {
    const onAccountUpdate = vi.fn<Callback<"onAccountUpdate">>();
    const adapter = new WhatsAppAdapter(changeConfig({ onAccountUpdate }));

    const response = await adapter.handleWebhook(
      webhook(coexistence.accountOffboarded)
    );
    await nextLoopTurn();

    expect(response.status).toBe(200);
    expect(onAccountUpdate).toHaveBeenCalledOnce();
  });

  it("passes the six change callbacks through createWhatsAppAdapter", async () => {
    const callbacks = {
      onAccountUpdate: vi.fn<Callback<"onAccountUpdate">>(),
      onAppStateSync: vi.fn<Callback<"onAppStateSync">>(),
      onHistory: vi.fn<Callback<"onHistory">>(),
      onHistoryMedia: vi.fn<Callback<"onHistoryMedia">>(),
      onMessageEcho: vi.fn<Callback<"onMessageEcho">>(),
      onUnhandledChange: vi.fn<Callback<"onUnhandledChange">>(),
    };
    const adapter = createWhatsAppAdapter({
      ...changeConfig(),
      ...callbacks,
    });
    const waitUntil = vi.fn<WaitUntil>();

    for (const payload of [
      coexistence.messageEcho,
      coexistence.history,
      coexistence.historyMedia,
      coexistence.appStateSync,
      coexistence.partnerRemoved,
      coexistence.templateStatusUpdate,
    ]) {
      await adapter.handleWebhook(webhook(payload), { waitUntil });
    }
    await Promise.all(waitUntil.mock.calls.map(([task]) => task));

    for (const callback of Object.values(callbacks)) {
      expect(callback).toHaveBeenCalled();
    }
  });
});

describe("handleWebhook - business-scoped user IDs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    {
      name: "phone and BSUID",
      contact: {
        profile: { name: "User" },
        wa_id: "15551234567",
        user_id: "US.13491208655302741918",
      },
      message: {
        from: "15551234567",
        from_user_id: "US.13491208655302741918",
      },
      userId: "15551234567",
    },
    {
      name: "username without phone",
      contact: {
        profile: { name: "User", username: "exampleuser" },
        user_id: "US.13491208655302741918",
      },
      message: { from_user_id: "US.13491208655302741918" },
      userId: "US.13491208655302741918",
    },
    {
      name: "username with phone",
      contact: {
        profile: { name: "User", username: "exampleuser" },
        wa_id: "15551234567",
        user_id: "US.13491208655302741918",
      },
      message: {
        from: "15551234567",
        from_user_id: "US.13491208655302741918",
      },
      userId: "15551234567",
    },
    {
      name: "parent BSUID",
      contact: {
        profile: { name: "User", username: "exampleuser" },
        wa_id: "15551234567",
        user_id: "US.13491208655302741918",
        parent_user_id: "US.ENT.11815799212886844830",
      },
      message: {
        from: "15551234567",
        from_user_id: "US.13491208655302741918",
        from_parent_user_id: "US.ENT.11815799212886844830",
      },
      userId: "15551234567",
    },
  ])("handles $name webhooks", async ({ contact, message, userId }) => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      webhook(notification([inbound(message)], [contact]))
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, parsed] = vi.mocked(chat.processMessage).mock.calls[0];
    expect(threadId).toBe(`whatsapp:123456789:${userId}`);
    expect(typeof parsed).not.toBe("function");
    if (typeof parsed !== "function") {
      expect(parsed.author.userId).toBe(userId);
      expect(parsed.raw).toMatchObject({ contact, userId });
    }
  });

  it("treats empty phone fields as absent for username users", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.reply" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    // Meta can send `from` and `wa_id` as empty strings, instead of omitting
    // them, when a username user does not share their phone number.
    const response = await adapter.handleWebhook(
      webhook(
        notification(
          [inbound({ from: "", from_user_id: "US.13491208655302741918" })],
          [
            {
              profile: { name: "User", username: "@exampleuser" },
              wa_id: "",
              user_id: "US.13491208655302741918",
            },
          ]
        )
      )
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId] = vi.mocked(chat.processMessage).mock.calls[0];
    expect(threadId).toBe("whatsapp:123456789:US.13491208655302741918");

    await adapter.postMessage(threadId, { markdown: "Reply" });
    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.recipient).toBe("US.13491208655302741918");
    expect(body).not.toHaveProperty("to");
    fetchSpy.mockRestore();
  });

  it("treats an empty system message sender as absent", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      webhook(
        notification([
          {
            from: "",
            id: "wamid.system",
            timestamp: "1700000001",
            type: "system",
            system: {
              body: "User A changed their business-scoped user ID",
              wa_id: "",
              user_id: "US.NEW",
              type: "user_changed_number",
            },
          },
        ])
      )
    );

    await expect(
      chat.getState().get("whatsapp:identity:alias:123456789:US.NEW")
    ).resolves.toBe("US.NEW");
  });

  it("sends both known identifiers from a preserved phone thread", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);
    const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.reply" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    await adapter.handleWebhook(
      webhook(
        notification(
          [
            inbound({
              from: "15551234567",
              from_user_id: "US.13491208655302741918",
            }),
          ],
          [
            {
              profile: { name: "User" },
              wa_id: "15551234567",
              user_id: "US.13491208655302741918",
            },
          ]
        )
      )
    );
    await adapter.postMessage("whatsapp:123456789:15551234567", {
      markdown: "Reply",
    });

    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.to).toBe("15551234567");
    expect(body.recipient).toBe("US.13491208655302741918");
    fetchSpy.mockRestore();
  });

  it("preserves identity across BSUID rotation system messages", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      webhook(
        notification(
          [inbound({ from: "15551234567", from_user_id: "US.OLD" })],
          [
            {
              profile: { name: "User" },
              wa_id: "15551234567",
              user_id: "US.OLD",
            },
          ]
        )
      )
    );
    // Meta's system payload carries only the NEW identifiers; the old
    // number rides in the message-level `from`.
    await adapter.handleWebhook(webhook(events.numberChanged));
    await adapter.handleWebhook(
      webhook(
        notification(
          [inbound({ from_user_id: "US.NEW" })],
          [
            {
              profile: { name: "User", username: "exampleuser" },
              user_id: "US.NEW",
            },
          ]
        )
      )
    );

    expect(chat.processMessage).toHaveBeenCalledTimes(2);
    const [, threadId, parsed] = vi.mocked(chat.processMessage).mock.calls[1];
    expect(threadId).toBe("whatsapp:123456789:15551234567");
    expect(typeof parsed).not.toBe("function");
    if (typeof parsed !== "function") {
      expect(parsed.author.userId).toBe("15551234567");
    }

    const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.reply" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    await adapter.postMessage("whatsapp:123456789:15551234567", {
      markdown: "Reply",
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.to).toBe("15557654321");
    expect(body.recipient).toBe("US.NEW");
    fetchSpy.mockRestore();
  });

  it("preserves identity across number change system messages", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      webhook(
        notification([inbound({ from: "15551234567", from_user_id: "US.OLD" })])
      )
    );
    await adapter.handleWebhook(webhook(events.numberChanged));
    await adapter.handleWebhook(
      webhook(
        notification([inbound({ from: "15557654321", from_user_id: "US.NEW" })])
      )
    );

    expect(chat.processMessage).toHaveBeenCalledTimes(2);
    const [, threadId] = vi.mocked(chat.processMessage).mock.calls[1];
    expect(threadId).toBe("whatsapp:123456789:15551234567");
  });

  it("links the new phone number to a BSUID thread after a user_id_update", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      webhook(notification([inbound({ from_user_id: "US.OLD" })]))
    );
    await adapter.handleWebhook(webhook(events.userIdChanged));
    await adapter.handleWebhook(webhook(events.userIdUpdate));
    await adapter.handleWebhook(
      webhook(notification([inbound({ from: "15557654321" })]))
    );

    expect(chat.processMessage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(chat.processMessage).mock.calls[1][1]).toBe(
      "whatsapp:123456789:US.OLD"
    );
  });

  it("clears a stale phone route after a user_id_update rotation", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      webhook(
        notification(
          [inbound({ from: "15551234567", from_user_id: "US.OLD" })],
          [
            {
              profile: { name: "User" },
              wa_id: "15551234567",
              user_id: "US.OLD",
            },
          ]
        )
      )
    );
    // No wa_id on the update: the user no longer shares a phone number,
    // so the stored phone route must be dropped.
    await adapter.handleWebhook(
      webhook(
        userIdUpdateNotification([
          {
            detail: "User id for User has been updated.",
            timestamp: "1700000001",
            user_id: { previous: "US.OLD", current: "US.NEW" },
          },
        ])
      )
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.reply" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    await adapter.postMessage("whatsapp:123456789:15551234567", {
      markdown: "Reply",
    });

    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.recipient).toBe("US.NEW");
    expect(body).not.toHaveProperty("to");
    fetchSpy.mockRestore();
  });

  it("preserves a BSUID-keyed thread across a user_id_update rotation", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    // Username-only user: no phone anywhere, thread keyed by the BSUID.
    await adapter.handleWebhook(
      webhook(
        notification(
          [inbound({ from_user_id: "US.OLD" })],
          [
            {
              profile: { name: "User", username: "exampleuser" },
              user_id: "US.OLD",
            },
          ]
        )
      )
    );
    await adapter.handleWebhook(
      webhook(
        userIdUpdateNotification([
          {
            detail: "User id for User has been updated.",
            timestamp: "1700000001",
            user_id: { previous: "US.OLD", current: "US.NEW" },
          },
        ])
      )
    );
    await adapter.handleWebhook(
      webhook(
        notification(
          [inbound({ from_user_id: "US.NEW" })],
          [
            {
              profile: { name: "User", username: "exampleuser" },
              user_id: "US.NEW",
            },
          ]
        )
      )
    );

    expect(chat.processMessage).toHaveBeenCalledTimes(2);
    const [, threadId] = vi.mocked(chat.processMessage).mock.calls[1];
    expect(threadId).toBe("whatsapp:123456789:US.OLD");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.reply" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    await adapter.postMessage("whatsapp:123456789:US.OLD", {
      markdown: "Reply",
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.recipient).toBe("US.NEW");
    expect(body).not.toHaveProperty("to");
    fetchSpy.mockRestore();
  });

  it("keeps the pre-change thread when a number change arrives without prior state", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    // System message first — e.g. a fresh deploy over an existing
    // conversation. The old number in `from` must stay canonical.
    await adapter.handleWebhook(webhook(events.numberChanged));
    await adapter.handleWebhook(
      webhook(
        notification([inbound({ from: "15557654321", from_user_id: "US.NEW" })])
      )
    );

    expect(chat.processMessage).toHaveBeenCalledTimes(1);
    const [, threadId] = vi.mocked(chat.processMessage).mock.calls[0];
    expect(threadId).toBe("whatsapp:123456789:15551234567");
  });

  it("skips redundant identity writes for repeat messages", async () => {
    const adapter = createTestAdapter();
    const state = createMockState();
    const chat = createMockChatInstance({ state });
    await adapter.initialize(chat);
    const setSpy = vi.spyOn(state, "set");

    const contact = {
      profile: { name: "User" },
      wa_id: "15551234567",
      user_id: "US.13491208655302741918",
    };
    const message = {
      from: "15551234567",
      from_user_id: "US.13491208655302741918",
    };

    await adapter.handleWebhook(
      webhook(notification([inbound(message)], [contact]))
    );
    expect(setSpy).toHaveBeenCalled();

    setSpy.mockClear();
    await adapter.handleWebhook(
      webhook(notification([inbound({ ...message, id: "wamid.2" })], [contact]))
    );
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("falls back to the user ID when the profile name is empty", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      webhook(
        notification(
          [inbound({ from: "15551234567" })],
          [{ profile: { name: "" }, wa_id: "15551234567" }]
        )
      )
    );

    const [, , parsed] = vi.mocked(chat.processMessage).mock.calls[0];
    expect(typeof parsed).not.toBe("function");
    if (typeof parsed !== "function") {
      expect(parsed.author.userName).toBe("15551234567");
      expect(parsed.author.fullName).toBe("15551234567");
    }
  });

  it("decodes chat callback data in interactive button replies", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      webhook(
        notification(
          [
            inbound({
              from: "15551234567",
              type: "interactive",
              text: undefined,
              interactive: {
                type: "button_reply",
                button_reply: {
                  id: 'chat:{"a":"approve","v":"order-1"}',
                  title: "Approve",
                },
              },
            }),
          ],
          [{ profile: { name: "Ada" }, wa_id: "15551234567" }]
        )
      )
    );

    expect(response.status).toBe(200);
    expect(chat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "approve",
        value: "order-1",
        threadId: "whatsapp:123456789:15551234567",
      }),
      undefined
    );
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an encoded value",
      'chat:{"a":"pick","v":"plan-pro"}',
      { actionId: "pick", value: "plan-pro" },
    ],
    [
      "the row title when the payload has no value",
      'chat:{"a":"pick"}',
      { actionId: "pick", value: "Pro plan" },
    ],
    [
      "an ID that is not chat callback data",
      "legacy-row",
      { actionId: "legacy-row", value: "legacy-row" },
    ],
  ])("routes an interactive list reply with %s", async (_label, id, expected) => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      webhook(
        notification(
          [
            inbound({
              from: "15551234567",
              type: "interactive",
              text: undefined,
              interactive: {
                type: "list_reply",
                list_reply: { id, title: "Pro plan" },
              },
            }),
          ],
          [{ profile: { name: "Ada" }, wa_id: "15551234567" }]
        )
      )
    );

    expect(response.status).toBe(200);
    expect(chat.processAction).toHaveBeenCalledTimes(1);
    expect(chat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        ...expected,
        threadId: "whatsapp:123456789:15551234567",
      }),
      undefined
    );
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("ignores an interactive reply of a type it does not handle", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      webhook(
        notification(
          [
            inbound({
              from: "15551234567",
              type: "interactive",
              text: undefined,
              interactive: {
                type: "list_reply",
                button_reply: { id: "approve", title: "Approve" },
              },
            }),
          ],
          [{ profile: { name: "Ada" }, wa_id: "15551234567" }]
        )
      )
    );

    expect(response.status).toBe(200);
    expect(chat.processAction).not.toHaveBeenCalled();
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("ignores messages without a phone number or BSUID", async () => {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      webhook(notification([inbound({})]))
    );

    expect(response.status).toBe(200);
    expect(chat).not.toHaveDispatched("processMessage");
  });
});

// ---------------------------------------------------------------------------
// postMessage
// ---------------------------------------------------------------------------

describe("postMessage", () => {
  let fetchSpy: MockInstance;

  const makeGraphApiResponse = () =>
    new Response(JSON.stringify({ messages: [{ id: "wamid.sent123" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(global, "fetch")
      .mockImplementation(() => Promise.resolve(makeGraphApiResponse()));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("plain text calls Graph API with correct payload", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.postMessage("whatsapp:123456789:15551234567", {
      markdown: "Hello there",
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/123456789/messages");
    const sent = JSON.parse(init?.body as string);
    expect(sent.type).toBe("text");
    expect(sent.to).toBe("15551234567");
    expect(result.id).toBe("wamid.sent123");
  });

  it("accepts a recipient string in protected send helpers", async () => {
    const adapter = createTestAdapter() as unknown as {
      sendSingleTextMessage(
        threadId: string,
        to: string,
        text: string
      ): Promise<{ raw: { phoneNumberId: string } }>;
    };
    const result = await adapter.sendSingleTextMessage(
      "whatsapp:222222222222:5519999999999",
      "5519999999999",
      "Hi"
    );

    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/222222222222/messages");
    expect(JSON.parse(String(init?.body)).to).toBe("5519999999999");
    expect(result.raw.phoneNumberId).toBe("222222222222");
  });

  it("sends a reply from the phone number that received the thread", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.postMessage(
      "whatsapp:222222222222:5519999999999",
      { markdown: "Hi" }
    );

    const [url] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/222222222222/messages");
    expect(result.raw.phoneNumberId).toBe("222222222222");
  });

  it("sends an interactive card from the phone number that received the thread", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.postMessage(
      "whatsapp:222222222222:5519999999999",
      {
        card: {
          type: "card",
          title: "Choose",
          children: [
            {
              type: "actions",
              children: [{ type: "button", id: "yes", label: "Yes" }],
            },
          ],
        },
      }
    );

    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/222222222222/messages");
    const sent = JSON.parse(init?.body as string);
    expect(sent.type).toBe("interactive");
    expect(sent.to).toBe("5519999999999");
    expect(result.raw.phoneNumberId).toBe("222222222222");
  });

  it.each([
    "whatsapp:123?x=:15551234567",
    "whatsapp:123/../456:15551234567",
    "whatsapp:abc:15551234567",
  ])("rejects %s without calling the Graph API", async (threadId) => {
    const adapter = createTestAdapter();

    await expect(
      adapter.postMessage(threadId, { markdown: "Hi" })
    ).rejects.toThrow(ValidationError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    "US.13491208655302741918",
    "US.ENT.11815799212886844830",
  ])("sends %s threads through recipient without to", async (userId) => {
    const adapter = createTestAdapter();
    await adapter.postMessage(`whatsapp:123456789:${userId}`, {
      markdown: "Hello there",
    });

    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(sent.recipient).toBe(userId);
    expect(sent).not.toHaveProperty("to");
  });

  it("long message splits and sends multiple requests", async () => {
    const adapter = createTestAdapter();
    const longText = "a".repeat(5000);
    await adapter.postMessage("whatsapp:123456789:15551234567", {
      markdown: longText,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("sends interactive messages to BSUID recipients", async () => {
    const adapter = createTestAdapter();
    await adapter.postMessage("whatsapp:123456789:US.13491208655302741918", {
      card: {
        type: "card",
        title: "Choose",
        children: [
          {
            type: "actions",
            children: [{ type: "button", id: "yes", label: "Yes" }],
          },
        ],
      },
    });

    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(sent.type).toBe("interactive");
    expect(sent.recipient).toBe("US.13491208655302741918");
    expect(sent).not.toHaveProperty("to");
  });
});

describe("API errors", () => {
  let fetchSpy: MockInstance;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  const operations = [
    {
      name: "message sends",
      run: (adapter: WhatsAppAdapter) =>
        adapter.postMessage("whatsapp:123456789:15551234567", "hello"),
    },
    {
      name: "media uploads",
      run: (adapter: WhatsAppAdapter) =>
        adapter.postMessage("whatsapp:123456789:15551234567", {
          files: [
            {
              data: Buffer.from("report"),
              filename: "report.txt",
              mimeType: "text/plain",
            },
          ],
        }),
    },
    {
      name: "media metadata requests",
      run: (adapter: WhatsAppAdapter) => adapter.downloadMedia("media123"),
    },
  ];

  it.each(operations)("preserves Meta error fields for $name", async ({
    run,
  }) => {
    const raw = {
      error: {
        message: "(#130429) Rate limit hit",
        type: "OAuthException",
        code: 130429,
        error_data: {
          messaging_product: "whatsapp",
          details: "Cloud API message throughput has been reached.",
        },
        fbtrace_id: "trace123",
      },
    };
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify(raw), { status: 400 })
    );

    const result = run(createTestAdapter());
    await expect(result).rejects.toBeInstanceOf(WhatsAppApiError);
    await expect(result).rejects.toMatchObject({
      name: "WhatsAppApiError",
      adapter: "whatsapp",
      code: "RATE_LIMITED",
      errorCode: 130_429,
      status: 400,
      providerMessage: raw.error.message,
      type: "OAuthException",
      details: raw.error.error_data.details,
      traceId: "trace123",
      raw,
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it.each(operations)("wraps transport failures for $name", async ({ run }) => {
    const cause = new TypeError("fetch failed");
    fetchSpy.mockRejectedValue(cause);

    const result = run(createTestAdapter());
    await expect(result).rejects.toBeInstanceOf(NetworkError);
    await expect(result).rejects.toMatchObject({
      adapter: "whatsapp",
      code: "NETWORK_ERROR",
      originalError: cause,
    });
  });

  it.each(operations)("wraps non-JSON success bodies for $name", async ({
    run,
  }) => {
    fetchSpy.mockResolvedValue(
      new Response("<html>Bad gateway</html>", { status: 200 })
    );

    const result = run(createTestAdapter());
    await expect(result).rejects.toBeInstanceOf(NetworkError);
    await expect(result).rejects.toThrow("response was not valid JSON");
  });
});

describe("reply", () => {
  let fetchSpy: MockInstance;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ messages: [{ id: "wamid.sent123" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("adds contextual reply data to text messages", async () => {
    const adapter = createTestAdapter();

    await adapter.reply("whatsapp:123456789:15551234567", "wamid.original", {
      markdown: "Hello there",
    });

    const [, init] = fetchSpy.mock.calls[0];
    const sent = JSON.parse(init?.body as string);
    expect(sent.context).toEqual({ message_id: "wamid.original" });
  });

  it("adds contextual reply data only to the first split message", async () => {
    const adapter = createTestAdapter();

    await adapter.reply("whatsapp:123456789:15551234567", "wamid.original", {
      markdown: "a".repeat(5000),
    });

    const first = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    const second = JSON.parse(fetchSpy.mock.calls[1][1]?.body as string);
    expect(first.context).toEqual({ message_id: "wamid.original" });
    expect(second).not.toHaveProperty("context");
  });

  it("adds contextual reply data to interactive cards", async () => {
    const adapter = createTestAdapter();

    await adapter.reply("whatsapp:123456789:15551234567", "wamid.original", {
      card: {
        type: "card",
        title: "Approve?",
        children: [
          {
            type: "actions",
            children: [{ type: "button", id: "yes", label: "Yes" }],
          },
        ],
      },
    });

    const [, init] = fetchSpy.mock.calls[0];
    const sent = JSON.parse(init?.body as string);
    expect(sent.type).toBe("interactive");
    expect(sent.context).toEqual({ message_id: "wamid.original" });
  });
});

// ---------------------------------------------------------------------------
// postMessage - file uploads
// ---------------------------------------------------------------------------

describe("postMessage - file uploads", () => {
  const THREAD_ID = "whatsapp:123456789:15551234567";

  let fetchSpy: MockInstance;
  let messageCounter: number;

  function createMediaFetchMock() {
    let mediaCounter = 0;
    messageCounter = 0;

    return (url: string | URL | Request) => {
      const urlStr = String(url);

      if (urlStr.includes("/media")) {
        mediaCounter += 1;

        return Promise.resolve(
          new Response(JSON.stringify({ id: `media-${mediaCounter}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }

      messageCounter += 1;

      return Promise.resolve(
        new Response(
          JSON.stringify({ messages: [{ id: `wamid.msg${messageCounter}` }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    };
  }

  function getMessageCalls(): [unknown, RequestInit | undefined][] {
    return fetchSpy.mock.calls.filter(([url]) =>
      String(url).includes("/messages")
    ) as [unknown, RequestInit | undefined][];
  }

  function getMediaCalls(): [unknown, RequestInit | undefined][] {
    return fetchSpy.mock.calls.filter(([url]) =>
      String(url).includes("/media")
    ) as [unknown, RequestInit | undefined][];
  }

  function parseMessageBody(index: number): Record<string, unknown> {
    const [, init] = getMessageCalls()[index] ?? [];
    return JSON.parse(init?.body as string) as Record<string, unknown>;
  }

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(global, "fetch")
      .mockImplementation(createMediaFetchMock() as never);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("single PDF with markdown caption uploads then sends document", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.postMessage(THREAD_ID, {
      markdown: "Here is the report",
      files: [
        {
          data: Buffer.from("pdf-content"),
          filename: "report.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    expect(getMediaCalls()).toHaveLength(1);
    expect(getMessageCalls()).toHaveLength(1);

    const sent = parseMessageBody(0);
    expect(sent.type).toBe("document");
    expect((sent.document as { id: string }).id).toBe("media-1");
    expect((sent.document as { caption: string }).caption).toBe(
      "Here is the report"
    );
    expect((sent.document as { filename: string }).filename).toBe("report.pdf");
    expect(result.id).toBe("wamid.msg1");
  });

  it("uploads and sends media from the phone number that received the thread", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.postMessage(
      "whatsapp:222222222222:5519999999999",
      {
        markdown: "Here is the report",
        files: [
          {
            data: Buffer.from("pdf-content"),
            filename: "report.pdf",
            mimeType: "application/pdf",
          },
        ],
      }
    );

    expect(String(fetchSpy.mock.calls[0][0])).toContain("/222222222222/media");
    expect(String(fetchSpy.mock.calls[1][0])).toContain(
      "/222222222222/messages"
    );
    expect(parseMessageBody(0).to).toBe("5519999999999");
    expect(result.raw.phoneNumberId).toBe("222222222222");
  });

  it("rejects an invalid phone number ID before uploading media", async () => {
    const adapter = createTestAdapter();

    await expect(
      adapter.postMessage("whatsapp:123/../456:15551234567", {
        files: [
          {
            data: Buffer.from("pdf-content"),
            filename: "report.pdf",
            mimeType: "application/pdf",
          },
        ],
      })
    ).rejects.toThrow(ValidationError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("single JPEG maps to image message type", async () => {
    const adapter = createTestAdapter();
    await adapter.postMessage(THREAD_ID, {
      markdown: "Photo",
      files: [
        {
          data: Buffer.from("jpeg"),
          filename: "photo.jpg",
          mimeType: "image/jpeg",
        },
      ],
    });

    const sent = parseMessageBody(0);
    expect(sent.type).toBe("image");
    expect((sent.image as { id: string }).id).toBe("media-1");
  });

  it("sends media to BSUID recipients", async () => {
    const adapter = createTestAdapter();
    await adapter.postMessage("whatsapp:123456789:US.13491208655302741918", {
      files: [
        {
          data: Buffer.from("jpeg"),
          filename: "photo.jpg",
          mimeType: "image/jpeg",
        },
      ],
    });

    const sent = parseMessageBody(0);
    expect(sent.recipient).toBe("US.13491208655302741918");
    expect(sent).not.toHaveProperty("to");
  });

  it("audio with text sends leading text message without audio caption", async () => {
    const adapter = createTestAdapter();
    await adapter.postMessage(THREAD_ID, {
      markdown: "Listen to this",
      files: [
        {
          data: Buffer.from("audio"),
          filename: "clip.mp3",
          mimeType: "audio/mpeg",
        },
      ],
    });

    expect(getMessageCalls()).toHaveLength(2);

    const textMessage = parseMessageBody(0);
    const audioMessage = parseMessageBody(1);

    expect(textMessage.type).toBe("text");
    expect((textMessage.text as { body: string }).body).toBe("Listen to this");
    expect(audioMessage.type).toBe("audio");
    expect(
      (audioMessage.audio as { caption?: string }).caption
    ).toBeUndefined();
  });

  it("long text with image sends text first then image without caption", async () => {
    const adapter = createTestAdapter();
    const longText = "a".repeat(1025);

    await adapter.postMessage(THREAD_ID, {
      markdown: longText,
      files: [
        {
          data: Buffer.from("jpeg"),
          filename: "photo.jpg",
          mimeType: "image/jpeg",
        },
      ],
    });

    expect(getMessageCalls()).toHaveLength(2);

    const textMessage = parseMessageBody(0);
    const imageMessage = parseMessageBody(1);

    expect(textMessage.type).toBe("text");
    expect(imageMessage.type).toBe("image");
    expect(
      (imageMessage.image as { caption?: string }).caption
    ).toBeUndefined();
  });

  it("multiple files send sequentially with caption only on first", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.postMessage(THREAD_ID, {
      markdown: "Two files",
      files: [
        {
          data: Buffer.from("a"),
          filename: "first.pdf",
          mimeType: "application/pdf",
        },
        {
          data: Buffer.from("b"),
          filename: "second.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    expect(getMediaCalls()).toHaveLength(2);
    expect(getMessageCalls()).toHaveLength(2);

    const first = parseMessageBody(0);
    const second = parseMessageBody(1);

    expect((first.document as { caption: string }).caption).toBe("Two files");
    expect((second.document as { caption?: string }).caption).toBeUndefined();
    expect(result.id).toBe("wamid.msg2");
  });

  it("adds reply context only to the first media message", async () => {
    const adapter = createTestAdapter();

    await adapter.reply(THREAD_ID, "wamid.original", {
      markdown: "Two files",
      files: [
        {
          data: Buffer.from("a"),
          filename: "first.pdf",
          mimeType: "application/pdf",
        },
        {
          data: Buffer.from("b"),
          filename: "second.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    const first = parseMessageBody(0);
    const second = parseMessageBody(1);
    expect(first.context).toEqual({ message_id: "wamid.original" });
    expect(second).not.toHaveProperty("context");
  });

  it("attachment with HTTPS url uses link passthrough without upload", async () => {
    const adapter = createTestAdapter();

    await adapter.postMessage(THREAD_ID, {
      markdown: "Remote doc",
      attachments: [
        {
          type: "file",
          url: "https://example.com/report.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    expect(getMediaCalls()).toHaveLength(0);
    expect(getMessageCalls()).toHaveLength(1);

    const sent = parseMessageBody(0);
    expect((sent.document as { link: string }).link).toBe(
      "https://example.com/report.pdf"
    );
    expect((sent.document as { id?: string }).id).toBeUndefined();
  });

  it("attachment with fetchData uploads binary", async () => {
    const adapter = createTestAdapter();
    const fetchData = vi.fn().mockResolvedValue(Buffer.from("png-bytes"));

    await adapter.postMessage(THREAD_ID, {
      markdown: "",
      attachments: [
        {
          type: "image",
          mimeType: "image/png",
          fetchData,
        },
      ],
    });

    expect(fetchData).toHaveBeenCalledOnce();
    expect(getMediaCalls()).toHaveLength(1);

    const sent = parseMessageBody(0);
    expect(sent.type).toBe("image");
    expect((sent.image as { id: string }).id).toBe("media-1");
  });

  it("card with files sends media then interactive message", async () => {
    const adapter = createTestAdapter();
    const card: CardElement = {
      type: "card",
      title: "Approve?",
      children: [
        {
          type: "actions",
          children: [
            { type: "button", id: "yes", label: "Yes" },
            { type: "button", id: "no", label: "No" },
          ],
        },
      ],
    };

    await adapter.postMessage(THREAD_ID, {
      card,
      files: [
        {
          data: Buffer.from("png"),
          filename: "proof.png",
          mimeType: "image/png",
        },
      ],
    });

    expect(getMediaCalls()).toHaveLength(1);
    expect(getMessageCalls()).toHaveLength(2);

    const mediaMessage = parseMessageBody(0);
    const interactiveMessage = parseMessageBody(1);

    expect(mediaMessage.type).toBe("image");
    expect(
      (mediaMessage.image as { caption?: string }).caption
    ).toBeUndefined();
    expect(interactiveMessage.type).toBe("interactive");

    const interactive = interactiveMessage.interactive as {
      header?: { text: string };
      body: { text: string };
      action: { buttons: Array<{ reply: { title: string } }> };
    };
    expect(interactive.header?.text).toBe("Approve?");
    expect(interactive.action.buttons).toHaveLength(2);
  });

  it("interactive card + file does not duplicate title across caption and header", async () => {
    const adapter = createTestAdapter();
    const title = "Demo image card";

    await adapter.postMessage(THREAD_ID, {
      card: {
        type: "card",
        title,
        children: [
          {
            type: "actions",
            children: [{ type: "button", id: "ok", label: "OK" }],
          },
        ],
      },
      files: [
        {
          data: Buffer.from("png"),
          filename: "demo.png",
          mimeType: "image/png",
        },
      ],
    });

    expect(getMessageCalls()).toHaveLength(2);

    const mediaMessage = parseMessageBody(0);
    const interactiveMessage = parseMessageBody(1);
    const caption = (mediaMessage.image as { caption?: string }).caption;
    const header = (
      interactiveMessage.interactive as { header?: { text: string } }
    ).header?.text;

    expect(caption).toBeUndefined();
    expect(header).toBe(title);

    const serialized = JSON.stringify([mediaMessage, interactiveMessage]);
    expect(serialized.split(title).length - 1).toBe(1);
  });

  it("interactive card + file does not duplicate CardText/Fields in caption", async () => {
    const adapter = createTestAdapter();
    const bodyLine = "Your order has shipped";
    const fieldLabel = "Tracking code";
    const fieldValue = "SHIP-UNIQUE-VALUE";

    await adapter.postMessage(THREAD_ID, {
      card: {
        type: "card",
        title: "Shipment",
        subtitle: "Status update",
        children: [
          { type: "text", content: bodyLine },
          {
            type: "fields",
            children: [{ type: "field", label: fieldLabel, value: fieldValue }],
          },
          {
            type: "actions",
            children: [
              { type: "button", id: "track", label: "Track" },
              { type: "button", id: "help", label: "Help" },
            ],
          },
        ],
      },
      files: [
        {
          data: Buffer.from("png"),
          filename: "box.png",
          mimeType: "image/png",
        },
      ],
    });

    expect(getMessageCalls()).toHaveLength(2);

    const mediaMessage = parseMessageBody(0);
    const interactiveMessage = parseMessageBody(1);
    const caption = (mediaMessage.image as { caption?: string }).caption;
    const interactive = interactiveMessage.interactive as {
      header?: { text: string };
      body: { text: string };
    };

    expect(caption).toBeUndefined();
    expect(interactive.header?.text).toBe("Shipment");
    expect(interactive.body.text).toContain("Status update");
    expect(interactive.body.text).toContain(bodyLine);
    expect(interactive.body.text).toContain(`${fieldLabel}: ${fieldValue}`);
  });

  it("interactive card + multiple files leaves all media uncaptioned", async () => {
    const adapter = createTestAdapter();

    await adapter.postMessage(THREAD_ID, {
      card: {
        type: "card",
        title: "Review docs",
        children: [
          {
            type: "actions",
            children: [
              { type: "button", id: "approve", label: "Approve" },
              { type: "button", id: "reject", label: "Reject" },
            ],
          },
        ],
      },
      files: [
        {
          data: Buffer.from("a"),
          filename: "a.pdf",
          mimeType: "application/pdf",
        },
        {
          data: Buffer.from("b"),
          filename: "b.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    expect(getMediaCalls()).toHaveLength(2);
    expect(getMessageCalls()).toHaveLength(3);

    const first = parseMessageBody(0);
    const second = parseMessageBody(1);
    const interactiveMessage = parseMessageBody(2);

    expect(first.type).toBe("document");
    expect(second.type).toBe("document");
    expect((first.document as { caption?: string }).caption).toBeUndefined();
    expect((second.document as { caption?: string }).caption).toBeUndefined();
    expect(interactiveMessage.type).toBe("interactive");
    expect(
      (interactiveMessage.interactive as { header?: { text: string } }).header
        ?.text
    ).toBe("Review docs");
  });

  it("interactive card + audio sends audio then interactive with no leading text", async () => {
    const adapter = createTestAdapter();

    await adapter.postMessage(THREAD_ID, {
      card: {
        type: "card",
        title: "Voice note",
        children: [
          {
            type: "actions",
            children: [{ type: "button", id: "ack", label: "Got it" }],
          },
        ],
      },
      files: [
        {
          data: Buffer.from("audio"),
          filename: "note.mp3",
          mimeType: "audio/mpeg",
        },
      ],
    });

    // Audio cannot take a caption; interactive path also skips card fallback
    // text, so there must be no leading text message with the title.
    expect(getMessageCalls()).toHaveLength(2);

    const audioMessage = parseMessageBody(0);
    const interactiveMessage = parseMessageBody(1);

    expect(audioMessage.type).toBe("audio");
    expect(
      (audioMessage.audio as { caption?: string }).caption
    ).toBeUndefined();
    expect(interactiveMessage.type).toBe("interactive");
    expect(
      (interactiveMessage.interactive as { header?: { text: string } }).header
        ?.text
    ).toBe("Voice note");

    for (const message of [audioMessage, interactiveMessage]) {
      if (message.type === "text") {
        throw new Error("unexpected leading text message for interactive card");
      }
    }
  });

  it("interactive card + HTTPS attachment does not caption with card title", async () => {
    const adapter = createTestAdapter();

    await adapter.postMessage(THREAD_ID, {
      card: {
        type: "card",
        title: "Remote image card",
        children: [
          {
            type: "actions",
            children: [{ type: "button", id: "open", label: "Open" }],
          },
        ],
      },
      attachments: [
        {
          type: "image",
          url: "https://example.com/photo.jpg",
          mimeType: "image/jpeg",
        },
      ],
    });

    expect(getMediaCalls()).toHaveLength(0);
    expect(getMessageCalls()).toHaveLength(2);

    const mediaMessage = parseMessageBody(0);
    const interactiveMessage = parseMessageBody(1);

    expect(mediaMessage.type).toBe("image");
    expect(
      (mediaMessage.image as { caption?: string }).caption
    ).toBeUndefined();
    expect((mediaMessage.image as { link: string }).link).toBe(
      "https://example.com/photo.jpg"
    );
    expect(
      (interactiveMessage.interactive as { header?: { text: string } }).header
        ?.text
    ).toBe("Remote image card");
  });

  it("card with single link button and file sends one captioned media message", async () => {
    const adapter = createTestAdapter();
    const card: CardElement = {
      type: "card",
      title: "Order update",
      children: [
        {
          type: "actions",
          children: [
            {
              type: "link-button",
              url: "https://example.com/track",
              label: "Track",
            },
          ],
        },
      ],
    };

    await adapter.postMessage(THREAD_ID, {
      card,
      files: [
        {
          data: Buffer.from("png"),
          filename: "receipt.png",
          mimeType: "image/png",
        },
      ],
    });

    // Media posts keep the pre-existing single captioned send; the
    // caption carries the link URL instead of a second cta_url message.
    expect(getMediaCalls()).toHaveLength(1);
    expect(getMessageCalls()).toHaveLength(1);

    const mediaMessage = parseMessageBody(0);

    expect(mediaMessage.type).toBe("image");
    const caption = (mediaMessage.image as { caption?: string }).caption;
    expect(caption).toContain("Order update");
    expect(caption).toContain("Track: https://example.com/track");
  });

  it("text-fallback card + file puts title and body only in the caption once", async () => {
    const adapter = createTestAdapter();
    const title = "Receipt details";
    const bodyLine = "Thanks for your purchase";

    await adapter.postMessage(THREAD_ID, {
      card: {
        type: "card",
        title,
        children: [
          { type: "text", content: bodyLine },
          {
            type: "actions",
            children: [
              {
                type: "link-button",
                url: "https://example.com/receipt",
                label: "View",
              },
              {
                type: "link-button",
                url: "https://example.com/help",
                label: "Help",
              },
            ],
          },
        ],
      },
      files: [
        {
          data: Buffer.from("png"),
          filename: "receipt.png",
          mimeType: "image/png",
        },
      ],
    });

    expect(getMessageCalls()).toHaveLength(1);

    const mediaMessage = parseMessageBody(0);
    const caption = (mediaMessage.image as { caption: string }).caption;

    expect(caption).toContain(title);
    expect(caption).toContain(bodyLine);
    expect(caption.split(title).length - 1).toBe(1);
    expect(caption.split(bodyLine).length - 1).toBe(1);
    expect(caption).toContain("View: https://example.com/receipt");
    expect(caption).toContain("Help: https://example.com/help");
  });

  it("single link-button card posts CTA URL interactive payload", async () => {
    const adapter = createTestAdapter();

    await adapter.postMessage(THREAD_ID, {
      card: {
        type: "card",
        title: "See dates",
        children: [
          {
            type: "text",
            content: "Tap the button below to see available dates.",
          },
          {
            type: "actions",
            children: [
              {
                type: "link-button",
                url: "https://example.com/dates",
                label: "See Dates",
              },
            ],
          },
        ],
      },
    });

    expect(getMessageCalls()).toHaveLength(1);
    const message = parseMessageBody(0);
    expect(message.type).toBe("interactive");

    const interactive = message.interactive as {
      type: string;
      header?: { type: string; text: string };
      body: { text: string };
      action: {
        name: string;
        parameters: { display_text: string; url: string };
      };
    };

    expect(interactive.type).toBe("cta_url");
    expect(interactive.header).toEqual({ type: "text", text: "See dates" });
    expect(interactive.body.text).toContain(
      "Tap the button below to see available dates."
    );
    expect(interactive.action).toEqual({
      name: "cta_url",
      parameters: {
        display_text: "See Dates",
        url: "https://example.com/dates",
      },
    });
  });

  it("oversize image throws ValidationError before upload", async () => {
    const adapter = createTestAdapter();
    const oversized = Buffer.alloc(6 * 1024 * 1024);

    await expect(
      adapter.postMessage(THREAD_ID, {
        markdown: "",
        files: [
          {
            data: oversized,
            filename: "huge.png",
            mimeType: "image/png",
          },
        ],
      })
    ).rejects.toThrow(WHATSAPP_IMAGE_SIZE_LIMIT_PATTERN);

    expect(getMediaCalls()).toHaveLength(0);
    expect(getMessageCalls()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// sendTemplate
// ---------------------------------------------------------------------------

describe("sendTemplate", () => {
  let fetchSpy: MockInstance;

  const makeGraphApiResponse = () =>
    new Response(JSON.stringify({ messages: [{ id: "wamid.template123" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(global, "fetch")
      .mockImplementation(() => Promise.resolve(makeGraphApiResponse()));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("sends a template with name and language", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.sendTemplate(
      "whatsapp:123456789:15551234567",
      {
        name: "appointment_reminder",
        language: "en",
      }
    );

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/123456789/messages");
    const sent = JSON.parse(init?.body as string);
    expect(sent.type).toBe("template");
    expect(sent.to).toBe("15551234567");
    expect(sent.template).toEqual({
      name: "appointment_reminder",
      language: { code: "en" },
    });
    expect(result.id).toBe("wamid.template123");
  });

  it("sends a template from the phone number that received the thread", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.sendTemplate(
      "whatsapp:222222222222:5519999999999",
      { name: "appointment_reminder", language: "en" }
    );

    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/222222222222/messages");
    expect(JSON.parse(init?.body as string).to).toBe("5519999999999");
    expect(result.raw.phoneNumberId).toBe("222222222222");
  });

  it.each([
    "whatsapp:123?x=:15551234567",
    "whatsapp:123/../456:15551234567",
    "whatsapp:abc:15551234567",
  ])("rejects %s without calling the Graph API", async (threadId) => {
    const adapter = createTestAdapter();

    await expect(
      adapter.sendTemplate(threadId, {
        name: "appointment_reminder",
        language: "en",
      })
    ).rejects.toThrow(ValidationError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("includes components when provided", async () => {
    const adapter = createTestAdapter();
    await adapter.sendTemplate("whatsapp:123456789:15551234567", {
      name: "order_shipped",
      language: "en_US",
      components: [
        {
          type: "body",
          parameters: [
            { type: "text", text: "Ada" },
            { type: "text", text: "#12345" },
          ],
        },
        {
          type: "button",
          sub_type: "url",
          index: 0,
          parameters: [{ type: "text", text: "12345" }],
        },
      ],
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(sent.template.name).toBe("order_shipped");
    expect(sent.template.language).toEqual({ code: "en_US" });
    expect(sent.template.components).toHaveLength(2);
    expect(sent.template.components[0].parameters[0].text).toBe("Ada");
  });

  it("sends templates to BSUID recipients", async () => {
    const adapter = createTestAdapter();
    await adapter.sendTemplate("whatsapp:123456789:US.13491208655302741918", {
      name: "order_shipped",
      language: "en_US",
    });

    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(sent.recipient).toBe("US.13491208655302741918");
    expect(sent).not.toHaveProperty("to");
  });

  it("converts emoji placeholders in text parameters", async () => {
    const adapter = createTestAdapter();
    await adapter.sendTemplate("whatsapp:123456789:15551234567", {
      name: "order_shipped",
      language: "en_US",
      components: [
        {
          type: "body",
          parameters: [{ type: "text", text: "Shipped! {{emoji:thumbs_up}}" }],
        },
      ],
    });

    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(sent.template.components[0].parameters[0].text).toBe("Shipped! 👍");
  });

  it("does not emoji-convert quick reply payloads", async () => {
    const adapter = createTestAdapter();
    await adapter.sendTemplate("whatsapp:123456789:15551234567", {
      name: "order_shipped",
      language: "en_US",
      components: [
        {
          type: "button",
          sub_type: "quick_reply",
          index: 0,
          parameters: [{ type: "payload", payload: "{{emoji:thumbs_up}}:1" }],
        },
      ],
    });

    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(sent.template.components[0].parameters[0].payload).toBe(
      "{{emoji:thumbs_up}}:1"
    );
  });

  it("omits components when the array is empty", async () => {
    const adapter = createTestAdapter();
    await adapter.sendTemplate("whatsapp:123456789:15551234567", {
      name: "hello_world",
      language: "en_US",
      components: [],
    });

    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(sent.template).not.toHaveProperty("components");
  });

  it("throws when the API returns no message ID", async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    const adapter = createTestAdapter();
    await expect(
      adapter.sendTemplate("whatsapp:123456789:15551234567", {
        name: "hello_world",
        language: "en_US",
      })
    ).rejects.toThrow(NO_MESSAGE_ID_PATTERN);
  });

  it("throws on invalid thread ID", async () => {
    const adapter = createTestAdapter();
    await expect(
      adapter.sendTemplate("slack:C123:ts123", {
        name: "hello_world",
        language: "en_US",
      })
    ).rejects.toThrow("Invalid WhatsApp thread ID");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("getWhatsAppMediaType", () => {
  it.each([
    ["image/png", "image"],
    ["image/jpeg", "image"],
    ["image/gif", "document"],
    ["video/mp4", "video"],
    ["video/3gpp", "video"],
    ["audio/mpeg", "audio"],
    ["application/pdf", "document"],
  ] as const)("maps %s to %s", (mimeType, expected) => {
    expect(getWhatsAppMediaType(mimeType)).toBe(expected);
  });
});

unsupportedMessageContract({
  name: "whatsapp",
  createAdapter: createTestAdapter,
  threadId: "whatsapp:123456789:15551234567",
  messageId: "wamid.xxx",
  error: Error,
  reasons: {
    editMessage: "does not support editing messages",
    deleteMessage: "does not support deleting messages",
  },
});

// ---------------------------------------------------------------------------
// addReaction / removeReaction
// ---------------------------------------------------------------------------

describe("addReaction / removeReaction", () => {
  let fetchSpy: MockInstance;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("addReaction sends reaction with the given emoji", async () => {
    const adapter = createTestAdapter();
    await adapter.addReaction(
      "whatsapp:123456789:15551234567",
      "wamid.msg1",
      "👍"
    );

    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.type).toBe("reaction");
    expect(body.reaction.message_id).toBe("wamid.msg1");
    expect(body.reaction.emoji).toBeTruthy();
  });

  it("removeReaction sends reaction with empty emoji", async () => {
    const adapter = createTestAdapter();
    await adapter.removeReaction(
      "whatsapp:123456789:US.13491208655302741918",
      "wamid.msg1",
      "👍"
    );

    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.type).toBe("reaction");
    expect(body.reaction.emoji).toBe("");
    expect(body.recipient).toBe("US.13491208655302741918");
    expect(body).not.toHaveProperty("to");
  });

  it("addReaction reacts from the phone number that received the thread", async () => {
    const adapter = createTestAdapter();
    await adapter.addReaction(
      "whatsapp:222222222222:5519999999999",
      "wamid.msg1",
      "👍"
    );

    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/222222222222/messages");
    expect(JSON.parse(init?.body as string).to).toBe("5519999999999");
  });

  it("removeReaction removes from the phone number that received the thread", async () => {
    const adapter = createTestAdapter();
    await adapter.removeReaction(
      "whatsapp:222222222222:5519999999999",
      "wamid.msg1",
      "👍"
    );

    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/222222222222/messages");
    expect(JSON.parse(init?.body as string).to).toBe("5519999999999");
  });

  it.each([
    "whatsapp:123?x=:15551234567",
    "whatsapp:123/../456:15551234567",
    "whatsapp:abc:15551234567",
  ])("rejects %s without calling the Graph API", async (threadId) => {
    const adapter = createTestAdapter();

    await expect(
      adapter.addReaction(threadId, "wamid.msg1", "👍")
    ).rejects.toThrow(ValidationError);
    await expect(
      adapter.removeReaction(threadId, "wamid.msg1", "👍")
    ).rejects.toThrow(ValidationError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("markAsRead", () => {
  let fetchSpy: MockInstance;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("marks an inbound message as read", async () => {
    const adapter = createTestAdapter();

    await adapter.markAsRead("whatsapp:123456789:15551234567", "wamid.inbound");

    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/123456789/messages");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.inbound",
    });
  });

  it("marks a message read on the phone number that received the thread", async () => {
    const adapter = createTestAdapter();

    await adapter.markAsRead(
      "whatsapp:222222222222:5519999999999",
      "wamid.inbound"
    );

    expect(String(fetchSpy.mock.calls[0][0])).toContain(
      "/222222222222/messages"
    );
  });

  it("rejects an invalid phone number ID without calling the Graph API", async () => {
    const adapter = createTestAdapter();

    await expect(
      adapter.markAsRead("whatsapp:123?x=:15551234567", "wamid.inbound")
    ).rejects.toThrow(ValidationError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("preserves the adapter-level message id signature", async () => {
    const adapter = createTestAdapter();

    await adapter.markAsRead("wamid.inbound");

    expect(JSON.parse(fetchSpy.mock.calls[0][1]?.body as string)).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.inbound",
    });
  });

  it("rejects an unsuccessful API response", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const adapter = createTestAdapter();

    await expect(adapter.markAsRead("wamid.inbound")).rejects.toThrow(
      "WhatsApp mark as read failed"
    );
  });
});

// ---------------------------------------------------------------------------
// startTyping
// ---------------------------------------------------------------------------

describe("startTyping", () => {
  let fetchSpy: MockInstance;

  const makeGraphApiResponse = () =>
    new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(global, "fetch")
      .mockImplementation(() => Promise.resolve(makeGraphApiResponse()));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("resolves latest inbound message ID and sends typing indicator", async () => {
    const adapter = createTestAdapter();
    const threadId = "whatsapp:123456789:15551234567";

    // Mock history: 1 inbound message, 1 outbound (bot) message
    const mockState = {
      getList: vi.fn().mockResolvedValue([
        {
          _type: "chat:Message",
          id: "wamid.inbound123",
          threadId,
          text: "Hi",
          author: {
            userId: "15551234567",
            userName: "User",
            fullName: "User",
            isMe: false,
            isBot: false,
          },
          formatted: { type: "root", children: [] },
          attachments: [],
          metadata: { dateSent: new Date().toISOString(), edited: false },
        },
        {
          _type: "chat:Message",
          id: "wamid.outbound456",
          threadId,
          text: "Hello",
          author: {
            userId: "123456789",
            userName: "bot",
            fullName: "bot",
            isMe: true,
            isBot: true,
          },
          formatted: { type: "root", children: [] },
          attachments: [],
          metadata: { dateSent: new Date().toISOString(), edited: false },
        },
      ]),
    };

    await adapter.initialize({
      ...mockChat,
      getState: () => mockState,
    } as any);

    await adapter.startTyping(threadId);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/123456789/messages");
    const sent = JSON.parse(init?.body as string);
    expect(sent.status).toBe("read");
    expect(sent.message_id).toBe("wamid.inbound123");
    expect(sent.typing_indicator.type).toBe("text");
  });

  it("sends the typing indicator from the phone number that received the thread", async () => {
    const adapter = createTestAdapter();
    const threadId = "whatsapp:222222222222:5519999999999";

    await adapter.initialize({
      ...mockChat,
      getState: () => ({
        getList: vi.fn().mockResolvedValue([
          {
            _type: "chat:Message",
            id: "wamid.inbound123",
            threadId,
            text: "Hi",
            author: {
              userId: "5519999999999",
              userName: "User",
              fullName: "User",
              isMe: false,
              isBot: false,
            },
            formatted: { type: "root", children: [] },
            attachments: [],
            metadata: { dateSent: new Date().toISOString(), edited: false },
          },
        ]),
      }),
    } as any);

    await adapter.startTyping(threadId);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/222222222222/messages");
    expect(JSON.parse(init?.body as string).message_id).toBe(
      "wamid.inbound123"
    );
  });

  it("rejects an invalid phone number ID without calling the Graph API", async () => {
    const adapter = createTestAdapter();

    await expect(
      adapter.startTyping("whatsapp:abc:15551234567")
    ).rejects.toThrow(ValidationError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does nothing if no inbound message is found in history", async () => {
    const adapter = createTestAdapter();
    const threadId = "whatsapp:123456789:15551234567";

    const mockState = {
      getList: vi.fn().mockResolvedValue([]),
    };

    await adapter.initialize({
      ...mockChat,
      getState: () => mockState,
    } as any);

    await adapter.startTyping(threadId);

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// fetchMessages
// ---------------------------------------------------------------------------

describe("fetchMessages", () => {
  it("returns empty messages array", async () => {
    const adapter = createTestAdapter();
    const result = await adapter.fetchMessages(
      "whatsapp:123456789:15551234567"
    );
    expect(result).toEqual({ messages: [] });
  });
});

// ---------------------------------------------------------------------------
// fetchThread
// ---------------------------------------------------------------------------

describe("fetchThread", () => {
  it("returns correct ThreadInfo", async () => {
    const adapter = createTestAdapter();
    const info = await adapter.fetchThread("whatsapp:123456789:15551234567");
    expect(info.id).toBe("whatsapp:123456789:15551234567");
    expect(info.channelId).toBe("whatsapp:123456789");
    expect(info.isDM).toBe(true);
    expect(info.metadata).toEqual({
      phoneNumberId: "123456789",
      userWaId: "15551234567",
    });
  });
});

// ---------------------------------------------------------------------------
// openDM
// ---------------------------------------------------------------------------

describe("openDM", () => {
  it("returns encoded thread ID for the given user", async () => {
    const adapter = createTestAdapter();
    const threadId = await adapter.openDM("15551234567");
    expect(threadId).toBe("whatsapp:123456789:15551234567");
  });
});

// ---------------------------------------------------------------------------
// stream
// ---------------------------------------------------------------------------

describe("stream", () => {
  let fetchSpy: MockInstance;

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(global, "fetch")
      .mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ messages: [{ id: "wamid.streamed" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
      );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("buffers async iterable chunks and sends as a single message", async () => {
    const adapter = createTestAdapter();

    async function* chunks() {
      yield "Hello";
      yield " ";
      yield "world";
    }

    const result = await adapter.stream(
      "whatsapp:123456789:15551234567",
      chunks()
    );

    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.text.body).toBe("Hello world");
    expect(result.id).toBe("wamid.streamed");
  });
});

// ---------------------------------------------------------------------------
// createWhatsAppAdapter factory
// ---------------------------------------------------------------------------

describe("createWhatsAppAdapter", () => {
  const requiredEnvVars = {
    WHATSAPP_ACCESS_TOKEN: "env-token",
    WHATSAPP_APP_SECRET: "env-secret",
    WHATSAPP_PHONE_NUMBER_ID: "env-phone-id",
    WHATSAPP_VERIFY_TOKEN: "env-verify",
  };

  it("throws when accessToken is missing", () => {
    expect(() =>
      createWhatsAppAdapter({
        appSecret: "secret",
        phoneNumberId: "123",
        verifyToken: "verify",
      })
    ).toThrow(ACCESS_TOKEN_PATTERN);
  });

  it("throws when appSecret is missing", () => {
    expect(() =>
      createWhatsAppAdapter({
        accessToken: "token",
        phoneNumberId: "123",
        verifyToken: "verify",
      })
    ).toThrow(APP_SECRET_PATTERN);
  });

  it("uses environment variables as fallback", () => {
    const originalEnv = { ...process.env };
    for (const [key, value] of Object.entries(requiredEnvVars)) {
      process.env[key] = value;
    }

    try {
      const adapter = createWhatsAppAdapter();
      expect(adapter).toBeInstanceOf(WhatsAppAdapter);
    } finally {
      for (const key of Object.keys(requiredEnvVars)) {
        if (key in originalEnv) {
          process.env[key] = originalEnv[key];
        } else {
          delete process.env[key];
        }
      }
    }
  });

  it("forwards onStatus so a signed status webhook reaches it", async () => {
    const onStatus = vi.fn<StatusCallback>();
    const adapter = createWhatsAppAdapter({
      accessToken: "test-token",
      appSecret: "test-secret",
      phoneNumberId: "123456789",
      verifyToken: "test-verify-token",
      logger: createMockLogger(),
      onStatus,
    });
    const waitUntil = vi.fn<WaitUntil>();
    const status: WhatsAppStatus = {
      id: "wamid.outbound",
      status: "delivered",
      timestamp: "1700000005",
      recipient_id: "15551234567",
    };

    const response = await adapter.handleWebhook(
      webhook(statusNotification([status], "555000111")),
      { waitUntil }
    );

    expect(response.status).toBe(200);
    await expect(registeredTask(waitUntil)).resolves.toBeUndefined();
    expect(onStatus).toHaveBeenCalledExactlyOnceWith(status, {
      phoneNumberId: "555000111",
    });
  });

  it("uses apiUrl config to override base URL", () => {
    const adapter = new WhatsAppAdapter({
      accessToken: "test-token",
      appSecret: "test-secret",
      phoneNumberId: "123456789",
      verifyToken: "test-verify-token",
      userName: "test-bot",
      apiUrl: "https://custom-graph.example.com",
      logger: createMockLogger(),
    });
    expect((adapter as unknown as { graphApiUrl: string }).graphApiUrl).toBe(
      "https://custom-graph.example.com/v25.0"
    );
  });

  it("uses WHATSAPP_API_URL env var via factory", () => {
    const originalEnv = { ...process.env };
    for (const [key, value] of Object.entries(requiredEnvVars)) {
      process.env[key] = value;
    }
    process.env.WHATSAPP_API_URL = "https://custom-graph.example.com";

    try {
      const adapter = createWhatsAppAdapter();
      expect((adapter as unknown as { graphApiUrl: string }).graphApiUrl).toBe(
        "https://custom-graph.example.com/v25.0"
      );
    } finally {
      for (const key of [...Object.keys(requiredEnvVars), "WHATSAPP_API_URL"]) {
        if (key in originalEnv) {
          process.env[key] = originalEnv[key];
        } else {
          delete process.env[key];
        }
      }
    }
  });

  it("uses apiUrl with custom apiVersion", () => {
    const adapter = new WhatsAppAdapter({
      accessToken: "test-token",
      appSecret: "test-secret",
      phoneNumberId: "123456789",
      verifyToken: "test-verify-token",
      userName: "test-bot",
      apiUrl: "https://custom-graph.example.com",
      apiVersion: "v19.0",
      logger: createMockLogger(),
    });
    expect((adapter as unknown as { graphApiUrl: string }).graphApiUrl).toBe(
      "https://custom-graph.example.com/v19.0"
    );
  });
});

describe("inbound markdown parsing", () => {
  // WhatsApp's single-asterisk bold becomes standard markdown before parsing.
  const markdownBody = "*Ship it* after [review](https://example.com/review)";
  const expectedMarkdownAst = new WhatsAppFormatConverter().toAst(markdownBody);

  async function dispatchText(
    body: string
  ): Promise<{ status: number; message: Message | undefined }> {
    const adapter = createTestAdapter();
    const chat = createMockChatInstance();
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      webhook(notification([inbound({ from: "15551234567", text: { body } })]))
    );

    const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2] as
      | Message
      | undefined;
    return { status: response.status, message };
  }

  function parseText(body: string): Message {
    return createTestAdapter().parseMessage({
      message: inbound({ from: "15551234567", text: { body } }),
      phoneNumberId: "123456789",
    });
  }

  it("parses WhatsApp formatting in webhook messages", async () => {
    const { status, message } = await dispatchText(markdownBody);

    expect(status).toBe(200);
    expect(message?.text).toBe(markdownBody);
    expect(message?.formatted).toEqual(expectedMarkdownAst);
  });

  it.each(
    Object.values(markdownFallbackCases)
  )("keeps a webhook message with %s as one text node", async (_name, body) => {
    const { status, message } = await dispatchText(body);

    expect(status).toBe(200);
    expect(message).toBeMarkdownFallback(body);
  });

  it("parses WhatsApp formatting when reparsing raw messages", () => {
    const message = parseText(markdownBody);

    expect(message.text).toBe(markdownBody);
    expect(message.formatted).toEqual(expectedMarkdownAst);
  });

  it.each(
    Object.values(markdownFallbackCases)
  )("keeps a reparsed raw message with %s as one text node", (_name, body) => {
    const message = parseText(body);

    expect(message).toBeMarkdownFallback(body);
  });
});
