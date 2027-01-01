import { CONNECT_PACKAGE, getCliScaffoldSpec } from "../catalog/index.js";
import type { ProjectConfig } from "../types.js";
import { aiStarters } from "./ai.js";

export const OPENAI_BASE_VERSION = "0.12.2";

/**
 * Mutable subset of the template `package.json` used by the generator.
 *
 * Unknown fields are preserved so the static template can evolve without
 * requiring this generator to model every package manifest field.
 */
interface TemplatePackageJson {
  dependencies?: Record<string, string>;
  description?: string;
  devDependencies?: Record<string, string>;
  name?: string;
  [key: string]: unknown;
}

const sortedRecord = (
  record: Record<string, string> | undefined
): Record<string, string> | undefined => {
  if (!record) {
    return;
  }
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right))
  );
};

/**
 * Patch template `package.json` data with project metadata and dependencies.
 *
 * Generated projects depend on published packages, so adapter, peer, and extra
 * runtime dependencies are emitted as `"latest"` instead of workspace ranges.
 *
 * @param template - Parsed template package.json.
 * @param config - Resolved project configuration.
 * @returns New package.json data.
 */
export function generatePackageJson(
  template: TemplatePackageJson,
  config: ProjectConfig
): TemplatePackageJson {
  const dependencies = { ...(template.dependencies ?? {}) };
  const pkg: TemplatePackageJson = {
    ...template,
    dependencies,
    name: config.name,
  };

  if (config.description) {
    pkg.description = config.description;
  } else {
    pkg.description = undefined;
  }

  dependencies.chat = "latest";
  if (config.ai) {
    for (const dependency of aiStarters[config.ai].dependencies) {
      dependencies[dependency] = "latest";
    }
  }

  for (const adapter of [...config.platformAdapters, config.stateAdapter]) {
    dependencies[adapter.packageName] = "latest";
    // Official adapters declare their provider SDKs as normal dependencies, so
    // they install transitively and must not be duplicated in the app manifest.
    // Vendor-official catalog peerDeps come from the adapter's documented
    // install command (genuine peers the app must install itself).
    if (adapter.group === "vendor-official") {
      for (const peerDep of adapter.peerDeps) {
        dependencies[peerDep] = "latest";
      }
    }
    const spec = getCliScaffoldSpec(adapter.slug);
    for (const extra of spec.extraDependencies ?? []) {
      // AG-UI doesn't need the AI SDK Web transport.
      if (
        config.ai === "tanstack" &&
        spec.invocation.kind === "web-server" &&
        extra === "ai"
      ) {
        continue;
      }
      dependencies[extra] = "latest";
    }
  }

  // Apply peer constraints last: the Web adapter also adds ai.
  if (config.ai && config.githubTools) {
    // GitHub Tools needs ai even for its native TanStack entry point.
    dependencies.ai = "^7.0.0";
    dependencies["@github-tools/sdk"] = "~1.25.0";
    if (config.ai === "tanstack") {
      dependencies["@tanstack/ai"] = "~0.64.0";
      dependencies["@tanstack/ai-vercel-gateway"] = "0.3.2";
      // Newer gateway transitive dependencies require TanStack AI 0.66.
      // pnpm reads overrides from pnpm-workspace.yaml instead.
      if (config.packageManager !== "pnpm") {
        const key =
          config.packageManager === "yarn" ? "resolutions" : "overrides";
        pkg[key] = { "@tanstack/openai-base": OPENAI_BASE_VERSION };
      }
    }
  }

  // Connect helpers ship from @vercel/connect, which is not a dependency of any
  // adapter package, so the generated app must install it itself.
  const usesConnect =
    config.useConnect === true &&
    config.platformAdapters.some((adapter) => adapter.vercelConnect);
  if (usesConnect) {
    dependencies[CONNECT_PACKAGE] = "latest";
  }

  pkg.dependencies = sortedRecord(dependencies);
  pkg.devDependencies = sortedRecord(template.devDependencies);
  return pkg;
}
