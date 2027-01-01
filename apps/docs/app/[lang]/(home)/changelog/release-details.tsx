import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { releaseLabel, type VersionedChange } from "@/lib/group-notes.mts";
import { ReleaseFilters } from "./release-filters";

function Notes({
  notes,
  multiple,
}: {
  notes: VersionedChange[];
  multiple: boolean;
}) {
  const names = [
    ...new Set(notes.flatMap((note) => Object.keys(note.packages))),
  ].sort();
  const groups = Map.groupBy(notes, (note) =>
    multiple ? note.version : Object.keys(note.packages)[0]
  );
  return (
    <ReleaseFilters names={names}>
      {Array.from(groups, ([name, items]) => (
        <section key={name}>
          <h3 className="flex items-center gap-2 border-gray-200 border-y bg-gray-100 px-4 py-2 font-medium font-mono text-[13px]">
            {multiple ? (
              releaseLabel(name)
            ) : (
              <span data-package-name={name}>{name}</span>
            )}
            {multiple ? (
              <span
                className="ml-auto font-normal font-sans text-gray-900 text-xs"
                data-count=""
              >
                {items.length} {items.length === 1 ? "change" : "changes"}
              </span>
            ) : (
              <span
                className="rounded-full bg-gray-300 px-1.5 font-sans text-gray-900 text-xs"
                data-count=""
              >
                {items.length}
              </span>
            )}
          </h3>
          <ul className="divide-y divide-gray-200 px-4">
            {items.map((note) => (
              <li
                className="relative text-sm"
                data-packages={Object.keys(note.packages).join(" ")}
                data-version={releaseLabel(note.version)}
                key={`${note.version}-${note.hash ?? ""}-${note.title}`}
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
                          {Object.keys(note.packages).join(" · ")}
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
                        .map(
                          ([p, { level, version }]) =>
                            `${p}@${version} (${level.toLowerCase()})`
                        )
                        .join(" · ")}
                    </p>
                  </div>
                </details>
                {(note.pr || note.hash) && (
                  <a
                    aria-label={
                      note.pr
                        ? `Pull request ${note.pr}`
                        : `Commit ${note.hash}`
                    }
                    className="absolute top-3 right-0 font-mono text-[13px] text-gray-900 hover:text-blue-900 hover:underline"
                    href={`https://github.com/vercel/chat/${note.pr ? `pull/${note.pr}` : `commit/${note.hash}`}`}
                  >
                    {note.pr ? `#${note.pr}` : note.hash}
                  </a>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </ReleaseFilters>
  );
}

export function ReleaseDetails({
  notes,
  multiple,
  packageCount,
  children,
}: {
  notes: VersionedChange[];
  multiple: boolean;
  packageCount: number;
  children: ReactNode;
}) {
  const changes = notes.length;
  return (
    <details className="group/release overflow-hidden rounded-xl border border-gray-300 bg-background-100">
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
      <Notes multiple={multiple} notes={notes} />
    </details>
  );
}
