import { env, secretEnv } from "../../env";
import type { CatalogAdapter } from "../../types";

export const googleReviews = {
  description:
    "Receive new and updated Google Business Profile reviews and manage public owner replies.",
  env: {
    config: ["fetch", "logger", "userName"],
    credentialModes: [
      {
        label: "Access token",
        vars: [
          secretEnv(
            "GOOGLE_REVIEWS_ACCESS_TOKEN",
            "Google OAuth access token."
          ),
        ],
      },
      {
        label: "OAuth refresh credentials",
        vars: [
          env("GOOGLE_REVIEWS_CLIENT_ID", "Google OAuth client ID."),
          secretEnv(
            "GOOGLE_REVIEWS_CLIENT_SECRET",
            "Google OAuth client secret."
          ),
          secretEnv(
            "GOOGLE_REVIEWS_REFRESH_TOKEN",
            "Google OAuth refresh token."
          ),
        ],
      },
    ],
    required: [
      env(
        "GOOGLE_REVIEWS_ACCOUNT_ID",
        "Numeric Google Business Profile account ID."
      ),
      env(
        "GOOGLE_REVIEWS_SUBSCRIPTION",
        "Full Pub/Sub subscription name (projects/PROJECT_ID/subscriptions/SUBSCRIPTION_ID)."
      ),
      env(
        "GOOGLE_REVIEWS_PUBSUB_AUDIENCE",
        "Expected audience of the Pub/Sub push token."
      ),
      env(
        "GOOGLE_REVIEWS_PUBSUB_SERVICE_ACCOUNT_EMAIL",
        "Email of the service account that authenticates Pub/Sub pushes."
      ),
    ],
  },
  factoryExport: "createGoogleReviewsAdapter",
  features: {
    postMessage: {
      status: "yes",
      label: "One plain-text owner reply per review",
    },
    messageReplies: { status: "partial", label: "Root review only" },
    editMessage: { status: "yes", label: "Owner reply only" },
    deleteMessage: { status: "yes", label: "Owner reply only" },
    streaming: { status: "partial", label: "Buffered" },
    messageUpdatedEvents: { status: "yes", label: "Review updates" },
    fetchMessages: { status: "yes", label: "Review and owner reply" },
    fetchSingleMessage: "yes",
    fetchThreadInfo: "yes",
  },
  group: "official",
  icon: "google-reviews",
  name: "Google Reviews",
  packageName: "@chat-adapter/google-reviews",
  peerDeps: ["jose", "zod"],
  readme:
    "https://github.com/vercel/chat/tree/main/packages/adapter-google-reviews",
  slug: "google-reviews",
  type: "platform",
} as const satisfies CatalogAdapter;
