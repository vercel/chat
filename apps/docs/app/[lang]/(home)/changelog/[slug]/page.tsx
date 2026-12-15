import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getMDXComponents } from "@/components/geistdocs/mdx-components";
import { stories } from "@/lib/changelog";
import { StoryDate } from "../story";

type Props = PageProps<"/[lang]/changelog/[slug]">;

export function generateStaticParams() {
  return stories.map(({ id }) => ({ slug: id }));
}

async function getStory(params: Props["params"]) {
  const { slug } = await params;
  return stories.find(({ id }) => id === slug) ?? notFound();
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const story = await getStory(params);
  return {
    title: story.title,
    description: story.description,
    alternates: {
      canonical: `/changelog/${story.id}`,
      types: { "text/markdown": `/changelog/${story.id}.md` },
    },
  };
}

export default async function UpdatePage({ params }: Props) {
  const story = await getStory(params);
  const Body = story.body;
  return (
    <article className="mx-auto mt-(--fd-nav-height) max-w-[704px] px-5 pt-9 text-gray-1000 md:pt-14">
      <header className="mb-8">
        <Link
          className="block w-fit text-gray-900/80 text-sm underline-offset-4 hover:text-gray-1000 hover:underline focus-visible:text-gray-1000"
          href="/changelog"
          prefetch={true}
        >
          Changelog
        </Link>
        <h1 className="mt-8 mb-4 text-balance font-[550] text-[32px] leading-[1.15] tracking-[-0.045em] md:mt-10 md:text-[40px]">
          {story.title}
        </h1>
        <StoryDate detail story={story} />
      </header>
      <div className="prose max-w-none text-base leading-[1.65] tracking-[-0.015em] [&_p]:text-balance lg:[&_p]:text-pretty [&_p_code]:[overflow-wrap:anywhere] sm:[&_p_code]:whitespace-nowrap">
        <Body components={getMDXComponents()} />
      </div>
    </article>
  );
}
