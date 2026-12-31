import { createGeistdocs } from "@vercel/geistdocs/next";
import type { NextConfig } from "next";

const withGeistdocs = createGeistdocs();

const config: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,

  async rewrites() {
    return [
      {
        source: "/sitemap.xml",
        destination: "https://crawled-sitemap.vercel.sh/chat-sdk.dev-.xml",
      },
    ];
  },

  async redirects() {
    return [
      {
        source: "/observability/integrations",
        destination: "/docs/observability/integrations",
        permanent: true,
      },
      {
        source: "/docs/ai/ai-sdk-tools",
        destination: "/docs/ai/tools",
        permanent: true,
      },
      {
        source: "/docs/ai/ai-sdk-tools.md",
        destination: "/docs/ai/tools.md",
        permanent: true,
      },
      {
        source: "/docs/ai/ai-sdk-tools.mdx",
        destination: "/docs/ai/tools.mdx",
        permanent: true,
      },
      {
        source: "/docs/ai/to-ai-messages",
        destination: "/docs/ai/messages",
        permanent: true,
      },
      {
        source: "/docs/ai/to-ai-messages.md",
        destination: "/docs/ai/messages.md",
        permanent: true,
      },
      {
        source: "/docs/ai/to-ai-messages.mdx",
        destination: "/docs/ai/messages.mdx",
        permanent: true,
      },
      {
        source: "/docs/tracing",
        destination: "/docs/observability/opentelemetry",
        permanent: true,
      },
      {
        source: "/docs/tracing.md",
        destination: "/docs/observability/opentelemetry.md",
        permanent: true,
      },
      {
        source: "/docs/tracing.mdx",
        destination: "/docs/observability/opentelemetry.mdx",
        permanent: true,
      },
      {
        source: "/docs/contributing",
        destination: "/docs/contributing/building",
        permanent: true,
      },
      {
        source: "/docs/slack-primitives",
        destination: "/adapters/official/slack#low-level-apis",
        permanent: true,
      },
      {
        source: "/docs/teams-primitives",
        destination: "/adapters/official/teams#low-level-apis",
        permanent: true,
      },
      {
        source: "/marketplace",
        destination: "/adapters",
        permanent: true,
      },
      {
        source: "/adapters/gchat",
        destination: "/adapters/official/gchat",
        permanent: true,
      },
      {
        source: "/adapters/official/google-chat/:path*",
        destination: "/adapters/official/gchat/:path*",
        permanent: true,
      },
      {
        source: "/:lang/adapters/official/google-chat/:path*",
        destination: "/:lang/adapters/official/gchat/:path*",
        permanent: true,
      },
      {
        source: "/adapters/community/matrix",
        destination: "/adapters/vendor-official/matrix",
        permanent: true,
      },
      {
        source: "/adapters/community/resend",
        destination: "/adapters/vendor-official/resend",
        permanent: true,
      },
      {
        source: "/adapters/community/zernio",
        destination: "/adapters/vendor-official/zernio",
        permanent: true,
      },
      {
        source: "/adapters/community/liveblocks",
        destination: "/adapters/vendor-official/liveblocks",
        permanent: true,
      },
      {
        source: "/adapters/community/sendblue",
        destination: "/adapters/vendor-official/sendblue",
        permanent: true,
      },
      {
        source: "/docs/adapters/:slug+",
        destination: "/adapters",
        permanent: true,
      },
      {
        source: "/docs/conversation-history",
        destination: "/docs/history",
        permanent: true,
      },
      {
        source: "/docs/state",
        destination: "/docs/state-adapters",
        permanent: true,
      },
      {
        source: "/docs/state/:slug+",
        destination: "/adapters",
        permanent: true,
      },
      {
        source: "/adapters/for/:slug*",
        destination: "/adapters",
        permanent: true,
      },
      {
        source:
          "/adapters/:slug((?!official$|community$|vendor-official$|official/.*|community/.*|vendor-official/.*).+)",
        destination: "/adapters",
        permanent: true,
      },
    ];
  },

  images: {
    formats: ["image/avif", "image/webp"],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "placehold.co",
      },
    ],
  },
};

export default withGeistdocs(config);
