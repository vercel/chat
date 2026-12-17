import { changelog } from "@/.source/server";
import { REPOSITORY_URL } from "@/lib/geistdocs/jsonld";

const extension = /\.mdx$/;
const releasePrefix = `${REPOSITORY_URL}/releases/tag/`;

export const stories = changelog
  .map((entry) => {
    const { release, version } = entry;
    const releaseTag = release?.startsWith(releasePrefix)
      ? decodeURIComponent(release.slice(releasePrefix.length))
      : undefined;
    if (version && !releaseTag?.endsWith(`@${version}`)) {
      throw new Error(
        `Expected the GitHub release for package@${version} in ${entry.info.path}`
      );
    }
    return { ...entry, id: entry.info.path.replace(extension, ""), releaseTag };
  })
  .sort(
    (a, b) =>
      b.date.localeCompare(a.date) || a.title.localeCompare(b.title, "en")
  );

export type Story = (typeof stories)[number];
