import {
  createDiscordAdapter,
  type DiscordAdapter,
} from "@chat-adapter/discord";
import {
  createGoogleChatAdapter,
  type GoogleChatAdapter,
} from "@chat-adapter/gchat";
import { createGitHubAdapter, type GitHubAdapter } from "@chat-adapter/github";
import {
  createInstagramAdapter,
  type InstagramAdapter,
} from "@chat-adapter/instagram";
import { createLinearAdapter, type LinearAdapter } from "@chat-adapter/linear";
import {
  createMessengerAdapter,
  type MessengerAdapter,
} from "@chat-adapter/messenger";
import { createNotionAdapter, type NotionAdapter } from "@chat-adapter/notion";
import {
  createSlackAdapter,
  type SlackAdapter,
  type SlackAdapterConfig,
} from "@chat-adapter/slack";
import { createTeamsAdapter, type TeamsAdapter } from "@chat-adapter/teams";
import {
  createTelegramAdapter,
  type TelegramAdapter,
} from "@chat-adapter/telegram";
import { createWebAdapter, type WebAdapter } from "@chat-adapter/web";
import {
  createWhatsAppAdapter,
  type WhatsAppAdapter,
} from "@chat-adapter/whatsapp";
import {
  connectGitHubAdapter,
  connectLinearAdapter,
  connectSlackAdapter,
} from "@vercel/connect/chat";
import { ConsoleLogger } from "chat";
import { logger } from "./logging";

export interface Adapters {
  discord?: DiscordAdapter;
  gchat?: GoogleChatAdapter;
  github?: GitHubAdapter;
  instagram?: InstagramAdapter;
  linear?: LinearAdapter;
  messenger?: MessengerAdapter;
  notion?: NotionAdapter;
  slack?: SlackAdapter;
  teams?: TeamsAdapter;
  telegram?: TelegramAdapter;
  web?: WebAdapter;
  whatsapp?: WhatsAppAdapter;
}

// Slack agent experience (optional) — requires the Agents feature and the
// assistant:write scope plus the matching events in slack-manifest.yml.
// Suggested prompts are pinned automatically when an assistant/agent thread
// opens; the resolver tailors them to the user's active view (agent_view
// folds what the user is looking at into the event as `entities`).
// `loadingMessages` rotate only in legacy assistant_view; agent_view uses
// Slack's standard Agent Sessions working state and native stop button.
// Set SLACK_AGENT_VIEW=true when your manifest uses `agent_view`.
// Set SLACK_NATIVE_STREAMING=false to compare Slack's native streaming API
// (chat.startStream/appendStream/stopStream, the default) against the
// post-and-edit fallback (chat.update deltas).
const SLACK_AGENT_OPTIONS: Pick<
  SlackAdapterConfig,
  | "agentView"
  | "code"
  | "feedbackButtons"
  | "loadingMessages"
  | "nativeStreaming"
  | "suggestedPrompts"
> = {
  agentView: process.env.SLACK_AGENT_VIEW === "true",
  code: true,
  // Thumbs up/down on every streamed reply; clicks dispatch to
  // bot.onAction("ai_feedback") — see bot.tsx.
  feedbackButtons: { actionId: "ai_feedback" },
  nativeStreaming: process.env.SLACK_NATIVE_STREAMING !== "false",
  loadingMessages: [
    "Thinking...",
    "Consulting the Chat SDK docs...",
    "Almost there...",
  ],
  suggestedPrompts: ({ entities }) => ({
    title: "Welcome! What can I do for you?",
    prompts: [
      entities?.some((entity) => entity.kind === "channel")
        ? {
            title: "Summarize this channel",
            message: "Summarize the channel I'm currently viewing",
          }
        : {
            title: "Catch me up",
            message: "What can you help me with?",
          },
      { title: "Draft a message", message: "Help me draft a message" },
      { title: "Explain Chat SDK", message: "What is the Chat SDK?" },
    ],
  }),
};

/**
 * Build type-safe adapters based on available environment variables.
 * Adapters are only created if their required env vars are present.
 *
 * Factory functions auto-detect env vars, so only app-specific overrides
 * (like userName and appType) need to be provided explicitly.
 */
