import { createHmac } from "node:crypto";
import {
  createMockChatInstance,
  createMockLogger,
  createMockState,
  createTestMessage,
  threadIdContract,
} from "@chat-adapter/tests";
import { Chat, Message, paragraph, parseMarkdown, root, text } from "chat";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetTwilioContentCacheForTests } from "./api/content";
import {
  createTwilioAdapter,
  TwilioAdapter,
  type TwilioThreadId,
} from "./index";

describe("TwilioAdapter", () => {
  beforeEach(() => {
    resetTwilioContentCacheForTests();
  });

  it("uses the full DM thread id as its channel id", () => {
    // Encode/decode round-trips and pinned encoded strings live in the shared
    // `threadIdContract` at the bottom of this file; channelIdFromThreadId is
    // not covered by the contract, so it stays asserted here.
    const adapter = createTwilioAdapter();

    expect(
      adapter.channelIdFromThreadId(
        "twilio:whatsapp%3A%2B15550000001:whatsapp%3A%2B15550000002"
      )
    ).toBe("twilio:whatsapp%3A%2B15550000001:whatsapp%3A%2B15550000002");
  });

  it("isolates concurrent recipients with thread-scoped locks", async () => {
    const state = createMockState();
    const adapter = createTwilioAdapter();
    const chat = new Chat({
      adapters: { twilio: adapter },
      logger: createMockLogger(),
      state,
      userName: "bot",
    });
    const first = "twilio:%2B15550000001:%2B15550000002";
    const second = "twilio:%2B15550000001:%2B15550000003";
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resume = () => {};
    const started = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const handled = vi.fn(async (_thread, message) => {
      if (message.id === "SM1") {
        resume();
        await hold;
      }
    });
    chat.onDirectMessage(handled);

    const task = chat.handleIncomingMessage(
      adapter,
      first,
      createTestMessage("SM1", "first", { threadId: first })
    );
    await started;

    try {
      await expect(
        chat.handleIncomingMessage(
          adapter,
          second,
          createTestMessage("SM2", "second", { threadId: second })
        )
      ).resolves.toBeUndefined();
    } finally {
      release();
      await task;
    }

    expect(adapter.channelIdFromThreadId(first)).toBe(first);
    expect(adapter.channelIdFromThreadId(second)).toBe(second);
    expect(adapter.channelIdFromThreadId(first)).not.toBe(
      adapter.channelIdFromThreadId(second)
    );
    expect(state.acquireLock).toHaveBeenCalledWith(first, expect.any(Number));
    expect(state.acquireLock).toHaveBeenCalledWith(second, expect.any(Number));
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it("opens dms with the configured phone number", async () => {
    const adapter = createTwilioAdapter({ phoneNumber: "+15550000001" });

    await expect(adapter.openDM("+15550000002")).resolves.toBe(
      "twilio:%2B15550000001:%2B15550000002"
    );
  });

  it("opens dms with the configured rcs sender id", async () => {
    const adapter = createTwilioAdapter({ rcsSenderId: "brand_agent" });

    await expect(adapter.openDM("+15550000002")).resolves.toBe(
      "twilio:rcs%3Abrand_agent:%2B15550000002"
    );
  });

  it("prefers the phone number for openDM when every sender is configured", async () => {
    // Matches the adapter's pre-RCS behavior so upgrades don't change the
    // thread ids of proactive DMs.
    const adapter = createTwilioAdapter({
      messagingServiceSid: "MG123",
      phoneNumber: "+15550000001",
      rcsSenderId: "brand_agent",
    });

    await expect(adapter.openDM("+15550000002")).resolves.toBe(
      "twilio:%2B15550000001:%2B15550000002"
    );
  });

  it("claims E.164 user ids", () => {
    const adapter = createTwilioAdapter({ phoneNumber: "+15550000001" });

    expect(adapter.ownsUserId("+15550000002")).toBe(true);
    expect(adapter.ownsUserId("whatsapp:+15550000002")).toBe(true);
    expect(adapter.ownsUserId("rcs:+15550000002")).toBe(true);
    expect(adapter.ownsUserId("sms:+15550000002")).toBe(false);
    expect(adapter.ownsUserId("15550000002")).toBe(false);
    expect(adapter.ownsUserId("+1555abc")).toBe(false);
    expect(adapter.ownsUserId("U123456")).toBe(false);
  });

  it("lets chat.openDM and chat.getUser infer the adapter from a phone number", async () => {
    const chat = new Chat({
      adapters: {
        twilio: createTwilioAdapter({ phoneNumber: "+15550000001" }),
      },
      logger: createMockLogger(),
      state: createMockState(),
      userName: "bot",
    });

    const dm = await chat.openDM("+15550000002");
    expect(dm.id).toBe("twilio:%2B15550000001:%2B15550000002");

    const rcsDm = await chat.openDM("rcs:+15550000003");
    expect(rcsDm.id).toBe("twilio:%2B15550000001:rcs%3A%2B15550000003");

    await expect(chat.getUser("whatsapp:+15550000004")).resolves.toMatchObject({
      userId: "whatsapp:+15550000004",
    });
    await expect(chat.getUser("15550000002")).rejects.toMatchObject({
      code: "UNKNOWN_USER_ID_FORMAT",
    });
  });

  it("routes incoming message webhooks to chat processing", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      fetch: mockFetch("media"),
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      formRequest({
        Body: "hello",
        From: "+15550000002",
        MediaContentType0: "image/jpeg",
        MediaUrl0: "https://api.twilio.com/media/photo",
        MessageSid: "SM123",
        NumMedia: "1",
        To: "+15550000001",
      })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<Response></Response>");
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, message] = chat.processMessage.mock.calls[0] ?? [];
    expect(threadId).toBe("twilio:%2B15550000001:%2B15550000002");
    expect(message).toBeInstanceOf(Message);
    expect(message.text).toBe("hello");
    expect(message.attachments[0]).toMatchObject({
      mimeType: "image/jpeg",
      type: "image",
      url: "https://api.twilio.com/media/photo",
    });
  });

  it("routes media-only MMS webhooks to chat processing", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      fetch: mockFetch("media"),
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      formRequest({
        Body: "",
        From: "+15550000002",
        MediaContentType0: "image/jpeg",
        MediaUrl0: "https://api.twilio.com/media/photo",
        MessageSid: "SM123",
        NumMedia: "1",
        SmsStatus: "received",
        To: "+15550000001",
      })
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, , message] = chat.processMessage.mock.calls[0] ?? [];
    expect(message.text).toBe("");
    expect(message.attachments[0]).toMatchObject({
      mimeType: "image/jpeg",
      type: "image",
      url: "https://api.twilio.com/media/photo",
    });
  });

  it("rehydrates private media fetchers with adapter credentials", async () => {
    const fetch = mockFetch("photo");
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });
    const attachment = adapter.rehydrateAttachment({
      fetchMetadata: { twilioMediaUrl: "https://api.twilio.com/media/photo" },
      type: "image",
    });

    const data = await attachment.fetchData?.();

    expect(data?.toString()).toBe("photo");
    expect(fetch.mock.calls[0]?.[1]?.headers).toEqual({
      authorization: "Basic QUMxMjM6dG9rZW4=",
    });
  });

  it("passes location attachments through rehydration untouched", () => {
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
    });
    const attachment = {
      fetchMetadata: {
        address: "123 Main St",
        latitude: "37.7749",
        longitude: "-122.4194",
      },
      type: "file" as const,
      url: "geo:37.7749,-122.4194",
    };

    const rehydrated = adapter.rehydrateAttachment(attachment);

    expect(rehydrated).toBe(attachment);
    expect(rehydrated.fetchData).toBeUndefined();
  });

  it("rejects rehydrated media from an untrusted origin", async () => {
    const fetch = mockFetch("photo");
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });
    const attachment = adapter.rehydrateAttachment({
      fetchMetadata: {
        twilioMediaUrl: "https://attacker.example/media/photo",
      },
      type: "image",
    });

    await expect(attachment.fetchData?.()).rejects.toThrow(
      "configured Twilio API origin"
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("posts SMS messages through the Messages API", async () => {
    const fetch = mockFetch({
      body: "hello",
      direction: "outbound-api",
      from: "+15550000001",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      phoneNumber: "+15550000001",
    });

    const result = await adapter.postMessage(
      "twilio:%2B15550000001:%2B15550000002",
      "hello"
    );

    expect(result).toMatchObject({
      id: "SM123",
      threadId: "twilio:%2B15550000001:%2B15550000002",
    });
    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("Body")).toBe("hello");
    expect(body.get("From")).toBe("+15550000001");
    expect(body.get("To")).toBe("+15550000002");
  });

  it("keeps messaging service threads stable after sending", async () => {
    const fetch = mockFetch({
      body: "hello",
      direction: "outbound-api",
      from: "+15550000001",
      messaging_service_sid: "MG123",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    const result = await adapter.postMessage(
      "twilio:MG123:%2B15550000002",
      "hello"
    );

    expect(result.threadId).toBe("twilio:MG123:%2B15550000002");
  });

  it("parses inbound REST messages with the sender as author", () => {
    const adapter = createTwilioAdapter();

    const message = adapter.parseMessage({
      body: "hello",
      date_created: "Tue, 01 Apr 2025 12:00:00 +0000",
      direction: "inbound",
      from: "+15550000002",
      sid: "SM123",
      to: "+15550000001",
    });

    expect(message.author.userId).toBe("+15550000002");
    expect(message.author.isMe).toBe(false);
    expect(message.threadId).toBe("twilio:%2B15550000001:%2B15550000002");
  });

  it("posts MMS messages from attachment URLs", async () => {
    const fetch = mockFetch({
      body: "photo",
      direction: "outbound-api",
      from: "+15550000001",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await adapter.postMessage("twilio:%2B15550000001:%2B15550000002", {
      attachments: [
        {
          type: "image",
          url: "https://example.com/photo.jpg",
        },
      ],
      markdown: "photo",
    });

    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("MediaUrl")).toBe("https://example.com/photo.jpg");
  });

  it("posts media-only MMS messages without a blank body", async () => {
    const fetch = mockFetch({
      direction: "outbound-api",
      from: "+15550000001",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await adapter.postMessage("twilio:%2B15550000001:%2B15550000002", {
      attachments: [
        {
          type: "image",
          url: "https://example.com/photo.jpg",
        },
      ],
      markdown: "",
    });

    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.has("Body")).toBe(false);
    expect(body.get("MediaUrl")).toBe("https://example.com/photo.jpg");
  });

  it("rejects media attachments without public URLs", async () => {
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch: mockFetch({ sid: "SM123" }),
    });

    await expect(
      adapter.postMessage("twilio:%2B15550000001:%2B15550000002", {
        attachments: [
          {
            type: "image",
          },
        ],
        markdown: "photo",
      })
    ).rejects.toThrow("public URL");
  });

  it("uses messaging service senders", async () => {
    const fetch = mockFetch({
      body: "hello",
      direction: "outbound-api",
      from: "MG123",
      messaging_service_sid: "MG123",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      messagingServiceSid: "MG123",
    });

    await adapter.postMessage("twilio:MG123:%2B15550000002", "hello");

    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("MessagingServiceSid")).toBe("MG123");
    expect(body.has("From")).toBe(false);
  });

  it("routes button webhook to processAction", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      formRequest({
        ButtonPayload: 'chat:{"a":"approve","v":"prod"}',
        ButtonText: "Approve",
        From: "rcs:+15550000002",
        MessageSid: "SM789",
        To: "rcs:+15550000001",
      })
    );

    expect(response.status).toBe(200);
    expect(chat.processAction).toHaveBeenCalledOnce();
    const call = chat.processAction.mock.calls[0]?.[0];
    expect(call.actionId).toBe("approve");
    expect(call.value).toBe("prod");
    expect(call.user.userId).toBe("rcs:+15550000002");
  });

  it("uses buttonText as value fallback for prefixed payloads without value", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      formRequest({
        ButtonPayload: 'chat:{"a":"confirm"}',
        ButtonText: "Confirm",
        From: "+15550000002",
        MessageSid: "SM789",
        To: "+15550000001",
      })
    );

    const call = chat.processAction.mock.calls[0]?.[0];
    expect(call.actionId).toBe("confirm");
    expect(call.value).toBe("Confirm");
  });

  it("passes through non-prefixed button payloads", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      formRequest({
        ButtonPayload: "legacy_id",
        ButtonText: "Click Me",
        From: "+15550000002",
        MessageSid: "SM789",
        To: "+15550000001",
      })
    );

    const call = chat.processAction.mock.calls[0]?.[0];
    expect(call.actionId).toBe("legacy_id");
    expect(call.value).toBe("legacy_id");
  });

  it("includes location attachment for webhook with coordinates", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      fetch: mockFetch("data"),
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      formRequest({
        Address: "123 Main St",
        Body: "",
        From: "rcs:+15550000002",
        Label: "Office",
        Latitude: "37.7749",
        Longitude: "-122.4194",
        MessageSid: "SM456",
        NumMedia: "0",
        To: "rcs:+15550000001",
      })
    );

    expect(chat.processMessage).toHaveBeenCalledOnce();
    const message = chat.processMessage.mock.calls[0]?.[2];
    const locationAttachment = message.attachments.find((a: { url?: string }) =>
      a.url?.startsWith("geo:")
    );
    expect(locationAttachment).toBeDefined();
    expect(locationAttachment.fetchMetadata).toMatchObject({
      latitude: "37.7749",
      longitude: "-122.4194",
      address: "123 Main St",
      label: "Office",
    });
  });

  it("posts RCS cards via Content API for messaging service senders", async () => {
    const fetch = mockRcsFetch({
      messageResource: {
        body: null,
        direction: "outbound-api",
        from: "MG123",
        messaging_service_sid: "MG123",
        sid: "SM456",
        to: "+15550000002",
      },
    });

    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      messagingServiceSid: "MG123",
    });

    const result = await adapter.postMessage("twilio:MG123:%2B15550000002", {
      card: {
        children: [
          {
            children: [{ id: "yes", label: "Yes", type: "button" as const }],
            type: "actions" as const,
          },
        ],
        title: "Confirm?",
        type: "card" as const,
      },
    });

    expect(result.id).toBe("SM456");
    // Lookup, create, then send.
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(String(fetch.mock.calls[0]?.[0])).toContain("content.twilio.com");
    const body = messageCalls(fetch)[0]?.[1]?.body as URLSearchParams;
    expect(body.get("ContentSid")).toBe("HX123");
  });

  it("posts RCS cards when replying to inbound RCS on a phone-number To", async () => {
    const fetch = mockRcsFetch({
      messageResource: {
        body: null,
        direction: "outbound-api",
        from: "MG123",
        messaging_service_sid: "MG123",
        sid: "SM456",
        to: "+15550000002",
      },
    });

    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      messagingServiceSid: "MG123",
    });

    const threadId = "twilio:MG123:%2B15550000002";
    const cardMessage = {
      card: {
        children: [
          {
            children: [{ id: "yes", label: "Yes", type: "button" as const }],
            type: "actions" as const,
          },
        ],
        title: "Confirm?",
        type: "card" as const,
      },
    };

    const result = await adapter.postMessage(threadId, cardMessage);

    expect(result.id).toBe("SM456");
    const messageBody = messageCalls(fetch)[0]?.[1]?.body as URLSearchParams;
    expect(messageBody.get("ContentSid")).toBe("HX123");
    expect(messageBody.get("MessagingServiceSid")).toBe("MG123");
  });

  it("propagates send failures after a content template resolves", async () => {
    const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      if (String(url).includes("/v1/Content")) {
        return init?.method === "GET"
          ? Response.json({ contents: [], meta: {} })
          : Response.json({ sid: "HX123" });
      }
      return Response.json({ error: "boom" }, { status: 500 });
    });

    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      messagingServiceSid: "MG123",
    });

    await expect(
      adapter.postMessage("twilio:MG123:%2B15550000002", {
        card: {
          children: [
            {
              children: [{ id: "yes", label: "Yes", type: "button" as const }],
              type: "actions" as const,
            },
          ],
          title: "Confirm?",
          type: "card" as const,
        },
      })
    ).rejects.toThrow();

    // A failed send must not fall back to a text message: the RCS card may
    // have been delivered, and a fallback would duplicate it.
    expect(messageCalls(fetch)).toHaveLength(1);
  });

  it("keeps plain SMS threads keyed by phone number under a messaging service", async () => {
    // Twilio attaches MessagingServiceSid to every inbound webhook for
    // numbers in a Messaging Service; non-RCS threads must not be rekeyed.
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      messagingServiceSid: "MG123",
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      formRequest({
        Body: "hello",
        From: "+15550000002",
        MessageSid: "SM122",
        MessagingServiceSid: "MG123",
        NumMedia: "0",
        To: "+15550000001",
      })
    );

    const [, threadId] = chat.processMessage.mock.calls[0] ?? [];
    expect(threadId).toBe("twilio:%2B15550000001:%2B15550000002");
  });

  it("routes inbound RCS webhooks to messaging-service thread ids", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      messagingServiceSid: "MG123",
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      formRequest({
        Body: "hello",
        ChannelMetadata: JSON.stringify({ type: "rcs" }),
        From: "+15550000002",
        MessageSid: "SM123",
        MessagingServiceSid: "MG123",
        NumMedia: "0",
        To: "+15550000001",
      })
    );

    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId] = chat.processMessage.mock.calls[0] ?? [];
    expect(threadId).toBe("twilio:MG123:%2B15550000002");
  });

  it("uses configured messaging service when inbound RCS metadata lacks MG", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      messagingServiceSid: "MG123",
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      formRequest({
        Body: "hello",
        ChannelMetadata: JSON.stringify({ type: "rcs" }),
        From: "+15550000002",
        MessageSid: "SM124",
        NumMedia: "0",
        To: "+15550000001",
      })
    );

    const [, threadId] = chat.processMessage.mock.calls[0] ?? [];
    expect(threadId).toBe("twilio:MG123:%2B15550000002");
  });

  it("reuses ContentSid cache for identical RCS cards", async () => {
    let messageIndex = 0;
    const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      if (String(url).includes("/v1/Content")) {
        return init?.method === "GET"
          ? Response.json({ contents: [], meta: {} })
          : Response.json({ sid: "HX123" });
      }
      messageIndex++;
      return Response.json({
        body: null,
        direction: "outbound-api",
        from: "MG123",
        sid: `SM${messageIndex}`,
        to: "+15550000002",
      });
    });

    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      messagingServiceSid: "MG123",
    });

    const cardMessage = {
      card: {
        children: [
          {
            children: [{ id: "yes", label: "Yes", type: "button" as const }],
            type: "actions" as const,
          },
        ],
        title: "Confirm?",
        type: "card" as const,
      },
    };

    await adapter.postMessage("twilio:MG123:%2B15550000002", cardMessage);
    await adapter.postMessage("twilio:MG123:%2B15550000002", cardMessage);

    // Lookup + create once, then one Messages.json call per post.
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(messageCalls(fetch)).toHaveLength(2);
  });

  it("falls back to text when Content API fails", async () => {
    const fetch = vi.fn(async (url: URL | RequestInfo) => {
      if (String(url).includes("/v1/Content")) {
        return Response.json({ error: "fail" }, { status: 500 });
      }
      return Response.json({
        body: "Confirm?",
        direction: "outbound-api",
        from: "MG123",
        sid: "SM789",
        to: "+15550000002",
      });
    });

    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      messagingServiceSid: "MG123",
    });

    const result = await adapter.postMessage("twilio:MG123:%2B15550000002", {
      card: {
        children: [
          {
            children: [{ id: "yes", label: "Yes", type: "button" as const }],
            type: "actions" as const,
          },
        ],
        title: "Confirm?",
        type: "card" as const,
      },
    });

    expect(result.id).toBe("SM789");
    const messageBody = messageCalls(fetch)[0]?.[1]?.body as URLSearchParams;
    expect(messageBody.get("Body")).toContain("Confirm?");
    expect(messageBody.has("ContentSid")).toBe(false);
  });

  it("posts actions-only cards as non-empty fallback text", async () => {
    const fetch = mockFetch({
      body: "Message from bot",
      direction: "outbound-api",
      from: "+15550000001",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      phoneNumber: "+15550000001",
    });

    await adapter.postMessage("twilio:%2B15550000001:%2B15550000002", {
      card: {
        children: [
          {
            children: [{ id: "ok", label: "OK", type: "button" as const }],
            type: "actions" as const,
          },
        ],
        type: "card" as const,
      },
    });

    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("Body")).toBe("Message from bot");
  });

  it("sends plain text cards for non-RCS senders", async () => {
    const fetch = mockFetch({
      body: "Card text",
      direction: "outbound-api",
      from: "+15550000001",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      phoneNumber: "+15550000001",
    });

    await adapter.postMessage("twilio:%2B15550000001:%2B15550000002", {
      card: {
        children: [
          {
            children: [{ id: "ok", label: "OK", type: "button" as const }],
            type: "actions" as const,
          },
        ],
        title: "Alert",
        type: "card" as const,
      },
    });

    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("Body")).toContain("Alert");
    expect(body.has("ContentSid")).toBe(false);
  });

  it("returns TwiML for status webhooks", async () => {
    const chat = createMockChatInstance();
    const logger = createMockLogger();
    const adapter = createTwilioAdapter({
      logger,
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      formRequest({
        ChannelPrefix: "rcs",
        EventType: "READ",
        From: "+15550000002",
        MessageSid: "SM123",
        MessageStatus: "delivered",
        To: "+15550000001",
      })
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(chat.processAction).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith("Twilio status callback", {
      channelPrefix: "rcs",
      eventType: "READ",
      messageSid: "SM123",
      messageStatus: "delivered",
    });
  });

  it("logs the SmsMessageSid of an ignored webhook without a MessageSid", async () => {
    const chat = createMockChatInstance();
    const logger = createMockLogger();
    const adapter = createTwilioAdapter({
      logger,
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      formRequest({
        Body: "",
        From: "+15550000002",
        NumMedia: "0",
        SmsMessageSid: "SM127",
        SmsStatus: "received",
        To: "+15550000001",
      })
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      "Twilio webhook ignored - unsupported payload",
      { messageSid: "SM127" }
    );
  });

  it("does not dispatch status callbacks that carry message content", async () => {
    const chat = createMockChatInstance();
    const logger = createMockLogger();
    const adapter = createTwilioAdapter({
      fetch: mockFetch("media"),
      logger,
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    // Apart from the status, this request has everything an inbound message
    // has, so only the status value keeps it from being dispatched.
    const status = await adapter.handleWebhook(
      formRequest({
        Body: "photo attached",
        From: "+15550000001",
        MediaContentType0: "image/jpeg",
        MediaUrl0: "https://api.twilio.com/media/photo",
        MessageSid: "MM123",
        MessageStatus: "delivered",
        NumMedia: "1",
        SmsStatus: "delivered",
        To: "+15550000002",
      })
    );

    expect(status.status).toBe(200);
    expect(await status.text()).toBe("<Response></Response>");
    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(chat.processAction).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith("Twilio status callback", {
      channelPrefix: undefined,
      eventType: undefined,
      messageSid: "MM123",
      messageStatus: "delivered",
    });

    const inbound = await adapter.handleWebhook(
      formRequest({
        Body: "",
        From: "+15550000002",
        MediaContentType0: "image/jpeg",
        MediaUrl0: "https://api.twilio.com/media/photo",
        MessageSid: "MM124",
        NumMedia: "1",
        SmsStatus: "received",
        To: "+15550000001",
      })
    );

    expect(inbound.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledOnce();
    expect(chat.processMessage).toHaveBeenCalledWith(
      adapter,
      "twilio:%2B15550000001:%2B15550000002",
      expect.objectContaining({ id: "MM124", text: "" }),
      undefined
    );
  });

  it("does not dispatch inbound webhooks without usable content", async () => {
    const chat = createMockChatInstance();
    const logger = createMockLogger();
    const adapter = createTwilioAdapter({
      fetch: mockFetch("media"),
      logger,
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    const ignored = await adapter.handleWebhook(
      formRequest({
        Body: "",
        From: "+15550000002",
        MessageSid: "MM125",
        NumMedia: "1",
        SmsStatus: "received",
        To: "+15550000001",
      })
    );

    expect(ignored.status).toBe(200);
    expect(await ignored.text()).toBe("<Response></Response>");
    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(chat.processAction).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      "Twilio webhook ignored - unsupported payload",
      { messageSid: "MM125" }
    );

    const inbound = await adapter.handleWebhook(
      formRequest({
        Body: "hello",
        From: "+15550000002",
        MessageSid: "SM126",
        NumMedia: "0",
        SmsStatus: "received",
        To: "+15550000001",
      })
    );

    expect(inbound.status).toBe(200);
    expect(chat.processMessage).toHaveBeenCalledOnce();
    expect(chat.processMessage).toHaveBeenCalledWith(
      adapter,
      "twilio:%2B15550000001:%2B15550000002",
      expect.objectContaining({ id: "SM126", text: "hello" }),
      undefined
    );
  });

  it("routes button taps with SmsStatus=received to processAction", async () => {
    const chat = createMockChatInstance();
    const adapter = createTwilioAdapter({
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      formRequest({
        ButtonPayload: 'chat:{"a":"approve","v":"prod"}',
        ButtonText: "Approve",
        From: "rcs:+15550000002",
        MessageSid: "SM789",
        NumMedia: "0",
        SmsStatus: "received",
        To: "rcs:+15550000001",
      })
    );

    expect(response.status).toBe(200);
    expect(chat.processMessage).not.toHaveBeenCalled();
    expect(chat.processAction).toHaveBeenCalledOnce();
    expect(chat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "approve",
        messageId: "SM789",
        threadId: "twilio:rcs%3A%2B15550000001:rcs%3A%2B15550000002",
        user: expect.objectContaining({ userId: "rcs:+15550000002" }),
        value: "prod",
      }),
      undefined
    );
  });

  it("logs status callbacks that have no EventType", async () => {
    const chat = createMockChatInstance();
    const logger = createMockLogger();
    const adapter = createTwilioAdapter({
      logger,
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);

    const response = await adapter.handleWebhook(
      formRequest({
        From: "+15550000001",
        MessageSid: "SM123",
        MessageStatus: "undelivered",
        SmsStatus: "undelivered",
        To: "+15550000002",
      })
    );

    expect(response.status).toBe(200);
    expect(logger.debug).toHaveBeenCalledWith("Twilio status callback", {
      channelPrefix: undefined,
      eventType: undefined,
      messageSid: "SM123",
      messageStatus: "undelivered",
    });
  });

  describe("stored message media", () => {
    const threadId = "twilio:%2B15550000001:%2B15550000002";
    const mediaListUrl = (messageSid: string) =>
      `https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/${messageSid}/Media.json`;
    const mediaUrl = (messageSid: string, mediaSid: string) =>
      `https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/${messageSid}/Media/${mediaSid}`;
    const mediaItem = (messageSid: string, mediaSid: string) => ({
      content_type: "image/jpeg",
      parent_sid: messageSid,
      sid: mediaSid,
      uri: `/2010-04-01/Accounts/AC123/Messages/${messageSid}/Media/${mediaSid}.json`,
    });
    const inboundResource = (
      sid: string,
      numMedia: string,
      dateSent: string
    ) => ({
      body: "",
      date_sent: dateSent,
      direction: "inbound",
      from: "+15550000002",
      num_media: numMedia,
      sid,
      to: "+15550000001",
    });

    // Answers each Twilio URL from `routes`; an unrouted request throws so a
    // test cannot pass on a response meant for another endpoint.
    function routedFetch(routes: Record<string, () => Response>) {
      return vi.fn(async (input: URL | RequestInfo, _init?: RequestInit) => {
        const route = routes[String(input)];
        if (!route) {
          throw new Error(`Unexpected Twilio request: ${String(input)}`);
        }
        return route();
      });
    }

    function requestedUrls(fetch: ReturnType<typeof routedFetch>): string[] {
      return fetch.mock.calls.map((call) => String(call[0]));
    }

    it("attaches media to a fetched message", async () => {
      const messageUrl =
        "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/MM901.json";
      const fetch = routedFetch({
        [messageUrl]: () =>
          Response.json(
            inboundResource("MM901", "1", "Mon, 01 Jan 2024 00:00:00 +0000")
          ),
        [mediaListUrl("MM901")]: () =>
          Response.json({ media_list: [mediaItem("MM901", "ME1")] }),
        [mediaUrl("MM901", "ME1")]: () => new Response("photo-bytes"),
      });
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        authToken: AUTH_TOKEN,
        fetch,
      });

      const message = await adapter.fetchMessage(threadId, "MM901");

      expect(message?.text).toBe("");
      expect(message?.attachments).toHaveLength(1);
      expect(message?.attachments[0]).toMatchObject({
        fetchMetadata: { twilioMediaUrl: mediaUrl("MM901", "ME1") },
        mimeType: "image/jpeg",
        type: "image",
        url: mediaUrl("MM901", "ME1"),
      });
      expect(requestedUrls(fetch)).toEqual([messageUrl, mediaListUrl("MM901")]);

      const data = await message?.attachments[0]?.fetchData?.();

      expect(data?.toString()).toBe("photo-bytes");
      expect(requestedUrls(fetch)).toEqual([
        messageUrl,
        mediaListUrl("MM901"),
        mediaUrl("MM901", "ME1"),
      ]);
      expect(
        new Headers(fetch.mock.calls[2]?.[1]?.headers).get("authorization")
      ).toBe(`Basic ${btoa(`AC123:${AUTH_TOKEN}`)}`);
    });

    it("does not look up media for a message without any", async () => {
      const messageUrl =
        "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/SM902.json";
      const fetch = routedFetch({
        [messageUrl]: () =>
          Response.json({
            ...inboundResource("SM902", "0", "Mon, 01 Jan 2024 00:00:00 +0000"),
            body: "hello",
          }),
      });
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        authToken: AUTH_TOKEN,
        fetch,
      });

      const message = await adapter.fetchMessage(threadId, "SM902");

      expect(message?.text).toBe("hello");
      expect(message?.attachments).toEqual([]);
      expect(requestedUrls(fetch)).toEqual([messageUrl]);
    });

    it("returns the message without attachments when the media lookup fails", async () => {
      const messageUrl =
        "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/MM903.json";
      const fetch = routedFetch({
        [messageUrl]: () =>
          Response.json({
            ...inboundResource("MM903", "1", "Mon, 01 Jan 2024 00:00:00 +0000"),
            body: "caption",
          }),
        [mediaListUrl("MM903")]: () =>
          Response.json({ code: 20500, message: "error" }, { status: 500 }),
      });
      const logger = createMockLogger();
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        authToken: AUTH_TOKEN,
        fetch,
        logger,
      });

      const message = await adapter.fetchMessage(threadId, "MM903");

      expect(message?.id).toBe("MM903");
      expect(message?.text).toBe("caption");
      expect(message?.attachments).toEqual([]);
      expect(requestedUrls(fetch)).toEqual([messageUrl, mediaListUrl("MM903")]);
      expect(logger.warn).toHaveBeenCalledWith("Twilio media lookup failed", {
        error: expect.stringContaining("HTTP 500"),
        messageSid: "MM903",
      });
    });

    it("builds media URLs on the configured API origin", async () => {
      const apiUrl = "https://api.dublin.ie1.twilio.com";
      const messageUrl = `${apiUrl}/2010-04-01/Accounts/AC123/Messages/MM904.json`;
      const regionalMediaUrl = `${apiUrl}/2010-04-01/Accounts/AC123/Messages/MM904/Media/ME1`;
      const fetch = routedFetch({
        [messageUrl]: () =>
          Response.json(
            inboundResource("MM904", "1", "Mon, 01 Jan 2024 00:00:00 +0000")
          ),
        [`${apiUrl}/2010-04-01/Accounts/AC123/Messages/MM904/Media.json`]: () =>
          Response.json({ media_list: [mediaItem("MM904", "ME1")] }),
        [regionalMediaUrl]: () => new Response("photo-bytes"),
      });
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        apiUrl,
        authToken: AUTH_TOKEN,
        fetch,
      });

      const message = await adapter.fetchMessage(threadId, "MM904");

      expect(message?.attachments.map((attachment) => attachment.url)).toEqual([
        regionalMediaUrl,
      ]);
      const data = await message?.attachments[0]?.fetchData?.();
      expect(data?.toString()).toBe("photo-bytes");
    });

    it("looks up media only for the history messages it returns", async () => {
      const listUrl = (from: string, to: string) =>
        `https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json?From=${encodeURIComponent(from)}&To=${encodeURIComponent(to)}`;
      const fetch = routedFetch({
        [listUrl("+15550000001", "+15550000002")]: () =>
          Response.json({
            messages: [
              {
                body: "reply",
                date_sent: "Mon, 01 Jan 2024 00:02:00 +0000",
                direction: "outbound-api",
                from: "+15550000001",
                num_media: "0",
                sid: "SM2",
                to: "+15550000002",
              },
            ],
          }),
        [listUrl("+15550000002", "+15550000001")]: () =>
          Response.json({
            messages: [
              inboundResource("MM3", "1", "Mon, 01 Jan 2024 00:03:00 +0000"),
              inboundResource("MM1", "1", "Mon, 01 Jan 2024 00:01:00 +0000"),
            ],
          }),
        [mediaListUrl("MM3")]: () =>
          Response.json({ media_list: [mediaItem("MM3", "ME3")] }),
      });
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        authToken: AUTH_TOKEN,
        fetch,
      });

      const { messages } = await adapter.fetchMessages(threadId, { limit: 2 });

      expect(messages.map((message) => message.id)).toEqual(["SM2", "MM3"]);
      expect(messages[0]?.attachments).toEqual([]);
      expect(messages[1]?.attachments).toHaveLength(1);
      expect(messages[1]?.attachments[0]).toMatchObject({
        mimeType: "image/jpeg",
        type: "image",
        url: mediaUrl("MM3", "ME3"),
      });
      expect(requestedUrls(fetch)).not.toContain(mediaListUrl("MM1"));
      expect(requestedUrls(fetch)).toHaveLength(3);
    });

    it("keeps history when one media lookup fails or an item has no uri", async () => {
      const listUrl = (from: string, to: string) =>
        `https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json?From=${encodeURIComponent(from)}&To=${encodeURIComponent(to)}`;
      const fetch = routedFetch({
        [listUrl("+15550000001", "+15550000002")]: () =>
          Response.json({
            messages: [
              {
                body: "",
                date_sent: "Mon, 01 Jan 2024 00:02:00 +0000",
                direction: "outbound-api",
                from: "+15550000001",
                num_media: "1",
                sid: "MM2",
                to: "+15550000002",
              },
            ],
          }),
        [listUrl("+15550000002", "+15550000001")]: () =>
          Response.json({
            messages: [
              inboundResource("MM1", "1", "Mon, 01 Jan 2024 00:01:00 +0000"),
              inboundResource("MM3", "2", "Mon, 01 Jan 2024 00:03:00 +0000"),
            ],
          }),
        [mediaListUrl("MM1")]: () =>
          Response.json({ code: 20500, message: "error" }, { status: 500 }),
        [mediaListUrl("MM2")]: () =>
          Response.json({ media_list: [mediaItem("MM2", "ME2")] }),
        [mediaListUrl("MM3")]: () =>
          Response.json({
            media_list: [
              { content_type: "image/png", sid: "ME0" },
              { ...mediaItem("MM3", "ME3"), content_type: null },
            ],
          }),
      });
      const logger = createMockLogger();
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        authToken: AUTH_TOKEN,
        fetch,
        logger,
      });

      const { messages } = await adapter.fetchMessages(threadId);

      expect(messages.map((message) => message.id)).toEqual([
        "MM1",
        "MM2",
        "MM3",
      ]);
      expect(messages[0]?.attachments).toEqual([]);
      expect(messages[1]?.author.isMe).toBe(true);
      expect(messages[1]?.attachments.map((item) => item.url)).toEqual([
        mediaUrl("MM2", "ME2"),
      ]);
      expect(messages[2]?.attachments.map((item) => item.url)).toEqual([
        mediaUrl("MM3", "ME3"),
      ]);
      expect(messages[2]?.attachments[0]?.mimeType).toBeUndefined();
      expect(messages[2]?.attachments[0]?.type).toBe("file");
      expect(logger.warn).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledWith("Twilio media lookup failed", {
        error: expect.stringContaining("HTTP 500"),
        messageSid: "MM1",
      });
    });

    it("limits how many media lookups run at once", async () => {
      const sids = ["MM1", "MM2", "MM3", "MM4", "MM5", "MM6", "MM7"];
      let inFlight = 0;
      let peak = 0;
      const fetch = vi.fn(async (input: URL | RequestInfo) => {
        const url = String(input);
        if (url.includes("/Messages.json?From=%2B15550000001")) {
          return Response.json({ messages: [] });
        }
        if (url.includes("/Messages.json?From=%2B15550000002")) {
          return Response.json({
            messages: sids.map((sid, index) =>
              inboundResource(
                sid,
                "1",
                `Mon, 01 Jan 2024 00:0${index}:00 +0000`
              )
            ),
          });
        }
        const sid = sids.find((item) => url === mediaListUrl(item));
        if (!sid) {
          throw new Error(`Unexpected Twilio request: ${url}`);
        }
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return Response.json({ media_list: [mediaItem(sid, "ME1")] });
      });
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        authToken: AUTH_TOKEN,
        fetch,
      });

      const { messages } = await adapter.fetchMessages(threadId);

      expect(peak).toBe(5);
      expect(
        messages.map((message) => message.attachments.map((item) => item.url))
      ).toEqual(sids.map((sid) => [mediaUrl(sid, "ME1")]));
      const lookups = fetch.mock.calls
        .map((call) => String(call[0]))
        .filter((url) => url.endsWith("/Media.json"));
      expect(lookups).toEqual(sids.map((sid) => mediaListUrl(sid)));
    });

    it("orders history by date_created when date_sent is missing", async () => {
      const listUrl = (from: string, to: string) =>
        `https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json?From=${encodeURIComponent(from)}&To=${encodeURIComponent(to)}`;
      const fetch = routedFetch({
        [listUrl("+15550000001", "+15550000002")]: () =>
          Response.json({ messages: [] }),
        [listUrl("+15550000002", "+15550000001")]: () =>
          Response.json({
            messages: [
              {
                ...inboundResource(
                  "SM2",
                  "0",
                  "Mon, 01 Jan 2024 00:02:00 +0000"
                ),
                body: "second",
              },
              {
                body: "first",
                date_created: "Mon, 01 Jan 2024 00:01:00 +0000",
                date_sent: null,
                direction: "inbound",
                from: "+15550000002",
                num_media: "0",
                sid: "SM1",
                to: "+15550000001",
              },
            ],
          }),
      });
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        authToken: AUTH_TOKEN,
        fetch,
      });

      const { messages } = await adapter.fetchMessages(threadId);

      expect(messages.map((message) => message.id)).toEqual(["SM1", "SM2"]);
      expect(messages[0]?.metadata.dateSent).toEqual(
        new Date("2024-01-01T00:01:00Z")
      );
    });
  });

  it("throws on parsing action webhooks as messages", () => {
    const adapter = createTwilioAdapter();
    expect(() =>
      adapter.parseMessage({
        buttonPayload: "test",
        from: "+1",
        kind: "action",
        raw: new URLSearchParams(),
        to: "+2",
      } as never)
    ).toThrow("Cannot parse action webhook");
  });

  describe("inbound markdown bounds", () => {
    const fallback = (value: string) => root([paragraph([text(value)])]);

    async function dispatchSignedSms(body: string): Promise<Message> {
      const chat = createMockChatInstance();
      const adapter = createTwilioAdapter({ authToken: AUTH_TOKEN });
      await adapter.initialize(chat);

      const response = await adapter.handleWebhook(
        signedFormRequest({
          Body: body,
          From: "+15550000002",
          MessageSid: "SM900",
          NumMedia: "0",
          To: "+15550000001",
        })
      );

      const message = vi.mocked(chat.processMessage).mock.calls[0]?.[2];
      if (response.status !== 200 || !(message instanceof Message)) {
        throw new Error("Expected the webhook to dispatch a Message");
      }
      return message;
    }

    async function fetchStoredMessage(body: string): Promise<Message> {
      const adapter = createTwilioAdapter({
        accountSid: "AC123",
        authToken: AUTH_TOKEN,
        fetch: mockFetch({
          body,
          date_sent: "Mon, 01 Jan 2024 00:00:00 +0000",
          direction: "inbound",
          from: "+15550000002",
          sid: "SM901",
          to: "+15550000001",
        }),
      });

      const message = await adapter.fetchMessage(
        "twilio:%2B15550000001:%2B15550000002",
        "SM901"
      );

      if (!message) {
        throw new Error("Expected fetchMessage to return a Message");
      }
      return message;
    }

    it.each([
      ["a signed webhook", dispatchSignedSms],
      ["fetchMessage", fetchStoredMessage],
    ])("parses markdown from %s into real structure", async (_, load) => {
      const message = await load("**bold** and _soft_");

      expect(message.text).toBe("**bold** and _soft_");
      expect(message.formatted).toEqual(parseMarkdown("**bold** and _soft_"));
    });

    const verbatimBodies = [
      ["an emphasis run", "*a".repeat(8192)],
      ["6,000 nested blockquotes", ">".repeat(6000)],
      ["a footnote opening 40 nested lists", `[^a]: ${"- ".repeat(40)}a`],
      ["65 www. autolinks in one word", "www.example.com/".repeat(65)],
    ] as const;

    it.each(
      (
        [
          ["a signed webhook", dispatchSignedSms],
          ["fetchMessage", fetchStoredMessage],
        ] as const
      ).flatMap(([source, load]) =>
        verbatimBodies.map(
          ([label, body]) => [source, label, load, body] as const
        )
      )
    )("keeps text from %s with %s verbatim", async (_, __, load, body) => {
      const message = await load(body);

      expect(message.text).toBe(body);
      expect(message.formatted).toEqual(fallback(body));
      expect(() => JSON.stringify(message.formatted)).not.toThrow();
      expect(() => JSON.stringify(message.toJSON())).not.toThrow();
    });
  });
});

