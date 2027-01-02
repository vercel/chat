import { secretEnv } from "../../env";
import { adapterSource } from "../../source";
import type { CatalogAdapter } from "../../types";

export const postilon = {
  author: "Postilon",
  description:
    "Email adapter for Chat SDK built on Postilon. Receive email through signed webhooks and answer in the same conversation, with HTML cards, attachments, and scheduled messages.",
  env: {
    config: ["fromAddress", "fromName", "baseUrl", "logger"],
    required: [
      secretEnv("POSTILON_API_KEY", "Live Postilon API key with full access."),
      secretEnv(
        "POSTILON_WEBHOOK_SECRET",
        "Signing secret of the Postilon webhook."
      ),
    ],
  },
  factoryExport: "createPostilonAdapter",
  features: {
    postMessage: "yes",
    editMessage: "no",
    deleteMessage: "no",
    fileUploads: "yes",
    streaming: { status: "partial", label: "Buffered email" },
    scheduledMessages: { status: "yes", label: "Up to 30 days ahead" },
    cardFormat: { status: "yes", label: "HTML email" },
    buttons: "no",
    linkButtons: "yes",
    selectMenus: "no",
    tables: "yes",
    fields: "yes",
    imagesInCards: "yes",
    modals: "no",
    slashCommands: "no",
    mentions: "no",
    addReactions: "no",
    removeReactions: "no",
    typingIndicator: "no",
    messageUpdatedEvents: "no",
    messageDeletedEvents: "no",
    directMessages: "yes",
    ephemeralMessages: "no",
    userLookup: "no",
    customApiEndpoint: { status: "yes", label: "baseUrl" },
    fetchMessages: { status: "partial", label: "From the state adapter" },
    fetchSingleMessage: "no",
    fetchThreadInfo: "yes",
    fetchChannelMessages: "no",
    listThreads: "no",
    fetchChannelInfo: "no",
    postChannelMessage: "no",
  },
  group: "vendor-official",
  name: "Postilon",
  packageName: "@postilon/chat-sdk-adapter",
  peerDeps: [],
  ...adapterSource(
    "https://github.com/postilon/postilon-chat-sdk/tree/5abd91e80eaff5581daf19e6ab0b17bf91f20ade"
  ),
  slug: "postilon",
  type: "platform",
} as const satisfies CatalogAdapter;
