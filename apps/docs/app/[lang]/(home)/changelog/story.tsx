import type { Story } from "@/lib/changelog";

const dateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const articleDate = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long",
  timeZone: "UTC",
});

export function StoryDate({
  story,
  detail = false,
}: {
  story: Story;
  detail?: boolean;
}) {
  const { date: publishedAt, release, version } = story;
  const date = new Date(publishedAt);
  if (detail) {
    return (
      <div className="flex items-center gap-3 text-gray-900 text-sm">
        <time dateTime={publishedAt}>{articleDate.format(date)}</time>
        {version && release && (
          <a
            aria-label={`Release notes for v${version} on GitHub`}
            className="rounded-full bg-gray-200 px-2.5 py-1 font-mono text-xs transition-colors hover:bg-gray-300 hover:text-gray-1000"
            href={release}
          >
            v{version}
          </a>
        )}
      </div>
    );
  }
  return (
    <div className="flex items-baseline gap-3 text-gray-900 text-sm md:flex-col md:gap-1 md:pt-1">
      <time dateTime={publishedAt}>{dateFormat.format(date)}</time>
      {version && <span className="font-mono text-xs">v{version}</span>}
    </div>
  );
}
