import { env, secretEnv, urlEnv } from "../../env";
import { adapterSource } from "../../source";
import type { CatalogAdapter } from "../../types";

export const jira = {
  author: "Atlassian",
  description:
    "Answer mentions in Jira Cloud issue comments and follow replies. Each issue is a thread, and each project is a channel.",
  env: {
    config: ["processEdits", "logger"],
    notes: "Set one of JIRA_SITE, JIRA_CLOUD_ID, or JIRA_API_BASE_URL.",
    required: [
      env("JIRA_EMAIL", "Email address of the bot account."),
      secretEnv("JIRA_API_TOKEN", "API token for the bot account."),
      secretEnv("JIRA_WEBHOOK_SECRET", "Signing secret for the Jira webhook."),
    ],
    credentialModes: [
      {
        label: "Jira site",
        vars: [env("JIRA_SITE", "Jira Cloud subdomain, hostname, or URL.")],
      },
      {
        label: "Cloud ID",
        vars: [env("JIRA_CLOUD_ID", "Site ID to skip the startup lookup.")],
      },
      {
        label: "Custom API endpoint",
        vars: [urlEnv("JIRA_API_BASE_URL", "Base URL without /rest/api/3.")],
      },
    ],
    optional: [
      env("JIRA_BOT_NAME", "Bot name for text mentions.", {
        aliases: ["BOT_USERNAME"],
      }),
      env("JIRA_BOT_ACCOUNT_ID", "Expected Atlassian account ID of the bot."),
      env("JIRA_STREAMING", "Set to true or 1 to stream replies via edits."),
    ],
  },
  factoryExport: "createJiraAdapter",
  features: {
    postMessage: "yes",
    editMessage: { status: "yes", label: "Bot's own comments" },
    deleteMessage: { status: "yes", label: "Bot's own comments" },
    streaming: {
      status: "partial",
      label: "Buffered by default, opt-in edits",
    },
    cardFormat: { status: "yes", label: "Atlassian Document Format" },
    linkButtons: { status: "partial", label: "Text links" },
    tables: "yes",
    fields: "yes",
    imagesInCards: { status: "partial", label: "Links only" },
    mentions: "yes",
    messageUpdatedEvents: {
      status: "no",
      label: "New mentions via edits only",
    },
    customApiEndpoint: { status: "yes", label: "apiBaseUrl" },
    fetchMessages: "yes",
    fetchThreadInfo: "yes",
    listThreads: "yes",
    fetchChannelInfo: "yes",
  },
  group: "vendor-official",
  name: "Jira",
  packageName: "@atlassian/jira-chat-sdk-adapter",
  peerDeps: ["@chat-adapter/shared"],
  ...adapterSource(
    "https://github.com/atlassian/jira-chat-sdk-adapter/tree/e821c67eed123388596756a04efe236ceb6a40af"
  ),
  slug: "jira",
  type: "platform",
} as const satisfies CatalogAdapter;
