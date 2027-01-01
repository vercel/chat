"use client";

import { ChevronDown, Search } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { matchesNote } from "@/lib/group-notes.mts";

// Filter the existing HTML rather than shipping a second copy of the archive as client props.
export function ReleaseFilters({
  children,
  names,
}: {
  children: ReactNode;
  names: string[];
}) {
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const [empty, setEmpty] = useState(false);
  function filter() {
    if (!list.current) {
      return;
    }
    const query = search.current?.value.trim().toLowerCase() ?? "";
    const pkg = select.current?.value ?? "";
    // A shared note appears only once in the HTML, under its first package.
    // When filtering by package, give all matching rows one heading and count.
    let selectedBadge: HTMLElement | undefined;
    let total = 0;
    for (const group of list.current.querySelectorAll("section")) {
      let count = 0;
      for (const row of group.querySelectorAll("li")) {
        const visible = matchesNote(
          row.dataset.packages ?? "",
          row.dataset.version ?? "",
          row.textContent ?? "",
          pkg,
          query
        );
        row.hidden = !visible;
        if (visible) {
          count++;
        }
      }
      group.hidden = count === 0;
      const heading = group.querySelector("h3");
      const badge = heading?.querySelector<HTMLElement>("[data-count]");
      const label = heading?.querySelector<HTMLElement>("[data-package-name]");
      if (heading && badge && label) {
        heading.hidden = Boolean(pkg && selectedBadge);
        label.textContent = pkg || label.dataset.packageName || "";
        badge.textContent = String(count);
        if (pkg && count) {
          selectedBadge ??= badge;
        }
      } else if (badge) {
        badge.textContent = `${count} ${count === 1 ? "change" : "changes"}`;
      }
      total += count;
    }
    if (selectedBadge) {
      selectedBadge.textContent = String(total);
    }
    setEmpty(total === 0);
  }
  return (
    <div className="border-gray-300 border-t">
      <div className="flex flex-wrap gap-2 p-4 [@media(scripting:none)]:hidden">
        <label className="flex h-9 min-w-36 flex-1 items-center gap-2 rounded-lg border border-gray-400 bg-background-100 px-3 focus-within:ring-2 focus-within:ring-blue-700">
          <Search aria-hidden className="size-4 shrink-0 text-gray-900" />
          <input
            aria-label="Search changes"
            className="w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-gray-900"
            onChange={filter}
            placeholder="Search changes…"
            ref={search}
            type="search"
          />
        </label>
        <div className="relative h-9 max-w-full">
          <select
            aria-label="Filter by package"
            className="h-full max-w-full cursor-pointer appearance-none rounded-lg border border-gray-400 bg-background-100 pr-9 pl-3 text-sm"
            onChange={filter}
            ref={select}
          >
            <option value="">All packages</option>
            {names.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <ChevronDown
            aria-hidden
            className="pointer-events-none absolute top-2.5 right-3 size-4 text-gray-900"
          />
        </div>
      </div>
      {empty && (
        <output className="block px-4 pb-6 text-center text-gray-900 text-sm">
          No matching changes
        </output>
      )}
      <div ref={list}>{children}</div>
    </div>
  );
}
