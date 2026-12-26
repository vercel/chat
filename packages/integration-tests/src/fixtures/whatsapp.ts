import { createMemoryState } from "@chat-adapter/state-memory";
import { mockLogger } from "@chat-adapter/tests";
import { createWhatsAppAdapter } from "@chat-adapter/whatsapp";
import { Chat } from "chat";
import { createWaitUntilTracker } from "../test-scenarios";
import {
  createWhatsAppWebhookRequest,
  WHATSAPP_ACCESS_TOKEN,
  WHATSAPP_APP_SECRET,
  WHATSAPP_VERIFY_TOKEN,
} from "../whatsapp-utils";

export async function deliverWhatsApp(body: unknown) {
  const handlers: {
    name: string;
    id?: string;
    status?: string;
    phoneNumberId?: string;
  }[] = [];
  const whatsapp = createWhatsAppAdapter({
    logger: mockLogger,
    accessToken: WHATSAPP_ACCESS_TOKEN,
    appSecret: WHATSAPP_APP_SECRET,
    verifyToken: WHATSAPP_VERIFY_TOKEN,
    // Distinct from the receipt so a config fallback cannot pass.
    phoneNumberId: "987654321",
    onStatus: (status, context) => {
      handlers.push({
        name: "onStatus",
        id: status.id,
        status: status.status,
        phoneNumberId: context.phoneNumberId,
      });
    },
  });
  const chat = new Chat({
    adapters: { whatsapp },
    state: createMemoryState(),
    userName: "testbot",
    logger: "error",
  });
  chat.onDirectMessage(() => {
    handlers.push({ name: "onDirectMessage" });
  });
  chat.onAction(() => {
    handlers.push({ name: "onAction" });
  });
  chat.onReaction(() => {
    handlers.push({ name: "onReaction" });
  });
  const tracker = createWaitUntilTracker();
  try {
    const { status } = await chat.webhooks.whatsapp(
      createWhatsAppWebhookRequest(body),
      { waitUntil: tracker.waitUntil, propagateHandlerErrors: true }
    );
    await tracker.waitForAll();
    return { response: { status }, handlers };
  } finally {
    await chat.shutdown();
  }
}
