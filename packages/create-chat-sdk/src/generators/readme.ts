import { frameworks } from "../frameworks.js";
import type { ProjectConfig } from "../types.js";
import { aiStarters } from "./ai.js";

const hasAdapter = (config: ProjectConfig, slug: string): boolean =>
  config.platformAdapters.some((adapter) => adapter.slug === slug);

const connectSection = (config: ProjectConfig): string => {
  if (config.useConnect !== true) {
    return "";
  }
  const connectAdapters = config.platformAdapters.flatMap((adapter) => {
    const connect = adapter.vercelConnect;
    return connect ? [{ adapter, connect }] : [];
  });
  const [first] = connectAdapters;
  if (!first) {
    return "";
  }
  const names = connectAdapters.map((entry) => entry.adapter.name).join(", ");
  const triggerNames = connectAdapters
    .filter((entry) => entry.connect.inbound !== "native")
    .map((entry) => entry.adapter.name)
    .join(", ");
  const nativeNames = connectAdapters
    .filter((entry) => entry.connect.inbound === "native")
    .map((entry) => entry.adapter.name)
    .join(", ");
  const exampleVar = first.connect.connectorEnvVar;
  const lines = [
    "## Authentication (Vercel Connect)",
    "",
    `This project uses [Vercel Connect](https://chat-sdk.dev/docs/vercel-connect) for outbound credentials for ${names}.`,
    "",
    "1. Create a connector for each provider in the [Vercel dashboard](https://vercel.com/d?to=%2F%5Bteam%5D%2F~%2Fconnect) and link it to this project.",
  ];
  let step = 2;
  if (triggerNames) {
    lines.push(
      `${step}. Enable Connect trigger forwarding for ${triggerNames} so inbound webhooks reach your deployment.`
    );
    step += 1;
  }
  if (nativeNames) {
    lines.push(
      `${step}. Configure native webhook subscriptions for ${nativeNames}; Connect supplies outbound credentials but does not forward those webhooks.`
    );
    step += 1;
  }
  lines.push(
    `${step}. Pull the runtime OIDC token for local development:`,
    "",
    "```bash",
    "vercel link",
    `vercel env pull ${frameworks[config.framework].env}`,
    "```",
    "",
    `${step + 1}. Set each connector UID (for example \`${exampleVar}\`) and any listed native webhook verification secrets in your environment.`,
    "",
    ""
  );
  if (triggerNames) {
    lines.splice(
      -2,
      0,
      "> Vercel Connect forwards inbound webhooks only to deployed URLs, so test trigger delivery against a Vercel deployment (such as a preview) rather than localhost.",
      ""
    );
  }
  if (hasAdapter(config, "linear")) {
    lines.splice(
      -2,
      0,
      'Agent sessions are recommended for Linear Connect bots. This project explicitly sets `mode: "agent-sessions"`. Enable **Agent session events** on the Linear app and use an app-actor installation. See the [Linear setup guide](https://chat-sdk.dev/adapters/official/linear).',
      ""
    );
  }
  return lines.join("\n");
};

const webhookSetupInstruction = (config: ProjectConfig): string => {
  if (
    config.ai &&
    config.platformAdapters.every((adapter) => adapter.slug === "web")
  ) {
    return "Send a message to `/api/chat` using the protocol below. Replace the demo authentication before exposing the server.";
  }
  const forwarded: string[] = [];
  const native: string[] = [];
  for (const adapter of config.platformAdapters) {
    const connect = config.useConnect ? adapter.vercelConnect : undefined;
    if (connect?.inbound === "connect-triggers") {
      forwarded.push(adapter.name);
    } else {
      native.push(adapter.name);
    }
  }
  if (forwarded.length === 0) {
    return "Expose your local server to the internet and configure platform webhook URLs.";
  }
  const deploy = `Deploy the app and configure Connect trigger destinations for ${forwarded.join(", ")}. Test forwarded webhooks against the deployment.`;
  return native.length > 0
    ? `${deploy} For ${native.join(", ")}, configure native webhook URLs; use a tunnel when testing those webhooks locally.`
    : deploy;
};

const webhookLines = (config: ProjectConfig): string[] => {
  const lines = config.platformAdapters.map(
    (adapter) => `- ${adapter.name}: \`/api/webhooks/${adapter.slug}\``
  );
  if (hasAdapter(config, "web")) {
    lines.push("- Web chat API: `/api/chat`");
  }
  if (hasAdapter(config, "discord")) {
    lines.push(
      "- Discord Gateway (cron): `/api/discord/gateway` - keeps the Gateway connection alive so message and reaction events reach the bot. Scheduled in `vercel.json`, authenticated with `CRON_SECRET`, and requires Vercel Pro or Enterprise."
    );
  }
  return lines.length > 0 ? lines : ["- No platform webhooks selected yet."];
};

