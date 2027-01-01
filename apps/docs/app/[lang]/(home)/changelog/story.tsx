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
  const { date: publishedAt, release, releaseTag } = story;
  const date = new Date(publishedAt);
  if (detail) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-gray-900 text-sm">
        <time dateTime={publishedAt}>{articleDate.format(date)}</time>
        {releaseTag && release && (
          <a
            aria-label={`Release notes for ${releaseTag} on GitHub`}
            className="rounded-full bg-gray-200 px-2.5 py-1 font-mono text-xs transition-colors [overflow-wrap:anywhere] hover:bg-gray-300 hover:text-gray-1000"
            href={release}
          >
            {releaseTag}
          </a>
        )}
      </div>
    );
  }
  return <ListingDate date={publishedAt} />;
}

export function ListingDate({ date }: { date: string }) {
  return (
    <time className="text-gray-900 text-sm md:pt-1" dateTime={date}>
      {dateFormat.format(new Date(date))}
    </time>
  );
}
