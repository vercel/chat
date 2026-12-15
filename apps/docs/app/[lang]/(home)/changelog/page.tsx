import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { stories } from "@/lib/changelog";
import { github as GitHub } from "@/lib/logos";
import { StoryDate } from "./story";

export const metadata: Metadata = {
  title: "Changelog",
  description: "New features and improvements in Chat SDK and its adapters.",
  alternates: {
    canonical: "/changelog",
    types: { "text/markdown": "/changelog.md" },
  },
};

const releases = Map.groupBy(
  stories,
  (story) => `${story.date}/${story.version}`
);

export default function ChangelogPage() {
  return (
    <div className="mx-auto mt-(--fd-nav-height) max-w-[848px] px-5 text-gray-1000 md:px-6">
      <header className="flex items-center justify-between gap-3 pt-11 pb-7 md:pt-20 md:pb-10">
        <h1 className="font-[550] text-[33px] leading-tight tracking-[-0.05em] md:text-[44px]">
          Changelog
        </h1>
        <Button
          asChild
          className="rounded-lg border-gray-400 bg-background-100 hover:bg-gray-100"
          size="sm"
          variant="outline"
        >
          <a href="https://github.com/vercel/chat/releases">
            <GitHub aria-hidden="true" className="size-4" />
            <span>
              <span className="max-sm:sr-only">GitHub </span>Releases
            </span>
          </a>
        </Button>
      </header>
      {Array.from(releases, ([key, updates]) => (
        <section
          className="grid gap-5 border-gray-400 border-t py-7 md:grid-cols-[172px_1fr] md:gap-6 md:py-10"
          key={key}
        >
          <StoryDate story={updates[0]} />
          <div className="space-y-7 md:space-y-9">
            {updates.map((story) => (
              <article className="scroll-mt-24" id={story.id} key={story.id}>
                <Link
                  className="group block focus-visible:outline-offset-4"
                  href={`/changelog/${story.id}`}
                  prefetch={true}
                >
                  <h2 className="text-balance font-[550] text-[20px] leading-[1.3] tracking-[-0.035em] decoration-1 decoration-gray-600 underline-offset-4 group-hover:underline group-focus-visible:underline md:text-[23px]">
                    {story.title}
                  </h2>
                  <p className="mt-2 max-w-[34rem] text-pretty text-[15px] text-gray-900 leading-[1.55] tracking-[-0.012em] md:text-base">
                    {story.description}
                  </p>
                </Link>
              </article>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
