import type { AdapterGroup } from "@chat-adapter/catalog";

// The catalog's public group value predates the shorter vendor URL.
export const getAdapterPath = (group: AdapterGroup, slug: string) =>
  `/adapters/${group === "vendor-official" ? "vendor" : group}/${slug}`;
