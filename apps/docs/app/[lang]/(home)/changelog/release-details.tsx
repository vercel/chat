"use client";

import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { type ReactNode, useState } from "react";

import type { Change } from "@/scripts/release-history.mts";

type VersionedChange = Change & { version: string };

function releaseLabel(version: string) {
  return version.startsWith("cli-")
    ? `create-chat-sdk@${version.slice(4)}`
    : `v${version}`;
}

function Notes({
  notes,
  multiple,
}: {
  notes: VersionedChange[];
  multiple: boolean;
}) {
  const [query, setQuery] = useState("");
  const [pkg, setPkg] = useState("");
  const names = [
    ...new Set(notes.flatMap((note) => Object.keys(note.packages))),
  ];
  const search = query.trim().toLowerCase();
  const filtered = notes.filter(
    (note) =>
      (!pkg || pkg in note.packages) &&
      `${releaseLabel(note.version)} ${note.title} ${note.body} ${Object.keys(note.packages).join(" ")} #${note.pr}`
        .toLowerCase()
        .includes(search)
  );
  const groups = Map.groupBy(filtered, (note) =>
    multiple ? note.version : pkg || Object.keys(note.packages)[0]
  );
  return (
    <div className="border-gray-300 border-t">
      <div className="flex flex-wrap gap-2 p-4">
        <label className="flex h-9 min-w-36 flex-1 items-center gap-2 rounded-lg border border-gray-400 bg-background-100 px-3 focus-within:ring-2 focus-within:ring-blue-700">
          <Search aria-hidden className="size-4 shrink-0 text-gray-900" />
          <input
            aria-label="Search changes"
            className="w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-gray-900"
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search changes…"
            type="search"
            value={query}
          />
        </label>
        <div className="relative h-9 max-w-full">
          <select
            aria-label="Filter by package"
            className="h-full max-w-full cursor-pointer appearance-none rounded-lg border border-gray-400 bg-background-100 pr-9 pl-3 text-sm"
            onChange={(e) => setPkg(e.target.value)}
            value={pkg}
          >
            <option value="">All packages</option>
            {names.sort().map((name) => (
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
      {filtered.length === 0 && (
        <output className="block px-4 pb-6 text-center text-gray-900 text-sm">
          No matching changes
        </output>
      )}
      {Array.from(groups, ([name, items]) => (
        <section key={name}>
          <h3 className="flex items-center gap-2 border-gray-200 border-y bg-gray-100 px-4 py-2 font-medium font-mono text-[13px]">
            {multiple ? releaseLabel(name) : name}
            {multiple ? (
              <span className="ml-auto font-normal font-sans text-gray-900 text-xs">
                {items.length} {items.length === 1 ? "change" : "changes"}
              </span>
            ) : (
              <span className="rounded-full bg-gray-300 px-1.5 font-sans text-gray-900 text-xs">
                {items.length}
              </span>
            )}
          </h3>
          <ul className="divide-y divide-gray-200 px-4">
            {items.map((note) => (
              <li
                className="relative text-sm"
                key={`${note.version}-${note.hash}-${note.body}`}
              >
                <details className="group/item">
                  <summary className="flex cursor-pointer list-none items-start gap-2 py-3 pr-16 text-gray-1000 hover:text-gray-900 [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-gray-900 group-open/item:rotate-90"
                    />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {note.title}
                      {multiple && (
                        <span className="mt-0.5 block font-mono text-gray-900 text-xs">
                          {pkg || Object.keys(note.packages)[0]}
                        </span>
                      )}
                    </span>
                  </summary>
                  <div className="space-y-2 pb-4 pl-6 text-gray-900 text-sm leading-relaxed [overflow-wrap:anywhere]">
                    <p className="whitespace-pre-line">
                      {note.body
                        .split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
                        .map((part, i) => {
                          if (i % 2 === 0) {
                            return part;
                          }
                          if (part.startsWith("**")) {
                            return (
                              <strong key={`${i}-${part}`}>
                                {part.slice(2, -2)}
                              </strong>
                            );
                          }
                          return (
                            <code
                              className="rounded bg-gray-200 px-1 py-0.5 text-[13px] text-gray-1000"
                              key={`${i}-${part}`}
                            >
                              {part.slice(1, -1)}
                            </code>
                          );
                        })}
                    </p>
                    <p className="font-mono text-xs">
                      {Object.entries(note.packages)
                        .map(([p, level]) => `${p} (${level.toLowerCase()})`)
                        .join(" · ")}
                    </p>
                  </div>
                </details>
                <a
                  aria-label={
                    note.pr ? `Pull request ${note.pr}` : `Commit ${note.hash}`
                  }
                  className="absolute top-3 right-0 font-mono text-[13px] text-gray-900 hover:text-blue-900 hover:underline"
                  href={`https://github.com/vercel/chat/${note.pr ? `pull/${note.pr}` : `commit/${note.hash}`}`}
                >
                  {note.pr ? `#${note.pr}` : note.hash}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function ReleaseDetails({
  versions,
  changes,
  packageCount,
  children,
}: {
  versions: string[];
  changes: number;
  packageCount: number;
  children: ReactNode;
}) {
  const [notes, setNotes] = useState<VersionedChange[]>();
  const [error, setError] = useState(false);
  async function load() {
    setError(false);
    try {
      const batches = await Promise.all(
        versions.map(async (version) => {
          const response = await fetch(`/api/release-notes/${version}.json`);
          if (!response.ok) {
            throw new Error("Unable to load notes");
          }
          const entries: Change[] = await response.json();
          return entries.map((entry) => ({ ...entry, version }));
        })
      );
      setNotes(batches.flat());
    } catch {
      setError(true);
    }
  }
  return (
    <details
      className="group/release overflow-hidden rounded-xl border border-gray-300 bg-background-100"
      onToggle={(e) => {
        if (e.currentTarget.open && !notes) {
          load();
        }
      }}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3.5 text-sm transition-colors hover:bg-gray-100 focus-visible:outline-offset-[-3px] [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-gray-900 transition-transform group-open/release:rotate-90"
        />
        <span>
          <span className="font-medium">
            <span className="group-open/release:hidden">
              View {changes > 1 ? "all " : ""}
            </span>
            {changes > 1 ? `${changes} changes` : "1 change"}
          </span>{" "}
          <span className="text-gray-900">
            {packageCount > 1
              ? `across ${packageCount} packages`
              : "in 1 package"}
          </span>
        </span>
        {children}
      </summary>
      {notes && <Notes multiple={versions.length > 1} notes={notes} />}
      {error && (
        <button className="p-4 text-sm underline" onClick={load} type="button">
          Try loading changes again
        </button>
      )}
      {!(notes || error) && (
        <output className="block p-4 text-gray-900 text-sm">
          Loading changes…
        </output>
      )}
    </details>
  );
}
