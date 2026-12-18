import { env, secretEnv, urlEnv } from "../../env";
import type { CatalogAdapter } from "../../types";

export const mycrmsim = {
  author: "myCRMSIM",
  description:
    "myCRMSIM adapter for Chat SDK to send and receive iMessage, SMS, WhatsApp, and RCS from your bot.",
  env: {
    optional: [
      secretEnv(
        "MYCRMSIM_WEBHOOK_SECRET",
        "Value your inbound webhook sends in the custom header; requests without it get 401."
      ),
      env(
        "MYCRMSIM_WEBHOOK_HEADER",
        "Custom header name carrying the webhook secret (default x-webhook-key)."
      ),
      urlEnv(
        "MYCRMSIM_BASE_URL",
        "myCRMSIM API host (default https://backend.mysmsgateway.app)."
      ),
    ],
    required: [
      secretEnv(
        "MYCRMSIM_API_KEY",
        "Workspace (Custom Location) API key from Developers → API Keys."
      ),
      env(
        "MYCRMSIM_LOCATION_ID",
        "Workspace location id from its Setup Guide."
      ),
      env("MYCRMSIM_USER_ID", "Your myCRMSIM user id from the Setup Guide."),
    ],
  },
  factoryExport: "createMyCrmSimAdapter",
  features: {
    postMessage: "yes",
    editMessage: { status: "partial", label: "iMessage Advanced Mode" },
    deleteMessage: {
      status: "partial",
      label: "Unsend, iMessage Advanced Mode",
    },
    fileUploads: { status: "partial", label: "1 attachment per message" },
    streaming: "no",
    scheduledMessages: "no",
    cardFormat: "no",
    buttons: "no",
    linkButtons: "no",
    selectMenus: "no",
    tables: "no",
    fields: "no",
    imagesInCards: "no",
    modals: "no",
    slashCommands: "no",
    mentions: "no",
    addReactions: { status: "yes", label: "Tapbacks" },
    removeReactions: "no",
    typingIndicator: "no",
    messageUpdatedEvents: "no",
    messageDeletedEvents: "no",
    directMessages: "yes",
    ephemeralMessages: "no",
    userLookup: { status: "yes", label: "checkIMessage" },
    customApiEndpoint: { status: "yes", label: "baseUrl" },
    fetchMessages: "no",
    fetchSingleMessage: "no",
    fetchThreadInfo: "yes",
    fetchChannelMessages: "no",
    listThreads: "no",
    fetchChannelInfo: "no",
    postChannelMessage: "no",
  },
  group: "vendor-official",
  name: "myCRMSIM",
  packageName: "chat-adapter-mycrmsim",
  peerDeps: [],
  readme: "https://github.com/myCRMSIM/chat-adapter-mycrmsim/tree/v0.2.1",
  slug: "mycrmsim",
  type: "platform",
} as const satisfies CatalogAdapter;
