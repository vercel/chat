import { changelog } from "@/.source/server";

const extension = /\.mdx$/;

export const stories = changelog
  .map((entry) => ({ ...entry, id: entry.info.path.replace(extension, "") }))
  .sort(
    (a, b) =>
      b.date.localeCompare(a.date) || a.title.localeCompare(b.title, "en")
  );

export type Story = (typeof stories)[number];
