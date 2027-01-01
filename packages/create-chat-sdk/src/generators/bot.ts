import type { CatalogAdapter, VercelConnectSpec } from "@chat-adapter/catalog";
import {
  CONNECT_CHAT_IMPORT,
  getCliScaffoldSpec,
  type ScaffoldInvocation,
  type ScaffoldProperty,
} from "../catalog/index.js";
import type { AiProvider, ProjectConfig } from "../types.js";
import { aiStarters, bufferedAdapters, generateAiHandlers } from "./ai.js";

const INDENT = "  ";

const quote = (value: string): string => JSON.stringify(value);

const renderValue = (
  value:
    | { kind: "env"; name: string; fallback: string }
    | { kind: "literal"; code: string }
    | { kind: "placeholder"; code: string; comment?: string }
): string => {
  if (value.kind === "env") {
    return `process.env.${value.name} ?? ${value.fallback}`;
  }
  return value.code;
};

const renderObjectInvocation = (
  factoryExport: string,
  invocation: Extract<ScaffoldInvocation, { kind: "object" }>,
  leadingLines: readonly string[] = []
): string => {
  const lines = invocation.properties.flatMap((property) => {
    const rendered = `${INDENT.repeat(3)}${property.key}: ${renderValue(property.value)},`;
    if (property.value.kind === "placeholder" && property.value.comment) {
      return [
        `${INDENT.repeat(3)}// TODO: ${property.value.comment}`,
        rendered,
      ];
    }
    return [rendered];
  });

  return `${factoryExport}({\n${[...leadingLines, ...lines].join("\n")}\n${INDENT.repeat(2)}})`;
};

const renderFactoryCall = (
  adapter: CatalogAdapter,
  invocation: ScaffoldInvocation,
  ai?: AiProvider
): string => {
  if (invocation.kind === "zero-arg") {
    return `${adapter.factoryExport}()`;
  }
  if (invocation.kind === "empty-object") {
    return `${adapter.factoryExport}({})`;
  }
  if (invocation.kind === "web-server") {
    const protocol =
      ai === "tanstack" ? `${INDENT.repeat(3)}protocol: "ag-ui",\n` : "";
    return `${adapter.factoryExport}({\n${protocol}${INDENT.repeat(3)}userName: process.env.BOT_USERNAME ?? ${quote(adapter.name)},\n${INDENT.repeat(3)}getUser,\n${INDENT.repeat(2)}})`;
  }
  return renderObjectInvocation(adapter.factoryExport, invocation);
};

const renderConnectCall = (
  adapter: CatalogAdapter,
  connect: VercelConnectSpec,
  properties: readonly ScaffoldProperty[] = []
): string =>
  renderObjectInvocation(
    adapter.factoryExport,
    { kind: "object", properties },
    [
      `${INDENT.repeat(3)}...${connect.helper}(requireEnv(${quote(connect.connectorEnvVar)})),`,
    ]
  );

const REQUIRE_ENV_HELPER = `const requireEnv = (name: string): string => {\n${INDENT}const value = process.env[name];\n${INDENT}if (!value) {\n${INDENT.repeat(2)}throw new Error(\`Missing required environment variable: \${name}\`);\n${INDENT}}\n${INDENT}return value;\n};`;

const importLine = (adapter: CatalogAdapter): string =>
  `import { ${adapter.factoryExport} } from ${quote(adapter.importPath ?? adapter.packageName)};`;

function echoHandlers(usesWeb: boolean): string[] {
  const handlers = [
    "bot.onNewMention(async (thread, message) => {",
    `${INDENT}await thread.subscribe();`,
    `${INDENT}await thread.post(\`Hello, \${message.author.fullName}! I'm listening to this thread.\`);`,
    "});",
    "",
    "bot.onSubscribedMessage(async (thread, message) => {",
    `${INDENT}await thread.post(\`You said: \${message.text}\`);`,
    "});",
  ];

  if (usesWeb) {
    handlers.push(
      "",
      "bot.onDirectMessage(async (thread, message) => {",
      `${INDENT}await thread.post(\`You said: \${message.text}\`);`,
      "});"
    );
  }

  return handlers;
}

