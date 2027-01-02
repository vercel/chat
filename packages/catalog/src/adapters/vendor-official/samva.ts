import { env, secretEnv } from "../../env";
import { adapterSource } from "../../source";
import type { CatalogAdapter } from "../../types";

export const samva = {
  author: "Samva",
  description:
    "Receive email and WhatsApp messages through signed Samva mailbox webhooks. Replies follow the mailbox's approval rules.",
  env: {
    config: ["userName", "includeAutomatedEmail"],
    notes:
      "Pass these values to createSamvaAdapter. The adapter doesn't read them automatically.",
    required: [
      secretEnv("SAMVA_API_KEY", "Mailbox-scoped Samva API key."),
      env("SAMVA_MAILBOX_ID", "ID of the mailbox that receives messages."),
      secretEnv(
        "SAMVA_WEBHOOK_SECRET",
        "Signing secret for the mailbox webhook."
      ),
    ],
  },
  factoryExport: "createSamvaAdapter",
  features: {
    postMessage: "yes",
    streaming: { status: "partial", label: "Buffered until complete" },
    cardFormat: { status: "partial", label: "Fallback text" },
    mentions: {
      status: "partial",
      label: "Inbound messages count as mentions",
    },
    directMessages: { status: "yes", label: "WhatsApp" },
    fetchMessages: "yes",
    fetchThreadInfo: "yes",
  },
  group: "vendor-official",
  name: "Samva",
  packageName: "@samva/chat-adapter",
  peerDeps: ["samva"],
  ...adapterSource(
    "https://github.com/SamvaHQ/samva/tree/4fdb7934976899a3ee2b81ed3d21cfb35543dc53/packages/chat-adapter"
  ),
  slug: "samva",
  type: "platform",
} as const satisfies CatalogAdapter;
