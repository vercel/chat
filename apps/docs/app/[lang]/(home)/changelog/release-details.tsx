import { Markdown, type MarkdownProps } from "fumadocs-core/content";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { releaseLabel, type VersionedChange } from "@/lib/group-notes.mts";
import { ReleaseFilters } from "./release-filters";
import styles from "./release-notes.module.css";

// Changelog Markdown is prose, not MDX. Don't load embedded images or run raw HTML.
const safeLink = /^(https?:\/\/|mailto:|#|\/(?![/\\]))/i;
const components: MarkdownProps["components"] = {
  a: ({ href, children }) =>
    href && safeLink.test(href) ? <a href={href}>{children}</a> : children,
  img: ({ alt }) => alt ?? null,
};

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
    <div className="border-gray-300 border-t">
      <ReleaseFilters names={names} />
      <div className={styles.groups}>
        {Array.from(groups, ([name, items]) => (
          <section key={name}>
            <h3>
              {multiple ? (
                releaseLabel(name)
              ) : (
                <span data-package-name={name}>{name}</span>
              )}
              <span data-count="">
                {items.length}
                {multiple && (items.length === 1 ? " change" : " changes")}
              </span>
            </h3>
            <ul>
              {items.map((note) => (
                <li
                  data-packages={Object.keys(note.packages).join(" ")}
                  data-version={releaseLabel(note.version)}
                  key={`${note.version}-${note.hash ?? ""}-${note.body}`}
                >
                  <details>
                    <summary>
                      {note.title}
                      {multiple && (
                        <small>{Object.keys(note.packages).join(" · ")}</small>
                      )}
                    </summary>
                    <div>
                      <Markdown components={components}>
                        {note.body.replaceAll("\n  ", "\n")}
                      </Markdown>
                      <small>
                        {Object.entries(note.packages)
                          .map(
                            ([p, { level, version }]) =>
                              `${p}@${version} (${level.toLowerCase()})`
                          )
                          .join(" · ")}
                      </small>
                    </div>
                  </details>
                  {(note.pr || note.hash) && (
                    <a
                      aria-label={
                        note.pr
                          ? `Pull request ${note.pr}`
                          : `Commit ${note.hash}`
                      }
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
      </div>
    </div>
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
