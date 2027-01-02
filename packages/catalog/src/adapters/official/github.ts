import { env, secretEnv, urlEnv } from "../../env";
import { adapterSource } from "../../source";
import type { CatalogAdapter } from "../../types";

const botUserId = env(
  "GITHUB_BOT_USER_ID",
  "Numeric bot user ID for self-message detection; recommended on serverless and with Vercel Connect to prevent reply loops."
);

export const github = {
  description:
    "Build bots that respond to new issues and comments on issues and pull requests.",
  env: {
    credentialModes: [
      {
        label: "Personal access token",
        vars: [secretEnv("GITHUB_TOKEN", "Personal access token.")],
      },
      {
        label: "GitHub App",
        vars: [
          env("GITHUB_APP_ID", "GitHub App ID."),
          secretEnv("GITHUB_PRIVATE_KEY", "GitHub App private key."),
        ],
      },
    ],
    optional: [
      env(
        "GITHUB_INSTALLATION_ID",
        "Installation ID for single-installation app deployments."
      ),
      env("GITHUB_BOT_USERNAME", "Bot username for mention detection."),
      botUserId,
      urlEnv("GITHUB_API_URL", "Override the GitHub API base URL."),
    ],
    required: [secretEnv("GITHUB_WEBHOOK_SECRET", "Webhook signing secret.")],
  },
  factoryExport: "createGitHubAdapter",
  features: {
    postMessage: "yes",
    editMessage: "yes",
    deleteMessage: "yes",
    fileUploads: "no",
    streaming: { status: "partial", label: "Buffered" },
    scheduledMessages: "no",
    cardFormat: { status: "yes", label: "GFM Markdown" },
    buttons: "no",
    linkButtons: { status: "partial", label: "Markdown links" },
    selectMenus: "no",
    tables: { status: "yes", label: "GFM" },
    fields: "yes",
    imagesInCards: "yes",
    modals: "no",
    slashCommands: "no",
    mentions: "yes",
    addReactions: "yes",
    removeReactions: { status: "partial" },
    typingIndicator: "no",
    messageUpdatedEvents: { status: "partial", label: "Comments only" },
    messageDeletedEvents: { status: "partial", label: "Comments only" },
    directMessages: "no",
    ephemeralMessages: "no",
    userLookup: "yes",
    parentSubject: "yes",
    nativeClient: "yes",
    customApiEndpoint: "yes",
    fetchMessages: "yes",
    fetchSingleMessage: "yes",
    fetchThreadInfo: "yes",
    fetchChannelMessages: "yes",
    listThreads: "yes",
    fetchChannelInfo: "yes",
    postChannelMessage: "no",
  },
  group: "official",
  icon: "github",
  name: "GitHub",
  packageName: "@chat-adapter/github",
  peerDeps: ["@octokit/auth-app", "@octokit/rest"],
  ...adapterSource(
    "https://github.com/vercel/chat/tree/main/packages/adapter-github"
  ),
  slug: "github",
  type: "platform",
  vercelConnect: {
    connectorEnvVar: "GITHUB_CONNECTOR",
    extraEnv: [botUserId],
    helper: "connectGitHubAdapter",
    inbound: "connect-triggers",
    outboundFields: ["installationToken"],
  },
} as const satisfies CatalogAdapter;
