"use client";

import { IconMagnifyingGlass } from "@vercel/geistdocs/assets/icons/icon-magnifying-glass";
import { useEffect, useState } from "react";

export interface Resource {
  description: string;
  href: string;
  title: string;
  type: "guide" | "template" | "example";
}

type Entry = Resource & { summary: string };

const typeLabel = { guide: "Guide", template: "Template", example: "Example" };

const filters = [
  { value: "all", label: "All" },
  { value: "guide", label: "Guides" },
  { value: "template", label: "Templates" },
  { value: "example", label: "Examples" },
] as const;

function ResourceRow({ href, title, summary, type }: Entry) {
  return (
    <li className="border-gray-alpha-300 border-b py-6 first:pt-1">
      <a
        className="group block rounded-sm text-gray-1000 no-underline focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-4 md:grid md:grid-cols-[minmax(0,1fr)_auto] md:items-baseline md:gap-x-9 md:gap-y-[7px]"
        href={href}
        {...(href.startsWith("http")
          ? { target: "_blank", rel: "noopener noreferrer" }
          : {})}
      >
        <span className="block text-[13px] text-gray-900 tracking-[-0.01em] md:col-start-2 md:row-start-1 md:text-sm">
          {typeLabel[type]}
        </span>
        <h2 className="mt-[5px] text-pretty font-[540] text-[17px] leading-[1.35] tracking-[-0.032em] underline-offset-4 group-hover:underline md:col-start-1 md:row-start-1 md:mt-0 md:text-[19px]">
          {title}
        </h2>
        <p className="mt-1.5 line-clamp-2 max-w-[840px] text-pretty text-gray-900 text-sm leading-normal md:col-start-1 md:mt-0 md:text-[15px]">
          {summary}
        </p>
      </a>
    </li>
  );
}

// Insert the rule on mount so it also runs on client-side navigations.
// Document rules automatically follow links as search and filters change.
function useResourcePrefetch() {
  useEffect(() => {
    if (!HTMLScriptElement.supports?.("speculationrules")) {
      return;
    }

    const script = document.createElement("script");
    script.type = "speculationrules";
    script.textContent = JSON.stringify({
      prefetch: [
        {
          eagerness: "moderate",
          where: {
            and: [
              { selector_matches: "#resources-results a" },
              {
                href_matches: [
                  "https://vercel.com/kb/guide/*",
                  "https://vercel.com/templates/*",
                ],
              },
            ],
          },
        },
      ],
    });
    document.head.append(script);
    return () => script.remove();
  }, []);
}

export function ResourceIndex({ resources }: { resources: Entry[] }) {
  useResourcePrefetch();
  const [filter, setFilter] = useState<Resource["type"] | "all">("all");
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const results = resources.filter(
    ({ type, title, description }) =>
      (filter === "all" || filter === type) &&
      `${title} ${description}`.toLowerCase().includes(term)
  );

  if (!resources.length) {
    return (
      <p className="py-12 text-center text-gray-900">
        No resources available yet. Check back soon.
      </p>
    );
  }
  const available = new Set(resources.map(({ type }) => type));
  return (
    <section aria-label="Browse resources">
      <div className="flex flex-col-reverse gap-4 md:flex-row md:items-center md:justify-between">
        <fieldset className="flex flex-wrap gap-1 sm:gap-2">
          <legend className="sr-only">Filter by resource type</legend>
          {filters
            .filter(({ value }) => value === "all" || available.has(value))
            .map(({ value, label }) => (
              <button
                aria-controls="resources-results"
                aria-pressed={value === filter}
                className="h-10 cursor-pointer rounded-full px-2.5 font-medium text-gray-900 text-sm transition-colors hover:bg-gray-alpha-100 hover:text-gray-1000 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2 aria-pressed:bg-gray-alpha-200 aria-pressed:text-gray-1000 max-[370px]:px-1.5 max-[370px]:text-[13px] sm:px-4"
                key={value}
                onClick={() => setFilter(value)}
                type="button"
              >
                {label}
              </button>
            ))}
        </fieldset>
        <div className="relative md:w-60 lg:w-72">
          <IconMagnifyingGlass
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-gray-900"
            size={16}
          />
          <input
            aria-controls="resources-results"
            aria-label="Search resources"
            className="h-10 w-full rounded-full border border-gray-alpha-400 bg-background-100 pr-4 pl-10 text-base placeholder:text-gray-900 hover:border-gray-600 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2 max-sm:placeholder:text-sm md:text-sm"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search resources…"
            type="search"
            value={query}
          />
        </div>
      </div>
      <p aria-live="polite" className="sr-only">
        {results.length} {results.length === 1 ? "resource" : "resources"} found
      </p>
      <div className="mt-9 tracking-[-0.012em] md:mt-11" id="resources-results">
        {results.length ? (
          <ul className="list-none">
            {results.map((resource) => (
              <ResourceRow key={resource.href} {...resource} />
            ))}
          </ul>
        ) : (
          <div className="py-12 text-center">
            <h2 className="text-heading-20">No matching resources</h2>
            <button
              className="mt-3 cursor-pointer text-gray-900 text-sm underline underline-offset-4 hover:text-gray-1000"
              onClick={() => {
                setFilter("all");
                setQuery("");
              }}
              type="button"
            >
              Clear filters
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
