import { notFound } from "next/navigation";
import { type Story, stories } from "@/lib/changelog";
import { i18n } from "@/lib/geistdocs/i18n";
import { absoluteUrl } from "@/lib/geistdocs/jsonld";

export function generateStaticParams() {
  return i18n.languages.flatMap((lang) => [
    { lang, slug: [] },
    ...stories.map(({ id }) => ({ lang, slug: [id] })),
  ]);
}

async function markdown(story: Story, standalone: boolean) {
  const { date, id, title, releaseTag, release } = story;
  const heading = standalone
    ? `# ${title}`
    : `## [${title}](${absoluteUrl(`/changelog/${id}.md`)})`;
  const byline = releaseTag ? `${date} · [${releaseTag}](${release})` : date;
  return `${heading}\n\n${byline}\n\n${(await story.getText("processed")).trim()}`;
}

export async function GET(
  _request: Request,
  { params }: RouteContext<"/[lang]/changelog.mdx/[[...slug]]">
) {
  const { slug = [] } = await params;
  const [id] = slug;
  const story = stories.find((item) => item.id === id);
  if (slug.length > 1 || (id && !story)) {
    notFound();
  }
  const path = story ? `/changelog/${story.id}` : "/changelog";
  const body = story
    ? await markdown(story, true)
    : [
        "# Changelog",
        ...(await Promise.all(stories.map((item) => markdown(item, false)))),
      ].join("\n\n");
  return new Response(`${body}\n`, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      Link: `<${absoluteUrl(path)}>; rel="canonical"`,
    },
  });
}
