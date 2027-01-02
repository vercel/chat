/**
 * Catalog of Chat SDK adapters: official, vendor-official, and community.
 *
 * Each entry describes an adapter's package, maintainer, capabilities, and,
 * for official and vendor-official adapters, the factory export, peer
 * dependencies, and environment variables needed to set it up. The module
 * imports no adapter packages and no provider SDKs, so it is safe to use from
 * websites, build scripts, setup screens, and CLIs.
 *
 * @example List every adapter with its capabilities.
 * ```typescript
 * import { getFeatureSupport, listAdapters } from "@chat-adapter/catalog";
 *
 * for (const adapter of listAdapters({ type: "platform" })) {
 *   const streaming = getFeatureSupport(adapter, "streaming");
 *   console.log(adapter.name, adapter.group, streaming.status);
 * }
 * ```
 *
 * @example Find secrets for one adapter.
 * ```typescript
 * import { getSecretEnvVars } from "@chat-adapter/catalog";
 *
 * const keys = getSecretEnvVars("slack").map((envVar) => envVar.key);
 * ```
 */

import { ADAPTERS, COMMUNITY_ADAPTERS } from "./adapters";
import {
  type FeatureKey,
  type FeatureSupport,
  normalizeFeatureValue,
} from "./features";
import type {
  AdapterGroup,
  AdapterListing,
  AdapterType,
  CatalogAdapter,
  CatalogEntry,
  CommunityAdapter,
  EnvVar,
} from "./types";

export { ADAPTERS, COMMUNITY_ADAPTERS } from "./adapters";
export {
  type AdapterFeatures,
  type FeatureCategory,
  type FeatureDefinition,
  type FeatureKey,
  type FeatureStatus,
  type FeatureSupport,
  type FeatureValue,
  getFeatureCategories,
  normalizeFeatureValue,
  PLATFORM_FEATURE_CATEGORIES,
  type PlatformFeatureKey,
  STATE_FEATURE_CATEGORIES,
  type StateFeatureKey,
} from "./features";
export type {
  AdapterEnvSpec,
  AdapterGroup,
  AdapterListing,
  AdapterType,
  CatalogAdapter,
  CatalogEntry,
  CommunityAdapter,
  EnvGroup,
  EnvVar,
  VercelConnectSpec,
} from "./types";

/**
 * Slug for an official or vendor-official adapter.
 */
export type AdapterSlug = keyof typeof ADAPTERS;

/**
 * Slug for a community adapter.
 */
export type CommunityAdapterSlug = keyof typeof COMMUNITY_ADAPTERS;

/**
 * Slug for any adapter in the catalog, including community adapters.
 */
export type CatalogSlug = AdapterSlug | CommunityAdapterSlug;

/**
 * Official and vendor-official adapter slugs, sorted alphabetically.
 */
export const ADAPTER_NAMES = Object.keys(ADAPTERS).sort() as AdapterSlug[];

// Existing callers can construct listings without sourceUrl, but every entry
// returned by the catalog has one.
type BuiltIn<T> = T & { sourceUrl: string };

const ALL_ENTRIES: readonly BuiltIn<CatalogEntry>[] = [
  ...Object.values(ADAPTERS),
  ...Object.values(COMMUNITY_ADAPTERS),
];

const ENTRIES_BY_SLUG: ReadonlyMap<string, BuiltIn<CatalogEntry>> = new Map(
  ALL_ENTRIES.map((entry) => [entry.slug, entry])
);

/**
 * Filters for {@link listAdapters}.
 */
export interface ListAdaptersOptions {
  /**
   * Require support for every listed feature. An empty list imposes no restriction.
   */
  features?: readonly FeatureKey[];
  /**
   * Only return adapters in these groups. Defaults to every group.
   */
  group?: AdapterGroup | readonly AdapterGroup[];
  /**
   * Accept partial support for requested features. Defaults to full support only.
   */
  includePartial?: boolean;
  /**
   * Match an exact npm package name. One package can provide several adapters.
   */
  packageName?: string;
  /**
   * Only return platform or state adapters. Defaults to both.
   */
  type?: AdapterType;
}

/**
 * Return every adapter in the catalog, including community adapters.
 *
 * Official and vendor-official adapters come first, in the order chat-sdk.dev
 * lists them, followed by community adapters.
 *
 * @param options - Filters to apply together.
 * @returns Matching catalog entries.
 *
 * @example
 * ```typescript
 * const platforms = listAdapters({
 *   features: ["streaming", "modals"],
 *   type: "platform",
 * });
 * ```
 */
export const listAdapters = (
  options: ListAdaptersOptions = {}
): readonly BuiltIn<CatalogEntry>[] => {
  const groups =
    options.group === undefined
      ? undefined
      : new Set<AdapterGroup>(
          typeof options.group === "string" ? [options.group] : options.group
        );
  const { features, includePartial, packageName } = options;
  return ALL_ENTRIES.filter(
    (entry) =>
      (!groups || groups.has(entry.group)) &&
      (!options.type || entry.type === options.type) &&
      (packageName === undefined || entry.packageName === packageName) &&
      (!features ||
        features.every((feature) => {
          const { status } = getFeatureSupport(entry, feature);
          return status === "yes" || (includePartial && status === "partial");
        }))
  );
};

