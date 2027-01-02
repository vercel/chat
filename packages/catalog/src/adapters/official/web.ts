import { adapterSource } from "../../source";
import type { CatalogAdapter } from "../../types";

export const web = {
  description:
    "Serve a browser chat UI from the same bot over the AI SDK or AG-UI stream protocol \u2014 works with AI SDK useChat, ai-elements, and TanStack AI.",
  env: {
    config: [
      "userName",
      "getUser",
      "protocol",
      "persistMessageHistory",
      "threadIdFor",
    ],
    notes:
      "The Web adapter delegates browser request authentication to the getUser config function.",
  },
  factoryExport: "createWebAdapter",
  features: {
    postMessage: "yes",
    editMessage: { status: "partial", label: "Cards only (in-request)" },
    deleteMessage: "no",
    fileUploads: "no",
    streaming: { status: "yes", label: "Native (SSE)" },
    scheduledMessages: "no",
    cardFormat: { status: "yes", label: "data-card (client-rendered)" },
    buttons: { status: "yes", label: "Client-rendered" },
    linkButtons: { status: "yes", label: "Client-rendered" },
    selectMenus: { status: "yes", label: "Client-rendered" },
    tables: { status: "yes", label: "GFM / data-card" },
    charts: { status: "yes", label: "Client-rendered" },
    fields: { status: "yes", label: "Client-rendered" },
    imagesInCards: { status: "yes", label: "Client-rendered" },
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
    customApiEndpoint: "yes",
    fetchMessages: { status: "partial", label: "State cache" },
    fetchThreadInfo: { status: "yes", label: "Synthesized" },
    fetchChannelMessages: { status: "partial", label: "State cache" },
    listThreads: "no",
    postChannelMessage: "no",
  },
  group: "official",
  icon: "web",
  name: "Web",
  packageName: "@chat-adapter/web",
  peerDeps: [],
  ...adapterSource(
    "https://github.com/vercel/chat/tree/main/packages/adapter-web"
  ),
  slug: "web",
  type: "platform",
} as const satisfies CatalogAdapter;
