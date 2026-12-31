/**
 * Replay tests for WhatsApp webhook flows.
 *
 * These tests replay WhatsApp webhook payloads recorded from real interactions
 * to verify DM handling, message history, and channel operations.
 */

import { createMemoryState } from "@chat-adapter/state-memory";
import {
  createWhatsAppAdapter,
  type WhatsAppAdapter,
} from "@chat-adapter/whatsapp";
import {
  type Channel,
  Chat,
  type Logger,
  type Message,
  type ReactionEvent,
  type Thread,
} from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import events from "../../adapter-whatsapp/fixtures/events.json";
import fixtures from "../fixtures/replay/dm/whatsapp.json";
import { createWaitUntilTracker } from "./test-scenarios";
import {
  createMockWhatsAppApi,
  createWhatsAppWebhookRequest,
  type MockWhatsAppApi,
  setupWhatsAppFetchMock,
  WHATSAPP_ACCESS_TOKEN,
  WHATSAPP_APP_SECRET,
  WHATSAPP_VERIFY_TOKEN,
} from "./whatsapp-utils";

interface CapturedDM {
  channel: Channel | null;
  message: Message | null;
  thread: Thread | null;
}

const mockLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => mockLogger,
};

describe("Replay Tests - WhatsApp DM", () => {
  let adapter: WhatsAppAdapter;
  let captured: CapturedDM;
  let chat: Chat<{ whatsapp: WhatsAppAdapter }>;
  let cleanupFetchMock: (() => void) | undefined;
  let mockApi: MockWhatsAppApi;

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi = createMockWhatsAppApi();
    cleanupFetchMock = setupWhatsAppFetchMock(mockApi, {
      phoneNumberId: fixtures.phoneNumberId,
    });

    adapter = createWhatsAppAdapter({
      accessToken: WHATSAPP_ACCESS_TOKEN,
      appSecret: WHATSAPP_APP_SECRET,
      phoneNumberId: fixtures.phoneNumberId,
      verifyToken: WHATSAPP_VERIFY_TOKEN,
      userName: fixtures.botName,
      logger: mockLogger,
    });

    chat = new Chat({
      adapters: { whatsapp: adapter },
      logger: "error",
      state: createMemoryState(),
      userName: fixtures.botName,
    });

    captured = {
      channel: null,
      message: null,
      thread: null,
    };

    chat.onDirectMessage(async (thread, message, channel) => {
      captured.thread = thread;
      captured.message = message;
      captured.channel = channel;
      await channel.post(`Echo: ${message.text}`);
    });
  });

  afterEach(async () => {
    await chat.shutdown();
    cleanupFetchMock?.();
  });

  async function sendWebhook(payload: unknown): Promise<void> {
    const tracker = createWaitUntilTracker();
    await chat.webhooks.whatsapp(createWhatsAppWebhookRequest(payload), {
      waitUntil: tracker.waitUntil,
    });
    await tracker.waitForAll();
  }

  it("should parse a DM webhook and call the DM handler", async () => {
    await sendWebhook(fixtures.firstMessage);

    expect(captured.message).not.toBeNull();
    expect(captured.message?.text).toBe("What is Vercel?");
    expect(captured.message?.author.fullName).toBe("Test User");
    expect(captured.message?.author.userId).toBe("15550002222");
    expect(captured.message?.author.isBot).toBe(false);
    expect(captured.message?.author.isMe).toBe(false);
  });

  it("should construct correct thread and channel IDs", async () => {
    await sendWebhook(fixtures.firstMessage);

    expect(captured.thread).not.toBeNull();
    expect(captured.thread?.id).toBe(
      `whatsapp:${fixtures.phoneNumberId}:15550002222`
    );
    expect(captured.thread?.isDM).toBe(true);
    expect(captured.thread?.adapter.name).toBe("whatsapp");

    // On WhatsApp, channel === thread (every DM is its own channel)
    expect(captured.channel).not.toBeNull();
    expect(captured.channel?.id).toBe(captured.thread?.id);
    expect(captured.channel?.isDM).toBe(true);
  });

  it("should send a response via the WhatsApp API", async () => {
    await sendWebhook(fixtures.firstMessage);

    expect(mockApi.sentMessages).toHaveLength(1);
    expect(mockApi.sentMessages[0].to).toBe("15550002222");
    expect(mockApi.sentMessages[0].text).toContain("Echo: What is Vercel?");
  });

  it("identifies the original button message but marks the user's reply as read", async () => {
    const messageIds: string[] = [];
    chat.onAction("btn_approve", async (event) => {
      messageIds.push(event.messageId);
      await event.thread?.markAsRead();
    });

    await sendWebhook(events.buttonReply);

    expect(messageIds).toEqual(["wamid.original"]);
    expect(mockApi.calls).toEqual([
      {
        path: "/123456789/messages",
        body: {
          messaging_product: "whatsapp",
          status: "read",
          message_id: "wamid.buttonReply",
        },
      },
    ]);
  });

  it("reports adding and then removing a reaction to onReaction", async () => {
    const reactions: Pick<
      ReactionEvent,
      "added" | "messageId" | "rawEmoji" | "threadId"
    >[] = [];
    chat.onReaction(({ added, messageId, rawEmoji, threadId }) => {
      reactions.push({ added, messageId, rawEmoji, threadId });
    });

    await sendWebhook(events.reaction);
    await sendWebhook(events.reactionRemoved);

    const target = {
      messageId: "wamid.original",
      threadId: "whatsapp:123456789:15551234567",
    };
    expect(reactions).toEqual([
      { ...target, added: true, rawEmoji: "👍" },
      { ...target, added: false, rawEmoji: "" },
    ]);
  });

  it("runs only the onReaction handler filtered to the emoji's name", async () => {
    const matched: string[] = [];
    for (const name of ["thumbs_up", "heart"]) {
      chat.onReaction([name], () => {
        matched.push(name);
      });
    }

    await sendWebhook(events.reaction);

    expect(matched).toEqual(["thumbs_up"]);
  });

  it("should ignore status update webhooks", async () => {
    await sendWebhook(fixtures.statusUpdate);

    expect(captured.message).toBeNull();
    expect(mockApi.sentMessages).toHaveLength(0);
  });

  it("should pass a status update webhook to onStatus", async () => {
    const { metadata, statuses } =
      fixtures.statusUpdate.entry[0].changes[0].value;
    const onStatus = vi.fn();
    // Configured with another phone number ID than the recording's, so the
    // context can only come from the webhook metadata.
    const statusAdapter = createWhatsAppAdapter({
      accessToken: WHATSAPP_ACCESS_TOKEN,
      appSecret: WHATSAPP_APP_SECRET,
      phoneNumberId: `${metadata.phone_number_id}9`,
      verifyToken: WHATSAPP_VERIFY_TOKEN,
      userName: fixtures.botName,
      logger: mockLogger,
      onStatus,
    });
    const statusChat = new Chat({
      adapters: { whatsapp: statusAdapter },
      logger: "error",
      state: createMemoryState(),
      userName: fixtures.botName,
    });

    try {
      const tracker = createWaitUntilTracker();
      const response = await statusChat.webhooks.whatsapp(
        createWhatsAppWebhookRequest(fixtures.statusUpdate),
        { waitUntil: tracker.waitUntil }
      );
      await tracker.waitForAll();

      expect(response.status).toBe(200);
      expect(onStatus).toHaveBeenCalledExactlyOnceWith(statuses[0], {
        phoneNumberId: metadata.phone_number_id,
      });
    } finally {
      await statusChat.shutdown();
    }
  });

  it("should handle sequential DM messages", async () => {
    await sendWebhook(fixtures.firstMessage);
    expect(captured.message?.text).toBe("What is Vercel?");

    mockApi.clearMocks();
    captured.message = null;

    await sendWebhook(fixtures.secondMessage);
    expect((captured as CapturedDM).message?.text).toBe("Tell me more");
    expect(mockApi.sentMessages).toHaveLength(1);
    expect(mockApi.sentMessages[0].text).toContain("Echo: Tell me more");
  });

  it("should persist message history for DM threads", async () => {
    await sendWebhook(fixtures.firstMessage);
    mockApi.clearMocks();
    captured.message = null;

    await sendWebhook(fixtures.secondMessage);

    // The channel should have message history via the cache
    const channel = captured.channel;
    expect(channel).not.toBeNull();
    const messages: Message[] = [];
    if (channel) {
      for await (const msg of channel.messages) {
        messages.push(msg);
      }
    }
    // Should have: first user msg, bot reply, second user msg, bot reply
    expect(messages.length).toBeGreaterThanOrEqual(2);
  });
});