export function buildAdapters(): Adapters {
  const adapters: Adapters = {};

  // Discord adapter (optional) - env vars: DISCORD_BOT_TOKEN, DISCORD_PUBLIC_KEY, DISCORD_APPLICATION_ID
  if (process.env.DISCORD_BOT_TOKEN) {
    adapters.discord = createDiscordAdapter({
      userName: "Chat SDK Bot",
      logger: logger.child("discord"),
    });
  }

  // Messenger adapter (optional) - env vars: FACEBOOK_APP_SECRET, FACEBOOK_PAGE_ACCESS_TOKEN, FACEBOOK_VERIFY_TOKEN
  if (
    process.env.FACEBOOK_APP_SECRET &&
    process.env.FACEBOOK_PAGE_ACCESS_TOKEN &&
    process.env.FACEBOOK_VERIFY_TOKEN
  ) {
    try {
      adapters.messenger = createMessengerAdapter({
        userName: "Chat SDK Bot",
        logger: logger.child("messenger"),
      });
    } catch {
      logger.warn("Failed to create messenger adapter");
    }
  }

  // Instagram adapter (optional) - env vars: INSTAGRAM_ACCESS_TOKEN,
  // INSTAGRAM_ACCOUNT_ID, INSTAGRAM_APP_SECRET, INSTAGRAM_VERIFY_TOKEN
  if (
    process.env.INSTAGRAM_ACCESS_TOKEN &&
    process.env.INSTAGRAM_ACCOUNT_ID &&
    process.env.INSTAGRAM_APP_SECRET &&
    process.env.INSTAGRAM_VERIFY_TOKEN
  ) {
    try {
      adapters.instagram = createInstagramAdapter({
        userName: "Chat SDK Bot",
        logger: logger.child("instagram"),
      });
    } catch {
      logger.warn("Failed to create instagram adapter");
    }
  }

  // Slack adapter (optional) - Vercel Connect.
  // env vars: SLACK_CONNECTOR (the connector UID, e.g. "slack/acme-slack") plus
  // VERCEL_OIDC_TOKEN (run `vercel env pull`). connectSlackAdapter() resolves a
  // short-lived bot token from Vercel Connect at runtime and verifies
  // Connect-forwarded webhooks via the Vercel OIDC token, so there's no
  // SLACK_BOT_TOKEN or SLACK_SIGNING_SECRET to store.
  if (process.env.SLACK_CONNECTOR) {
    adapters.slack = createSlackAdapter({
      userName: "Chat SDK Bot",
      logger: logger.child("slack"),
      ...SLACK_AGENT_OPTIONS,
      ...connectSlackAdapter(process.env.SLACK_CONNECTOR),
    });
  } else if (process.env.SLACK_BOT_TOKEN) {
    // Slack adapter (optional) - plain bot token.
    // env vars: SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET (auto-detected by the
    // factory since only non-auth fields are passed here).
    adapters.slack = createSlackAdapter({
      userName: "Chat SDK Bot",
      logger: logger.child("slack"),
      ...SLACK_AGENT_OPTIONS,
    });
  }

  // Teams adapter (optional) - env vars: TEAMS_APP_ID, TEAMS_APP_PASSWORD
  if (process.env.TEAMS_APP_ID) {
    adapters.teams = createTeamsAdapter({
      appType: "SingleTenant",
      userName: "Chat SDK Demo",
      logger: logger.child("teams"),
    });
  }

  // Google Chat adapter (optional) - env vars: GOOGLE_CHAT_CREDENTIALS or GOOGLE_CHAT_USE_ADC
  if (
    process.env.GOOGLE_CHAT_CREDENTIALS ||
    process.env.GOOGLE_CHAT_USE_ADC === "true"
  ) {
    try {
      adapters.gchat = createGoogleChatAdapter({
        userName: "Chat SDK Demo",
        logger: logger.child("gchat"),
      });
    } catch {
      logger.warn(
        "Failed to create gchat adapter (check GOOGLE_CHAT_CREDENTIALS or GOOGLE_CHAT_USE_ADC)"
      );
    }
  }

  // GitHub adapter (optional) - Vercel Connect.
  // env vars: GITHUB_CONNECTOR (the connector UID, e.g. "github/acme-github")
  // plus VERCEL_OIDC_TOKEN (run `vercel env pull`). connectGitHubAdapter()
  // resolves a short-lived installation token from Vercel Connect at runtime
  // (skipping the GitHub App JWT exchange) and verifies Connect-forwarded
  // webhooks via the Vercel OIDC token instead of a webhook secret.
  if (process.env.GITHUB_CONNECTOR) {
    try {
      adapters.github = createGitHubAdapter({
        logger: logger.child("github"),
        userName: "chat-sdk-bot",
        // In Connect mode the adapter can't auto-detect its own bot user id
        // (the /app lookup needs an App JWT), so set GITHUB_BOT_USER_ID — the
        // adapter auto-detects it — to skip self-authored comments and avoid
        // reply loops across function instances.
        ...connectGitHubAdapter(process.env.GITHUB_CONNECTOR),
      });
    } catch {
      logger.warn(
        "Failed to create github adapter (check GITHUB_CONNECTOR and VERCEL_OIDC_TOKEN)"
      );
    }
  }

  // Linear adapter (optional) - Vercel Connect.
  // env vars: LINEAR_CONNECTOR (the connector UID, e.g. "linear/acme-linear")
  // plus VERCEL_OIDC_TOKEN (run `vercel env pull`). connectLinearAdapter()
  // resolves a short-lived access token from Vercel Connect at runtime and
  // verifies Connect-forwarded webhooks via the Vercel OIDC token instead of a
  // webhook secret. Set LINEAR_MODE=agent-sessions for app-actor installs.
  if (process.env.LINEAR_CONNECTOR) {
    try {
      adapters.linear = createLinearAdapter({
        logger: logger.child("linear"),
        mode:
          process.env.LINEAR_MODE === "agent-sessions"
            ? "agent-sessions"
            : "comments",
        ...connectLinearAdapter(process.env.LINEAR_CONNECTOR),
      });
    } catch {
      logger.warn(
        "Failed to create linear adapter (check LINEAR_CONNECTOR and VERCEL_OIDC_TOKEN)"
      );
    }
  }

  // Notion adapter (optional) - env vars: NOTION_TOKEN, NOTION_VERIFICATION_TOKEN
  // Optional: NOTION_MENTION_MODE, NOTION_KEYWORDS, NOTION_BOT_USERNAME, NOTION_VERSION
  // Setup: https://app.notion.com/developers/connections → Access token connection,
  // enable Read/Insert comments, Content access for target pages, Webhooks → Comment
  // events at https://<ngrok>/api/webhooks/notion. In local development, paste the logged token into
  // Notion Verify + NOTION_VERIFICATION_TOKEN, then restart. For easy local testing
  // without @-mentions, set NOTION_MENTION_MODE=all-comments.
  if (process.env.NOTION_TOKEN) {
    try {
      adapters.notion = createNotionAdapter({
        // Keep the one-time local verification flow out of structured logs.
        logger:
          process.env.NODE_ENV === "development" &&
          !process.env.NOTION_VERIFICATION_TOKEN
            ? new ConsoleLogger("warn").child("notion")
            : logger.child("notion"),
      });
    } catch {
      logger.warn("Failed to create notion adapter");
    }
  }

  // Telegram adapter (optional) - env vars: TELEGRAM_BOT_TOKEN
  if (process.env.TELEGRAM_BOT_TOKEN) {
    adapters.telegram = createTelegramAdapter({
      logger: logger.child("telegram"),
    });
  }

  // WhatsApp adapter (optional) - env vars: WHATSAPP_ACCESS_TOKEN, WHATSAPP_APP_SECRET, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_VERIFY_TOKEN
  if (
    process.env.WHATSAPP_ACCESS_TOKEN &&
    process.env.WHATSAPP_PHONE_NUMBER_ID
  ) {
    try {
      adapters.whatsapp = createWhatsAppAdapter({
        logger: logger.child("whatsapp"),
      });
    } catch {
      logger.warn("Failed to create whatsapp adapter");
    }
  }

  // Web adapter — always available, no env vars required.
  // Demo uses a fixed user id; replace `getUser` with your real auth
  // (NextAuth, Clerk, signed cookie, etc.) in production.
  adapters.web = createWebAdapter({
    userName: "Chat SDK Bot",
    logger: logger.child("web"),
    getUser: () => ({ id: "demo", name: "Demo User" }),
  });

  return adapters;
}