const vercelResources = `## Build with Chat SDK and Vercel

Search the [Vercel docs](https://vercel.com/docs/cli/docs) and [Knowledge Base](https://vercel.com/docs/cli/kb) from your terminal for guides and examples on building with Chat SDK on Vercel. No login or Vercel project required.

\`\`\`bash
npx vercel@latest docs search "Chat SDK"
npx vercel@latest kb search "Chat SDK"
\`\`\`

You can also use [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/getting-started) to access models from multiple providers with a single API key. Your Chat SDK agent can run locally or on any hosting provider. You don't need a Vercel project, website, or deployment to get started. Just [create an API key](https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys) with your Vercel account.`;

/**
 * Generate the scaffolded project README.
 *
 * @param config - Resolved project configuration.
 * @returns Markdown README contents.
 */
export function generateReadme(config: ProjectConfig): string {
  const spec = frameworks[config.framework];
  const structure = [
    `${spec.bot}    Bot configuration and handlers`,
    `${spec.webhook}    Webhook endpoint for platform adapters`,
  ];
  let runtime = "";
  if (config.framework === "hono") {
    structure.unshift(
      `${spec.config}    Hono app and route registration`,
      "src/server.ts    Standalone HTTP server"
    );
    runtime =
      "This Hono app requires Node.js 22.18.0 or later. The server listens on port `3000` by default. Set `PORT` to change it.\n\nIf your adapter verifies the full webhook URL behind a tunnel or reverse proxy, set `PUBLIC_URL` to the public origin, for example `https://bot.example.com`. Otherwise, Hono uses the incoming request URL.\n\n";
  }
  if (config.framework === "express") {
    structure.unshift(
      `${spec.config}    Express app and route registration`,
      "src/server.ts    Standalone HTTP server",
      "src/webhook.ts    Webhook request and response conversion"
    );
    runtime = [
      "This Express app requires Node.js 22.18.0 or later. The server listens on port `3000` by default. Set `PORT` to change it.",
      "",
      "If your adapter verifies the full webhook URL, set `PUBLIC_URL` to the public origin without the webhook path, for example `https://bot.example.com`. Without `PUBLIC_URL`, the app uses `VERCEL_PROJECT_PRODUCTION_URL` in production and falls back to `VERCEL_URL`, then localhost on the configured port.",
      "",
      "",
    ].join("\n");
  }
  if (hasAdapter(config, "web")) {
    structure.push(
      `${spec.web}    Web chat endpoint`,
      `${spec.auth}    Replace with your authentication logic`
    );
  }
  if (hasAdapter(config, "discord")) {
    structure.push(`${spec.discord}    Discord Gateway listener`);
  }
  const ai = config.ai
    ? [
        "## AI replies",
        "",
        `This bot streams replies with ${aiStarters[config.ai].name} through [Vercel AI Gateway](https://vercel.com/docs/ai-gateway). Set \`AI_GATEWAY_API_KEY\` in \`${spec.env}\` or use Vercel OIDC.`,
        "",
        `Ask "What time is it in UTC?" to try the \`getCurrentTime\` tool. Edit the model, instructions, and tools in \`${spec.bot}\`.`,
        ...(config.githubTools
          ? [
              "",
              'Mention the bot on a GitHub pull request and ask "Which files changed?" [GitHub Tools](https://ai-sdk.dev/resources/tools/github-tools) uses the adapter credentials to read issues, pull requests, and changed files in that repository. Grant read access to issues and pull requests. The tools are unavailable on other platforms and custom GitHub API hosts.',
            ]
          : []),
        ...(hasAdapter(config, "web")
          ? [
              "",
              `Use the ${config.ai === "tanstack" ? "AG-UI" : "AI SDK UI message stream"} protocol at \`/api/chat\`. Replace the demo user in \`${spec.auth}\` with real authentication before deployment.`,
            ]
          : []),
        "",
        "",
      ].join("\n")
    : "";
  const connect = connectSection(config);
  const setup = connect
    ? "Follow the Vercel Connect instructions below and fill in any remaining values from `.env.example`."
    : `Copy the example environment file and fill in your credentials:\n\n\`\`\`bash\ncp .env.example ${spec.env}\n\`\`\``;
  return `# ${config.name}\n\n${config.description || "A chat bot built with Chat SDK."}\n\n## Getting Started\n\n${runtime}1. ${setup}\n\n2. Start the dev server:\n\n\`\`\`bash\n${config.packageManager} run dev\n\`\`\`\n\n3. ${webhookSetupInstruction(config)}\n\n${vercelResources}\n\n${ai}${connect}## Endpoints\n\n${webhookLines(config).join("\n")}\n\n## Project Structure\n\n\`\`\`\n${structure.join("\n")}\n.env.example    Required environment variables\n\`\`\`\n\n## Scripts\n\n| Command | Description |\n| --- | --- |\n| \`${config.packageManager} run dev\` | Start the development server |\n| \`${config.packageManager} run build\` | Create a production build |\n| \`${config.packageManager} run start\` | Start the production server |\n| \`${config.packageManager} run typecheck\` | Type-check the project |\n\n## Learn More\n\n- [Chat SDK Documentation](https://chat-sdk.dev/docs)\n- [Adapter Setup Guides](https://chat-sdk.dev/adapters)\n- [GitHub Repository](https://github.com/vercel/chat)\n`;
}
