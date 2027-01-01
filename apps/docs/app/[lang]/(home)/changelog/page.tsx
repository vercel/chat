import { IconArrowUpRightSmall } from "@vercel/geistdocs/assets/icons/icon-arrow-up-right-small";
import type { Metadata } from "next";
import Link from "next/link";
import releaseData from "@/.generated/release-index.json";
import { ListingContainer } from "@/components/listing-container";
import { ListingHeader } from "@/components/listing-header";
import { Button } from "@/components/ui/button";
import { stories } from "@/lib/changelog";
import { releaseLabel } from "@/lib/group-notes.mts";
import {
  discord,
  gchat,
  github,
  gitlab,
  gmail,
  instagram,
  linear,
  messenger,
  notion,
  slack,
  teams,
  telegram,
  twilio,
  twitch,
  web,
  whatsapp,
  x,
} from "@/lib/logos";
import type { ReleaseIndex } from "@/scripts/release-history.mts";
import { ReleaseDetails } from "./release-details";
import { ListingDate } from "./story";

const logos = {
  slack,
  teams,
  gchat,
  discord,
  github,
  gitlab,
  gmail,
  instagram,
  web,
  linear,
  notion,
  telegram,
  whatsapp,
  twilio,
  messenger,
  twitch,
  x,
};
const GitHub = github;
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
const releases = releaseData as ReleaseIndex;
const byDate = Map.groupBy(
  releases,
  (release) => release.date || releaseLabel(release.version)
);
const dates = [...new Set([...updatesByDate.keys(), ...byDate.keys()])].sort(
  (a, b) => b.localeCompare(a, "en", { numeric: true })
);

export default function ChangelogPage() {
  return (
    <ListingContainer>
      <svg
        aria-hidden="true"
        className="absolute size-0 overflow-hidden"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          {Object.entries(logos).map(([name, Logo]) => (
            <g id={`changelog-logo-${name}`} key={name}>
              <Logo height="16" width="16" />
            </g>
          ))}
        </defs>
      </svg>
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
      {dates.map((date) => {
        const updates = updatesByDate.get(date) ?? [];
        const versions = byDate.get(date) ?? [];
        const packageCount = new Set(versions.flatMap((r) => r.packages)).size;
        const adapters = [
          ...new Set(versions.flatMap((r) => r.adapters)),
        ].slice(0, 4);
        const notes = versions.flatMap(({ version, notes: entries }) =>
          entries.map((entry) => ({ ...entry, version }))
        );
        return (
          <section
            className="grid gap-5 pb-12 last:pb-0 md:grid-cols-[minmax(140px,1fr)_3fr] md:gap-6 md:pb-16"
            key={date}
          >
            {versions[0]?.date === "" ? (
              <span className="text-gray-900 text-sm md:pt-1">{date}</span>
            ) : (
              <ListingDate date={date} />
            )}
            <div className="min-w-0 max-w-[610px] space-y-7 md:space-y-9">
              {updates.map((story) => (
                <article className="scroll-mt-24" id={story.id} key={story.id}>
                  <Link
                    className="group/story relative isolate block rounded-md no-underline before:absolute before:-inset-x-3 before:-inset-y-2.5 before:-z-10 before:rounded-xl hover:before:bg-gray-alpha-100 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-4 focus-visible:before:bg-gray-alpha-100 motion-safe:before:transition-colors md:before:-inset-x-4 md:before:-inset-y-3.5"
                    href={`/changelog/${story.id}`}
                    prefetch={true}
                  >
                    <h2 className="text-balance font-[550] text-[20px] leading-[1.3] tracking-[-0.035em] md:text-[23px]">
                      <span className="underline-offset-4 group-hover/story:underline group-focus-visible/story:underline">
                        {story.title}
                      </span>
                      {"\u2060"}
                      <IconArrowUpRightSmall
                        aria-hidden="true"
                        className="inline-block align-[-0.12em]"
                        size={22}
                      />
                    </h2>
                    <p className="mt-2 max-w-[34rem] text-balance text-[15px] text-gray-900 leading-[1.55] tracking-[-0.012em] md:text-base lg:text-pretty">
                      {story.description}
                    </p>
                  </Link>
                </article>
              ))}
              {versions.length > 0 && (
                <ReleaseDetails
                  multiple={versions.length > 1}
                  notes={notes}
                  packageCount={packageCount}
                >
                  <span
                    aria-hidden
                    className="ml-auto hidden -space-x-1.5 sm:flex"
                  >
                    {adapters.map(
                      (name) =>
                        Object.hasOwn(logos, name) && (
                          <span
                            className="grid size-7 place-items-center rounded-full border border-gray-300 bg-background-100"
                            key={name}
                          >
                            <svg
                              aria-hidden="true"
                              className="size-4"
                              viewBox="0 0 16 16"
                            >
                              <use href={`#changelog-logo-${name}`} />
                            </svg>
                          </span>
                        )
                    )}
                  </span>
                </ReleaseDetails>
              )}
            </div>
          </section>
        );
      })}
    </ListingContainer>
  );
}
