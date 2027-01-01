export interface Publication {
  date: string;
  version: string;
}
export interface Commit {
  pr?: string;
  title: string;
}
export interface Change extends Commit {
  body: string;
  hash: string;
  packages: Record<string, string>;
}
interface Release extends Publication {
  changes: Map<string, Change>;
  packages: string[];
}

const sentenceEnd = /\. |\n/;
const levelHeading = /^### /m;
const bullet = /^- /m;
const notePrefix = /^([0-9a-f]{7,40}):\s*([\s\S]+)/;
const versionHeading = /^## (?=\d)/m;
const stableVersion = /^\d+\.\d+\.\d+$/;

function order(name: string) {
  if (name === "chat") {
    return 0;
  }
  return name === "create-chat-sdk" ? 1 : 2;
}

function summary(body: string) {
  return body.split(sentenceEnd)[0].replaceAll("`", "");
}

// Changesets repeats a note in each affected package, sometimes at different bump levels.
// A single commit can also contain multiple distinct changesets.
function addNotes(
  section: string,
  pkg: string,
  release: Release,
  commits: Map<string, Commit>
) {
  for (const part of section.split(levelHeading).slice(1)) {
    const level = part.split(" ")[0];
    for (const note of part.split(bullet).slice(1)) {
      const match = note.trim().match(notePrefix);
      if (!match) {
        continue;
      }
      const [, hash, body] = match;
      const key = `${hash}:${body}`;
      const meta = commits.get(hash.slice(0, 7));
      const change: Change = release.changes.get(key) ?? {
        hash,
        body,
        title: meta?.title || summary(body),
        pr: meta?.pr,
        packages: {},
      };
      change.packages[pkg] = level;
      release.changes.set(key, change);
    }
  }
}

function serialize({ changes, packages, ...info }: Release) {
  const notes = [...changes.values()];
  for (const same of Map.groupBy(notes, (n) => n.title).values()) {
    if (same.length > 1) {
      for (const note of same) {
        note.title = summary(note.body);
      }
    }
  }
  const adapters = packages
    .filter(
      (p) =>
        p.startsWith("@chat-adapter/") &&
        !p.startsWith("@chat-adapter/state-") &&
        ![
          "@chat-adapter/catalog",
          "@chat-adapter/shared",
          "@chat-adapter/tests",
        ].includes(p)
    )
    .map((name) => ({
      name,
      count: notes.filter((n) => name in n.packages).length,
    }))
    .filter((p) => p.count)
    .sort((a, b) => b.count - a.count)
    .slice(0, 4)
    .map((p) => p.name.slice("@chat-adapter/".length));
  return { ...info, packages, notes, adapters };
}

export function buildReleases(
  changelogs: string[],
  calendar: Map<string, Publication>,
  commits: Map<string, Commit>
) {
  const releases = new Map<string, Release>();
  const sources = changelogs.map((markdown) => {
    const [heading, ...sections] = markdown.split(versionHeading);
    return { name: heading.split("\n")[0].slice(2).trim(), sections };
  });
  for (const { name, sections } of sources.sort(
    (a, b) => order(a.name) - order(b.name)
  )) {
    const family = name === "create-chat-sdk" ? name : "chat";
    for (const section of sections) {
      const version = section.split("\n")[0].trim();
      if (!stableVersion.test(version)) {
        continue;
      }
      const publication = calendar.get(`${family}@${version}`);
      if (!publication || publication.date < "2026-02-23") {
        continue;
      }
      const release: Release = releases.get(publication.version) ?? {
        ...publication,
        packages: [],
        changes: new Map(),
      };
      release.packages.push(name);
      releases.set(publication.version, release);
      addNotes(section, name, release, commits);
    }
  }
  return [...releases.values()].filter((r) => r.changes.size).map(serialize);
}