/**
 * Generate the contents of the bot module.
 *
 * @param config - Resolved project configuration.
 * @returns TypeScript source for the bot entry point.
 */
export function generateBotTs(config: ProjectConfig): string {
  const useConnect = config.useConnect === true;
  const connectHelpers = new Set<string>();
  let githubConnection = "";

  const adapterEntries = config.platformAdapters
    .map((adapter) => {
      const spec = getCliScaffoldSpec(adapter.slug);
      if (useConnect && adapter.vercelConnect) {
        connectHelpers.add(adapter.vercelConnect.helper);
        if (config.githubTools && adapter.slug === "github") {
          const { helper, connectorEnvVar } = adapter.vercelConnect;
          githubConnection = `const githubConnection = ${helper}(requireEnv(${quote(connectorEnvVar)}));\n\n`;
          return `${INDENT.repeat(2)}github: ${adapter.factoryExport}(githubConnection),`;
        }
        return `${INDENT.repeat(2)}${adapter.slug}: ${renderConnectCall(adapter, adapter.vercelConnect, spec.connectProperties)},`;
      }
      const call = renderFactoryCall(adapter, spec.invocation, config.ai);
      return `${INDENT.repeat(2)}${adapter.slug}: ${call},`;
    })
    .join("\n");

  const selectedAdapters = [...config.platformAdapters, config.stateAdapter];
  const imports = selectedAdapters.map(importLine);
  if (connectHelpers.size > 0) {
    imports.push(
      `import { ${[...connectHelpers].sort().join(", ")} } from ${quote(CONNECT_CHAT_IMPORT)};`
    );
  }
  const starter = config.ai && aiStarters[config.ai];
  const buffered = bufferedAdapters(config.platformAdapters);
  if (starter && config.githubTools) {
    const entry =
      config.ai === "tanstack"
        ? "@github-tools/sdk/tanstack"
        : "@github-tools/sdk";
    imports.push(`import { createGithubTools } from "${entry}";`);
  }
  if (starter) {
    imports.push(
      `import { Chat, ${buffered.length ? "fromFullStream, " : ""}type Message, type StreamEvent, type Thread } from "chat";`,
      ...starter.imports(Boolean(config.githubTools)),
      'import { z } from "zod";'
    );
  } else {
    imports.push('import { Chat } from "chat";');
  }

  const usesWeb = config.platformAdapters.some(
    (adapter) => adapter.slug === "web"
  );
  if (usesWeb) {
    const extension =
      config.framework === "express" || config.framework === "hono"
        ? ".ts"
        : "";
    imports.push(`import { getUser } from "./auth-stub${extension}";`);
  }

  const concurrency = config.platformAdapters.some(
    (adapter) => getCliScaffoldSpec(adapter.slug).requiresConcurrentDelivery
  )
    ? `${INDENT}concurrency: "concurrent",\n`
    : "";
  const stateSpec = getCliScaffoldSpec(config.stateAdapter.slug);
  const stateCall = renderFactoryCall(
    config.stateAdapter,
    stateSpec.invocation
  );
  const adaptersBlock = adapterEntries
    ? `{\n${adapterEntries}\n${INDENT}}`
    : "{}";
  const preamble = connectHelpers.size > 0 ? `${REQUIRE_ENV_HELPER}\n\n` : "";
  const handlers = starter
    ? [generateAiHandlers(starter.respond, buffered, config)]
    : echoHandlers(usesWeb);

  if (config.framework === "tanstack-start") {
    imports.push('import { useNitroHooks } from "nitro/app";');
    // Close persistent state connections when Nitro stops the local server.
    handlers.push("", 'useNitroHooks().hook("close", () => bot.shutdown());');
  }

  return `${imports.join("\n")}\n\n${preamble}${githubConnection}export const bot = new Chat({\n${INDENT}userName: process.env.BOT_USERNAME ?? ${quote(config.name)},\n${concurrency}${INDENT}adapters: ${adaptersBlock},\n${INDENT}state: ${stateCall},\n});\n\n${handlers.join("\n")}\n`;
}
