"use client";

import type { AdapterGroup, AdapterType } from "@chat-adapter/catalog";
import { useState } from "react";
import { Select } from "../../(home)/components/select";
import { AdaptersSearch } from "./adapters-search";
import {
  DirectoryCard,
  type DirectoryEntry,
  ListingCard,
} from "./directory-card";
import { FILTER_RESULTS_ID, type FilterTab, FilterTabs } from "./filter-tabs";

const groups: { group: AdapterGroup; title: string }[] = [
  { group: "official", title: "Vercel-maintained" },
  { group: "vendor-official", title: "Vendor" },
  { group: "community", title: "Community" },
];

const types: { type: AdapterType; title: string }[] = [
  { type: "platform", title: "Platform adapters" },
  { type: "state", title: "State adapters" },
];

function AdapterSection({
  adapters,
  title,
}: {
  adapters: DirectoryEntry[];
  title: string;
}) {
  return (
    <section>
      <h2 className="mb-6 text-heading-24 sm:mb-8 sm:text-heading-32">
        {title}
      </h2>
      <div className="grid gap-10 sm:gap-12">
        {groups.map(({ group, title: groupTitle }) => {
          const entries = adapters.filter((adapter) => adapter.group === group);
          if (!entries.length) {
            return null;
          }
          return (
            <section key={group}>
              <h3 className="mb-4 text-heading-16 sm:text-heading-20">
                {groupTitle}
              </h3>
              <div className="grid gap-4 md:grid-cols-2 md:gap-[18px] lg:grid-cols-3">
                {entries.map((adapter) => (
                  <DirectoryCard adapter={adapter} key={adapter.slug} />
                ))}
                {group !== "official" && <ListingCard group={group} />}
              </div>
            </section>
          );
        })}
      </div>
    </section>
  );
}

export const AdaptersGrid = ({
  adapters,
}: {
  adapters: readonly DirectoryEntry[];
}) => {
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<FilterTab>("all");
  const [maintainer, setMaintainer] = useState("all");
  const term = query.trim().toLowerCase();
  const matches = adapters.filter(
    ({ name, description, packageName, slug, group }) =>
      (maintainer === "all" || group === maintainer) &&
      [name, description, packageName, slug].some((value) =>
        value.toLowerCase().includes(term)
      )
  );
  const byType = {
    platform: matches.filter((adapter) => adapter.type === "platform"),
    state: matches.filter((adapter) => adapter.type === "state"),
  };
  const count = activeTab === "all" ? matches.length : byType[activeTab].length;

  return (
    <>
      <div className="flex flex-col-reverse gap-4 md:flex-row md:items-center md:justify-between">
        <FilterTabs activeTab={activeTab} onTabChange={setActiveTab} />
        <div className="flex items-center gap-2 max-[360px]:flex-col max-[360px]:items-stretch sm:gap-3">
          <AdaptersSearch onSearch={setQuery} query={query} />
          <Select
            aria-controls={FILTER_RESULTS_ID}
            aria-label="Filter by maintainer"
            className="h-[38px] w-[144px] rounded-full pr-8 pl-3.5 text-sm max-[360px]:w-full sm:w-[156px]"
            onChange={(event) => setMaintainer(event.target.value)}
            value={maintainer}
          >
            <option value="all">All maintainers</option>
            {groups.map(({ group, title }) => (
              <option key={group} value={group}>
                {group === "official" ? "Vercel (official)" : title}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <p aria-live="polite" className="sr-only">
        {count} {count === 1 ? "adapter" : "adapters"} found
      </p>
      <div
        className="grid gap-16 pt-10 sm:gap-20 sm:pt-14"
        id={FILTER_RESULTS_ID}
      >
        {count === 0 && (
          <div className="py-12 text-center">
            <h2 className="text-heading-20">No matching adapters</h2>
            <button
              className="mt-3 cursor-pointer text-gray-900 text-sm underline underline-offset-4 hover:text-gray-1000"
              onClick={() => {
                setQuery("");
                setActiveTab("all");
                setMaintainer("all");
              }}
              type="button"
            >
              Clear filters
            </button>
          </div>
        )}
        {types.map(({ type, title }) => {
          if (
            !byType[type].length ||
            (activeTab !== "all" && activeTab !== type)
          ) {
            return null;
          }
          return (
            <AdapterSection adapters={byType[type]} key={type} title={title} />
          );
        })}
      </div>
    </>
  );
};
