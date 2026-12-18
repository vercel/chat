import { secretEnv } from "../../env";
import type { CatalogAdapter } from "../../types";

export const zumpo = {
  author: "Zumpo",
  description:
    "Multi-platform messaging adapter for Chat SDK covering Instagram, Facebook Messenger, WhatsApp, Telegram, X/Twitter, Bluesky, Reddit, LinkedIn, and Threads through one Zumpo API key and webhook.",
  env: {
    config: [
      "userName",
      "baseUrl",
      "signatureFormat",
      "toleranceSeconds",
      "fetch",
      "onComment",
    ],
    notes:
      "apiKey and webhookSecret also accept a function instead of a string. The adapter calls apiKey before every outbound API request and webhookSecret on every webhook verification without caching the result.",
    required: [
      secretEnv(
        "ZUMPO_API_KEY",
        "Zumpo API key (sk_...) from API Keys in the Zumpo dashboard."
      ),
      secretEnv(
        "ZUMPO_WEBHOOK_SECRET",
        "HMAC-SHA256 signing secret (whsec_...) for inbound webhook verification."
      ),
    ],
  },
  factoryExport: "createZumpoAdapter",
  features: {
    postMessage: "yes",
    messageReplies: "yes",
    editMessage: { status: "partial", label: "Platform-dependent" },
    deleteMessage: { status: "partial", label: "Platform-dependent" },
    fileUploads: "no",
    streaming: "no",
    scheduledMessages: "no",
    cardFormat: "no",
    buttons: { status: "partial", label: "Reply markup and private replies" },
    linkButtons: {
      status: "partial",
      label: "Reply markup and private replies",
    },
    selectMenus: "no",
    tables: "no",
    fields: "no",
    imagesInCards: "no",
    modals: "no",
    slashCommands: "no",
    mentions: "no",
    addReactions: { status: "partial", label: "FB, IG, Telegram, WhatsApp" },
    removeReactions: { status: "partial", label: "FB, IG, Telegram, WhatsApp" },
    typingIndicator: { status: "partial", label: "FB, IG, Telegram, WhatsApp" },
    messageUpdatedEvents: "yes",
    messageDeletedEvents: "no",
    directMessages: "yes",
    ephemeralMessages: "no",
    userLookup: "no",
    customApiEndpoint: { status: "yes", label: "baseUrl" },
    fetchMessages: "yes",
    fetchSingleMessage: "no",
    fetchThreadInfo: "yes",
    fetchChannelMessages: "no",
    listThreads: "no",
    fetchChannelInfo: "no",
    postChannelMessage: "no",
  },
  group: "vendor-official",
  name: "Zumpo",
  packageName: "@zumpo/chat-sdk-adapter",
  peerDeps: [],
  readme: "https://github.com/Zumpo/chat-sdk-adapter/tree/v0.3.0",
  slug: "zumpo",
  type: "platform",
} as const satisfies CatalogAdapter;
