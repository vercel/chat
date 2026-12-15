import type { Metadata } from "next";
import Link from "next/link";
import { ListingContainer } from "@/components/listing-container";
import { ListingHeader } from "@/components/listing-header";
import { Button } from "@/components/ui/button";
import { stories } from "@/lib/changelog";
import { github as GitHub } from "@/lib/logos";
import { StoryDate } from "./story";

const description = "See what's new in Chat SDK and try it in your bot.";

export const metadata: Metadata = {
  title: "Changelog",
  description,
  alternates: {
    canonical: "/changelog",
    types: { "text/markdown": "/changelog.md" },
  },
};

const updatesByDate = Map.groupBy(stories, (story) => story.date);

export default function ChangelogPage() {
  return (
    <ListingContainer>
      <div className="relative isolate">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 hidden bg-[radial-gradient(currentColor_0.8px,transparent_1px)] bg-center bg-size-[12px_12px] opacity-[0.13] [mask-image:radial-gradient(ellipse_43%_50%_at_69%_55%,black,transparent_95%)] md:block"
        />
        <ListingHeader
          action={
            <Button
              asChild
              className="rounded-lg border-gray-400 bg-background-100 hover:bg-gray-100 dark:border-gray-500 dark:bg-gray-200 dark:hover:bg-gray-400"
              size="sm"
              variant="outline"
            >
              <a href="https://github.com/vercel/chat/releases">
                <GitHub aria-hidden="true" className="size-4" />
                <span>
                  <span className="max-md:sr-only">GitHub </span>Releases
                </span>
              </a>
            </Button>
          }
          description={description}
          title="Changelog"
        />
      </div>
      {Array.from(updatesByDate, ([date, updates]) => (
        <section
          className="grid gap-5 pb-12 last:pb-0 md:grid-cols-[minmax(140px,1fr)_3fr] md:gap-6 md:pb-16"
          key={date}
        >
          <StoryDate story={updates[0]} />
          <div className="max-w-[610px] space-y-7 md:space-y-9">
            {updates.map((story) => (
              <article className="scroll-mt-24" id={story.id} key={story.id}>
                <Link
                  className="relative isolate block rounded-md no-underline before:absolute before:-inset-x-3 before:-inset-y-2.5 before:-z-10 before:rounded-xl hover:before:bg-gray-alpha-100 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-4 focus-visible:before:bg-gray-alpha-100 motion-safe:before:transition-colors md:before:-inset-x-4 md:before:-inset-y-3.5"
                  href={`/changelog/${story.id}`}
                  prefetch={true}
                >
                  <h2 className="text-balance font-[550] text-[20px] leading-[1.3] tracking-[-0.035em] md:text-[23px]">
                    {story.title}
                  </h2>
                  <p className="mt-2 max-w-[34rem] text-balance text-[15px] text-gray-900 leading-[1.55] tracking-[-0.012em] md:text-base lg:text-pretty">
                    {story.description}
                  </p>
                </Link>
              </article>
            ))}
          </div>
        </section>
      ))}
    </ListingContainer>
  );
}
