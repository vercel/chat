import { notFound } from "next/navigation";
import { i18n } from "@/lib/geistdocs/i18n";
import { absoluteUrl } from "@/lib/geistdocs/jsonld";
import { libraryDescription, libraryTitle, prompts } from "@/lib/prompts";

export function generateStaticParams() {
  return i18n.languages.flatMap((lang) => [
    { lang, slug: [] },
    ...prompts.map(({ slug }) => ({ lang, slug: [slug] })),
  ]);
}

function markdown(path: string, body: string) {
  return new Response(`${body}\n`, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      Link: `<${absoluteUrl(path)}>; rel="canonical"`,
    },
  });
}

export async function GET(
  _request: Request,
  { params }: RouteContext<"/[lang]/prompts.mdx/[[...slug]]">
) {
  const { slug = [] } = await params;
  if (!slug.length) {
    const items = prompts.map(
      ({ title, description, slug: id }) =>
        `- [${title}](${absoluteUrl(`/prompts/${id}.md`)}): ${description}`
    );
    return markdown(
      "/prompts",
      `# ${libraryTitle}\n\n${libraryDescription}\n\n${items.join("\n")}`
    );
  }

  const prompt = prompts.find((item) => item.slug === slug[0]);
  if (!prompt || slug.length !== 1) {
    notFound();
  }

  return markdown(
    `/prompts/${prompt.slug}`,
    `# ${prompt.title}\n\n${prompt.lead}\n\n## Agent Prompt\n\n${prompt.body}`
  );
}
