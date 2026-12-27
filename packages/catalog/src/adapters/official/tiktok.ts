import { env, secretEnv } from "../../env";
import type { CatalogAdapter } from "../../types";

export const tiktok = {
  description:
    "Read and reply to comments on your TikTok videos with the TikTok API for Business.",
  env: {
    config: ["userName"],
    required: [
      env("TIKTOK_BUSINESS_ID", "Authorized TikTok account's open_id."),
      secretEnv("TIKTOK_ACCESS_TOKEN", "TikTok Accounts API access token."),
      secretEnv("TIKTOK_APP_SECRET", "App secret for webhook verification."),
      env(
        "TIKTOK_UNIQUE_IDENTIFIER",
        "The account's unique_identifier on its own comments, used to prevent reply loops."
      ),
    ],
  },
  factoryExport: "createTikTokAdapter",
  features: {
    postMessage: { status: "yes", label: "Text replies to comments" },
    streaming: { status: "partial", label: "Buffered" },
    cardFormat: { status: "partial", label: "Plain text" },
    tables: { status: "partial", label: "ASCII" },
    fields: { status: "partial", label: "Plain text" },
    mentions: { status: "partial", label: "Text matching" },
    fetchMessages: { status: "yes", label: "Public comments and replies" },
    fetchThreadInfo: "yes",
  },
  group: "official",
  icon: "tiktok",
  name: "TikTok",
  packageName: "@chat-adapter/tiktok",
  peerDeps: ["json-with-bigint"],
  readme: "https://github.com/vercel/chat/tree/main/packages/adapter-tiktok",
  slug: "tiktok",
  type: "platform",
} as const satisfies CatalogAdapter;
