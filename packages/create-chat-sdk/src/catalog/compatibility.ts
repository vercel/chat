import type { AdapterSlug } from "@chat-adapter/catalog";

/**
 * Adapters present in the public `@chat-adapter/catalog` that the webhook-only
 * scaffold cannot host, mapped to the reason shown when one is requested.
 *
 * The CLI hides these adapters from prompts and rejects them when passed
 * via `--adapter`.
 */
const CLI_INCOMPATIBLE_ADAPTERS = {
  "cloudflare-agents": "it requires a Cloudflare Worker with Durable Objects",
  "google-reviews":
    "the starter bot does not ask for approval before posting public review replies",
  lark: "it requires a long-running WebSocket connection",
  matrix: "it requires a long-running sync process",
} as const satisfies Partial<Record<AdapterSlug, string>>;

/**
 * Return the reason an adapter is unsupported by the CLI, if any.
 *
 * @param slug - Catalog adapter slug.
 * @returns The incompatibility reason, or `undefined` when the adapter is
 *   compatible with the generated scaffold.
 */
export const cliIncompatibilityReason = (slug: string): string | undefined =>
  (CLI_INCOMPATIBLE_ADAPTERS as Record<string, string>)[slug];

/**
 * Check whether an adapter can be used by the generated scaffold.
 *
 * @param slug - Catalog adapter slug.
 * @returns Whether the adapter is compatible with the CLI.
 */
export const isCliCompatibleAdapter = (slug: string): boolean =>
  !Object.hasOwn(CLI_INCOMPATIBLE_ADAPTERS, slug);