describe("sendTemplate", () => {
  it("sends a pre-created template by ContentSid with JSON variables", async () => {
    const fetch = mockFetch({
      direction: "outbound-api",
      from: "whatsapp:+15550000001",
      sid: "SM123",
      to: "whatsapp:+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      statusCallbackUrl: "https://example.com/status",
    });

    const result = await adapter.sendTemplate(
      "twilio:whatsapp%3A%2B15550000001:whatsapp%3A%2B15550000002",
      {
        contentSid: "HX123",
        contentVariables: { "1": "Tomorrow at 2pm" },
      }
    );

    expect(result).toMatchObject({
      id: "SM123",
      threadId: "twilio:whatsapp%3A%2B15550000001:whatsapp%3A%2B15550000002",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toContain("/Messages.json");
    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("ContentSid")).toBe("HX123");
    expect(body.get("ContentVariables")).toBe('{"1":"Tomorrow at 2pm"}');
    expect(body.get("From")).toBe("whatsapp:+15550000001");
    expect(body.get("To")).toBe("whatsapp:+15550000002");
    expect(body.get("StatusCallback")).toBe("https://example.com/status");
    expect(body.has("Body")).toBe(false);
  });

  it("sends templates through messaging service senders", async () => {
    const fetch = mockFetch({
      direction: "outbound-api",
      messaging_service_sid: "MG123",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    const result = await adapter.sendTemplate("twilio:MG123:%2B15550000002", {
      contentSid: "HX123",
    });

    expect(result.threadId).toBe("twilio:MG123:%2B15550000002");
    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("MessagingServiceSid")).toBe("MG123");
    expect(body.has("From")).toBe(false);
    expect(body.has("ContentVariables")).toBe(false);
  });

  it("passes pre-serialized content variables through untouched", async () => {
    const fetch = mockFetch({
      direction: "outbound-api",
      from: "+15550000001",
      sid: "SM123",
      to: "+15550000002",
    });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await adapter.sendTemplate("twilio:%2B15550000001:%2B15550000002", {
      contentSid: "HX123",
      contentVariables: '{"1":"already json"}',
    });

    const body = fetch.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get("ContentVariables")).toBe('{"1":"already json"}');
  });

  it("rejects an empty ContentSid before calling Twilio", async () => {
    const fetch = mockFetch({ sid: "SM123" });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await expect(
      adapter.sendTemplate("twilio:%2B15550000001:%2B15550000002", {
        contentSid: "",
      })
    ).rejects.toThrow("contentSid is required");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a whitespace-only ContentSid before calling Twilio", async () => {
    const fetch = mockFetch({ sid: "SM123" });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await expect(
      adapter.sendTemplate("twilio:%2B15550000001:%2B15550000002", {
        contentSid: "   ",
      })
    ).rejects.toThrow("contentSid is required");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a ContentSid that does not start with HX", async () => {
    const fetch = mockFetch({ sid: "SM123" });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await expect(
      adapter.sendTemplate("twilio:%2B15550000001:%2B15550000002", {
        contentSid: "SM123",
      })
    ).rejects.toThrow("Invalid contentSid");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty string", ""],
    ["malformed JSON", "{1:'x'}"],
    ["a JSON array", '["x"]'],
    ["JSON null", "null"],
  ])("rejects content variables given as %s", async (_label, value) => {
    const fetch = mockFetch({ sid: "SM123" });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await expect(
      adapter.sendTemplate("twilio:%2B15550000001:%2B15550000002", {
        contentSid: "HX123",
        contentVariables: value,
      })
    ).rejects.toThrow("contentVariables must be an object");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not route card sends through an overridden sendTemplate", async () => {
    const fetch = mockRcsFetch({
      messageResource: {
        direction: "outbound-api",
        messaging_service_sid: "MG123",
        sid: "SM456",
        to: "+15550000002",
      },
    });
    class CustomTwilioAdapter extends TwilioAdapter {
      override sendTemplate(): never {
        throw new Error("sendTemplate should not be called");
      }
    }
    const adapter = new CustomTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    const result = await adapter.postMessage("twilio:MG123:%2B15550000002", {
      card: {
        children: [
          {
            children: [{ id: "yes", label: "Yes", type: "button" as const }],
            type: "actions" as const,
          },
        ],
        title: "Confirm?",
        type: "card" as const,
      },
    });

    expect(result.id).toBe("SM456");
    const body = messageCalls(fetch)[0]?.[1]?.body as URLSearchParams;
    expect(body.get("ContentSid")).toBe("HX123");
    expect(body.get("MessagingServiceSid")).toBe("MG123");
    expect(body.has("ContentVariables")).toBe(false);
  });
});

describe("startTyping", () => {
  const whatsappThreadId =
    "twilio:whatsapp%3A%2B15550000001:whatsapp%3A%2B15550000002";
  const rcsThreadId = "twilio:MG123:%2B15550000002";
  const smsThreadId = "twilio:%2B15550000001:%2B15550000002";

  it("sends a WhatsApp typing indicator for the latest inbound message", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });
    const chat = new Chat({
      adapters: { twilio: adapter },
      logger: createMockLogger(),
      state: createMockState(),
      userName: "bot",
    });
    await chat.initialize();
    await chat.handleIncomingMessage(
      adapter,
      whatsappThreadId,
      createTestMessage("SMinbound", "hello", {
        author: {
          fullName: "whatsapp:+15550000002",
          isBot: false,
          isMe: false,
          userId: "whatsapp:+15550000002",
          userName: "whatsapp:+15550000002",
        },
        threadId: whatsappThreadId,
      })
    );

    await adapter.startTyping(whatsappThreadId, "thinking");

    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://messaging.twilio.com/v3/Indicators/Typing.json"
    );
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      channel: "WHATSAPP",
      messageId: "SMinbound",
    });
  });

  it("skips WhatsApp typing when there is no inbound Message SID", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await adapter.startTyping(whatsappThreadId);

    expect(fetch).not.toHaveBeenCalled();
  });

  it("prefers the current message id over thread history", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await adapter.startTyping(whatsappThreadId, undefined, {
      messageId: "SMcurrent",
    });

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      channel: "WHATSAPP",
      messageId: "SMcurrent",
    });
  });

  it("ignores synthetic action ids as WhatsApp typing targets", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await adapter.startTyping(whatsappThreadId, undefined, {
      messageId: "action:1700000000000",
    });

    expect(fetch).not.toHaveBeenCalled();
  });

  it("logs and swallows Twilio typing failures", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ code: 20422, message: "bad message" }, { status: 400 })
    );
    const logger = createMockLogger();
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      logger,
    });

    await expect(
      adapter.startTyping(whatsappThreadId, undefined, { messageId: "SM1" })
    ).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(
      "Twilio typing indicator failed",
      expect.objectContaining({
        channel: "WHATSAPP",
        threadId: whatsappThreadId,
      })
    );
  });

  it("uses messagingApiUrl, then apiUrl, for typing requests", async () => {
    const fetch = mockFetch({ success: true });
    const messagingAdapter = createTwilioAdapter({
      accountSid: "AC123",
      apiUrl: "https://api.test",
      authToken: "token",
      fetch,
      messagingApiUrl: "https://messaging.test",
    });
    const apiAdapter = createTwilioAdapter({
      accountSid: "AC123",
      apiUrl: "https://api.test",
      authToken: "token",
      fetch,
    });

    await messagingAdapter.startTyping(whatsappThreadId, undefined, {
      messageId: "SM1",
    });
    await apiAdapter.startTyping(whatsappThreadId, undefined, {
      messageId: "SM1",
    });

    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://messaging.test/v3/Indicators/Typing.json"
    );
    expect(String(fetch.mock.calls[1]?.[0])).toBe(
      "https://api.test/v3/Indicators/Typing.json"
    );
  });

  it("sends RCS typing on a Messaging Service thread with inbound context", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      rcsSenderId: "brand_agent",
    });

    await adapter.startTyping(rcsThreadId, undefined, {
      messageId: "SMinbound",
    });

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      channel: "RCS",
      event: "START",
      from: "rcs:brand_agent",
      to: "rcs:+15550000002",
    });
  });

  it("does not post typing for Messaging Service SMS threads", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await adapter.startTyping(rcsThreadId);

    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends RCS typing from an rcs: thread sender without rcsSenderId", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });
    const threadId = "twilio:rcs%3Abrand_agent:%2B15550000002";

    await adapter.startTyping(threadId);

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      channel: "RCS",
      event: "START",
      from: "rcs:brand_agent",
      to: "rcs:+15550000002",
    });
  });

  it("does not post typing on a Messaging Service thread without inbound context", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      rcsSenderId: "brand_agent",
    });

    await adapter.startTyping(rcsThreadId);

    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not post RCS typing for phone-number SMS threads when rcsSenderId is set", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
      phoneNumber: "+15550000001",
      rcsSenderId: "brand_agent",
    });

    await adapter.startTyping(smsThreadId, undefined, {
      messageId: "SMinbound",
    });

    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not post typing for SMS threads", async () => {
    const fetch = mockFetch({ success: true });
    const adapter = createTwilioAdapter({
      accountSid: "AC123",
      authToken: "token",
      fetch,
    });

    await adapter.startTyping(smsThreadId);

    expect(fetch).not.toHaveBeenCalled();
  });
});

