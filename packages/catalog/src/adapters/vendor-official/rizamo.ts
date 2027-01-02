import { secretEnv, urlEnv } from "../../env";
import { adapterSource } from "../../source";
import type { CatalogAdapter } from "../../types";

export const rizamo = {
  author: "Rizamo",
  description:
    "Comments on Instagram, Facebook, TikTok, Threads, LinkedIn, YouTube, and Bluesky, private messages on Instagram, Facebook, and Bluesky, and Google Business Profile reviews, for the accounts connected to Rizamo.",
  env: {
    config: ["client", "userName", "onEvent"],
    notes:
      "apiKey and webhookSecret also accept a function instead of a string. The adapter calls it again on every request, so a rotated key or secret needs no restart.",
    optional: [
      urlEnv(
        "RIZAMO_BASE_URL",
        "API base URL. Defaults to https://api.rizamo.com/v1."
      ),
    ],
    required: [
      secretEnv(
        "RIZAMO_API_KEY",
        "Rizamo API key with the inbox:read and inbox:write scopes, from Developers in Rizamo."
      ),
      secretEnv(
        "RIZAMO_WEBHOOK_SECRET",
        "Signing secret of the Rizamo webhook endpoint that delivers to the bot (whsec_…)."
      ),
    ],
  },
  factoryExport: "createRizamoAdapter",
  features: {
    postMessage: "yes",
    messageReplies: "no",
    editMessage: { status: "partial", label: "Review replies" },
    deleteMessage: { status: "partial", label: "Comments, review replies" },
    fileUploads: "no",
    streaming: { status: "partial", label: "Buffered" },
    scheduledMessages: "no",
    cardFormat: { status: "partial", label: "Plain-text fallback" },
    buttons: "no",
    linkButtons: { status: "partial", label: "As links in text" },
    selectMenus: "no",
    tables: "no",
    charts: "no",
    fields: "no",
    imagesInCards: "no",
    modals: "no",
    slashCommands: "no",
    mentions: { status: "partial", label: "Every comment and review" },
    addReactions: {
      status: "partial",
      label: "Like, Facebook and LinkedIn Pages",
    },
    removeReactions: {
      status: "partial",
      label: "Like, Facebook and LinkedIn Pages",
    },
    typingIndicator: "no",
    markAsRead: "yes",
    messageUpdatedEvents: { status: "partial", label: "Edited reviews" },
    messageDeletedEvents: "no",
    directMessages: {
      status: "partial",
      label: "Instagram, Facebook, Bluesky",
    },
    ephemeralMessages: "no",
    userLookup: "no",
    parentSubject: { status: "partial", label: "The post, for comments" },
    nativeClient: { status: "yes", label: "rizamo SDK" },
    customApiEndpoint: { status: "yes", label: "baseUrl" },
    fetchMessages: "yes",
    fetchSingleMessage: "yes",
    fetchThreadInfo: "yes",
    fetchChannelMessages: "no",
    listThreads: "no",
    fetchChannelInfo: "yes",
    postChannelMessage: "no",
  },
  group: "vendor-official",
  name: "Rizamo",
  packageName: "@rizamo/chat-sdk-adapter",
  peerDeps: [],
  ...adapterSource(
    "https://github.com/rizamohq/rizamo-chat-sdk-adapter/tree/61bb65a01888e821c5cd01d43ea6b3c196f8ea32"
  ),
  slug: "rizamo",
  type: "platform",
} as const satisfies CatalogAdapter;