/**
 * Check whether a string is a known slug in any adapter group.
 */
export const isCatalogSlug = (slug: string): slug is CatalogSlug =>
  ENTRIES_BY_SLUG.has(slug);

/**
 * Look up any catalog entry by slug, including community adapters.
 *
 * @param slug - Adapter slug to look up.
 * @returns The catalog entry, otherwise `undefined`.
 */
export function getCatalogEntry(slug: AdapterSlug): BuiltIn<CatalogAdapter>;
export function getCatalogEntry(
  slug: CommunityAdapterSlug
): BuiltIn<CommunityAdapter>;
export function getCatalogEntry(slug: CatalogSlug): BuiltIn<CatalogEntry>;
export function getCatalogEntry(
  slug: string
): BuiltIn<CatalogEntry> | undefined;
export function getCatalogEntry(
  slug: string
): BuiltIn<CatalogEntry> | undefined {
  return ENTRIES_BY_SLUG.get(slug);
}

const listByType = (type: AdapterType): readonly BuiltIn<CatalogAdapter>[] =>
  ADAPTER_NAMES.map((slug) => ADAPTERS[slug]).filter(
    (adapter) => adapter.type === type
  );

/**
 * Return every official and vendor-official platform adapter sorted by slug.
 *
 * @returns Catalog entries whose {@link CatalogAdapter.type} is `"platform"`.
 */
export const listPlatformAdapters = (): readonly BuiltIn<CatalogAdapter>[] =>
  listByType("platform");

/**
 * Return every official and vendor-official state adapter sorted by slug.
 *
 * @returns Catalog entries whose {@link CatalogAdapter.type} is `"state"`.
 */
export const listStateAdapters = (): readonly BuiltIn<CatalogAdapter>[] =>
  listByType("state");

/**
 * Check whether a string is an official or vendor-official adapter slug.
 *
 * @param slug - Candidate adapter slug.
 * @returns Whether the slug exists in {@link ADAPTERS}.
 *
 * @example
 * ```typescript
 * if (isAdapterSlug(input)) {
 *   const adapter = getAdapter(input);
 * }
 * ```
 */
export const isAdapterSlug = (slug: string): slug is AdapterSlug =>
  Object.hasOwn(ADAPTERS, slug);

/**
 * Look up an official or vendor-official adapter by slug.
 *
 * Use {@link getCatalogEntry} to include community adapters.
 *
 * @param slug - Adapter slug to look up.
 * @returns The catalog entry for known slugs, otherwise `undefined`.
 */
export function getAdapter(slug: AdapterSlug): BuiltIn<CatalogAdapter>;
export function getAdapter(slug: string): BuiltIn<CatalogAdapter> | undefined;
export function getAdapter(slug: string): BuiltIn<CatalogAdapter> | undefined {
  return isAdapterSlug(slug) ? ADAPTERS[slug] : undefined;
}

/**
 * Return an adapter's support for one capability. Undeclared capabilities
 * and unknown slugs return `{ status: "no" }`.
 *
 * @param adapter - Catalog entry or adapter slug.
 * @param feature - Capability key.
 * @returns Normalized support entry.
 *
 * @example
 * ```typescript
 * getFeatureSupport("slack", "streaming");
 * // { status: "yes", label: "Native" }
 * ```
 */
export const getFeatureSupport = (
  adapter: AdapterListing | string,
  feature: FeatureKey
): FeatureSupport => {
  const entry =
    typeof adapter === "string" ? getCatalogEntry(adapter) : adapter;
  return normalizeFeatureValue(entry?.features[feature]);
};

/**
 * Flatten the variables in the adapter's native `env` spec. For Vercel Connect,
 * read `vercelConnect.connectorEnvVar` and `vercelConnect.extraEnv` instead.
 *
 * Variables are returned in declaration order and de-duplicated by canonical
 * key. Unknown slugs and community adapters return an empty array.
 *
 * @param slug - Adapter slug to inspect.
 * @returns Environment variables declared by the adapter entry.
 */
export const listEnvVars = (slug: string): readonly EnvVar[] => {
  const adapter = getAdapter(slug);
  if (!adapter) {
    return [];
  }

  const all = [
    ...(adapter.env.required ?? []),
    ...(adapter.env.credentialModes ?? []).flatMap((mode) => mode.vars),
    ...(adapter.env.optional ?? []),
  ];
  const byKey = new Map<string, EnvVar>();
  for (const envVar of all) {
    if (!byKey.has(envVar.key)) {
      byKey.set(envVar.key, envVar);
    }
  }
  return [...byKey.values()];
};

/**
 * Return the secret variables in the adapter's native `env` spec.
 *
 * @param slug - Adapter slug to inspect.
 * @returns Secret variables declared by the adapter entry.
 */
export const getSecretEnvVars = (slug: string): readonly EnvVar[] =>
  listEnvVars(slug).filter((envVar) => envVar.secret);