const threadIdAdapter = createTwilioAdapter();

threadIdContract<TwilioThreadId>({
  name: "twilio",
  encode: (decoded) => threadIdAdapter.encodeThreadId(decoded),
  decode: (id) => threadIdAdapter.decodeThreadId(id),
  cases: [
    {
      // Plain SMS phone numbers: the leading `+` is URL-encoded to `%2B`.
      decoded: { recipient: "+15550000002", sender: "+15550000001" },
      encoded: "twilio:%2B15550000001:%2B15550000002",
    },
    {
      // Channel-addressed ids (e.g. WhatsApp) also encode the `:` as `%3A`.
      decoded: {
        recipient: "whatsapp:+15550000002",
        sender: "whatsapp:+15550000001",
      },
      encoded: "twilio:whatsapp%3A%2B15550000001:whatsapp%3A%2B15550000002",
    },
    {
      // Messaging-service senders (`MG…`) survive the round-trip untouched.
      decoded: { recipient: "+15550000002", sender: "MG123" },
      encoded: "twilio:MG123:%2B15550000002",
    },
  ],
});

const AUTH_TOKEN = "test-auth-token";
const TWILIO_WEBHOOK_URL = "https://example.com/twilio";

function signedFormRequest(fields: Record<string, string>): Request {
  const signatureBase =
    TWILIO_WEBHOOK_URL +
    Object.keys(fields)
      .sort()
      .map((name) => `${name}${fields[name]}`)
      .join("");
  const signature = createHmac("sha1", AUTH_TOKEN)
    .update(signatureBase)
    .digest("base64");
  return new Request(TWILIO_WEBHOOK_URL, {
    body: new URLSearchParams(fields),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": signature,
    },
    method: "POST",
  });
}

function formRequest(fields: Record<string, string>): Request {
  return new Request("https://example.com/twilio", {
    body: new URLSearchParams(fields),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
}

function mockFetch(body: unknown) {
  return vi.fn(
    async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      })
  );
}

// Content API calls answer the friendly_name lookup (GET, empty library) and
// the create (POST); everything else gets the message resource.
function mockRcsFetch(options: {
  contentSid?: string;
  messageResource: Record<string, unknown>;
}) {
  return vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
    if (String(url).includes("/v1/Content")) {
      return init?.method === "GET"
        ? Response.json({ contents: [], meta: {} })
        : Response.json({ sid: options.contentSid ?? "HX123" });
    }
    return Response.json(options.messageResource);
  });
}

function messageCalls(
  mocked: ReturnType<typeof vi.fn>
): [URL | RequestInfo, RequestInit | undefined][] {
  return mocked.mock.calls.filter((call) =>
    String(call[0]).includes("Messages.json")
  ) as [URL | RequestInfo, RequestInit | undefined][];
}
