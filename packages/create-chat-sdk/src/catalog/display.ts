import type { CatalogAdapter } from "@chat-adapter/catalog";
import { listPlatformAdapters, listStateAdapters } from "@chat-adapter/catalog";
import { isCliCompatibleAdapter } from "./compatibility.js";

type PlatformAdapterGroup = CatalogAdapter["group"];

const compareAdapterNames = (
  first: CatalogAdapter,
  second: CatalogAdapter
): number => first.name.localeCompare(second.name);

/**
 * List platform adapters for CLI display.
 *
 * Official adapters keep catalog order. Vendor-official adapters are sorted by
 * display name so third-party entries stay easy to scan as the catalog grows.
 *
 * @param group - Platform adapter group to list.
 * @returns Platform adapters in CLI display order.
 */
export function listCliPlatformAdapters(
  group: PlatformAdapterGroup
): CatalogAdapter[] {
  const adapters = listPlatformAdapters().filter(
    (adapter) => adapter.group === group && isCliCompatibleAdapter(adapter.slug)
  );

  if (group === "vendor-official") {
    return [...adapters].sort(compareAdapterNames);
  }

  return adapters;
}

/**
 * List state adapters the CLI can scaffold.
 *
 * Filters out catalog state adapters the generated Next.js runtime cannot host
 * (for example, Cloudflare Agents, which runs inside a Worker with Durable
 * Objects) so they never appear in the interactive state picker.
 *
 * @returns Scaffoldable state adapters in catalog order.
 */
export function listCliStateAdapters(): CatalogAdapter[] {
  return listStateAdapters().filter((adapter) =>
    isCliCompatibleAdapter(adapter.slug)
  );
}

/** Names for the --connect help text and unsupported selection warning. */
export const connectAdapterNames = new Intl.ListFormat("en").format(
  listPlatformAdapters()
    .filter(
      (adapter) => adapter.vercelConnect && isCliCompatibleAdapter(adapter.slug)
    )
    .map((adapter) => adapter.name)
);
