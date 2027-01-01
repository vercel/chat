import type { Change } from "../scripts/release-history.mts";

export type VersionedChange = Change & { version: string };

export function releaseLabel(version: string) {
  return version.startsWith("cli-")
    ? `create-chat-sdk@${version.slice(4)}`
    : `v${version}`;
}

export function matchesNote(
  packages: string,
  version: string,
  content: string,
  pkg: string,
  query: string
) {
  if (pkg && !packages.split(" ").includes(pkg)) {
    return false;
  }
  return !query || `${version} ${content}`.toLowerCase().includes(query);
}
