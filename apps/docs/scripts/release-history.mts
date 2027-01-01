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
  hash?: string;
  packages: Record<string, { level: string; version: string }>;
}
interface Release extends Publication {
  changes: Map<string, Change>;
  packages: string[];
}

const patchStart = /^@(?=\d+\n)/m;
const fileStart = /^diff --git /m;
const addedVersion = /^\+## (\d+\.\d+\.\d+)$/gm;

// First-parent diffs date a version to the commit that brought it onto the
// release branch. Only group the CLI with an SDK version added in that diff.
export function releaseCalendar(log: string) {
  const calendar = new Map<string, Publication>();
  for (const patch of log.split(patchStart).slice(1)) {
    const [stamp, ...files] = patch.split(fileStart);
    const date = new Date(Number(stamp.trim()) * 1000)
      .toISOString()
      .slice(0, 10);
    const versions = (name: string) => {
      const diff =
        files.find((file) =>
          file.startsWith(`a/packages/${name}/CHANGELOG.md `)
        ) ?? "";
      return [...diff.matchAll(addedVersion)].map((match) => match[1]);
    };
    const sdk = versions("chat");
    for (const version of sdk) {
      calendar.set(`chat@${version}`, { date, version });
    }
    for (const cli of versions("create-chat-sdk")) {
      calendar.set(`create-chat-sdk@${cli}`, {
        date,
        version: sdk[0] ?? `cli-${cli}`,
      });
    }
  }
  return calendar;
}

const sentenceEnd = /\. |\n/;
const levelHeading = /^### /m;
const bullet = /^- /m;
const notePrefix = /^([0-9a-f]{7,40}):\s*([\s\S]+)/;
const dependencyUpdate =
  /^Updated dependencies(?: \[[a-f0-9]{7,40}\])?(?:\n|$)/;
const dependencyVersion =
  /^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?(?:\n|$)/;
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
  version: string,
  release: Release,
  commits: Map<string, Commit>
) {
  for (const part of section.split(levelHeading).slice(1)) {
    const level = part.split(" ")[0];
    for (const note of part.split(bullet).slice(1)) {
      const text = note.trim();
      if (
        !text ||
        dependencyUpdate.test(text) ||
        dependencyVersion.test(text)
      ) {
        continue;
      }
      const match = text.match(notePrefix);
      const hash = match?.[1];
      const body = match?.[2] ?? text;
      const key = `${hash ?? ""}:${body}`;
      const meta = hash ? commits.get(hash.slice(0, 7)) : undefined;
      const change: Change = release.changes.get(key) ?? {
        hash,
        body,
        title: meta?.title || summary(body),
        pr: meta?.pr,
        packages: {},
      };
      change.packages[pkg] = { level, version };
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
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "en"))
    .slice(0, 4)
    .map((p) => p.name.slice("@chat-adapter/".length));
  return { ...info, packages, notes, adapters };
}

function collectReleases(
  changelogs: string[],
  calendar: Map<string, Publication>,
  commits: Map<string, Commit>
) {
  const releases = new Map<string, Release>();
  const latest = new Map<string, string>();
  const sources = changelogs.map((markdown) => {
    const [heading, ...sections] = markdown.split(versionHeading);
    return { name: heading.split("\n")[0].slice(2).trim(), sections };
  });
  for (const { name, sections } of sources.sort(
    (a, b) =>
      order(a.name) - order(b.name) || a.name.localeCompare(b.name, "en")
  )) {
    const family = name === "create-chat-sdk" ? name : "chat";
    for (const section of sections) {
      const version = section.split("\n")[0].trim();
      if (!stableVersion.test(version)) {
        continue;
      }
      if (name === family && !latest.has(family)) {
        latest.set(family, family === "chat" ? version : `cli-${version}`);
      }
      // An undated version still has useful notes. Keep it separate rather
      // than dropping it or substituting the build date.
      const publication = calendar.get(`${family}@${version}`) ?? {
        date: "",
        version: family === "chat" ? version : `cli-${version}`,
      };
      if (publication.date && publication.date < "2026-02-23") {
        continue;
      }
      const release: Release = releases.get(publication.version) ?? {
        ...publication,
        packages: [],
        changes: new Map(),
      };
      release.packages.push(name);
      releases.set(publication.version, release);
      addNotes(section, name, version, release, commits);
    }
  }
  return { releases, latest };
}

export function buildReleases(
  changelogs: string[],
  calendar: Map<string, Publication>,
  commits: Map<string, Commit>,
  tipDate?: string
) {
  const { releases, latest } = collectReleases(changelogs, calendar, commits);
  const inferred = new Map<string, Publication>();
  // Without Git, a changeset shared by the CLI and SDK identifies their common batch.
  for (const cli of releases.values()) {
    if (cli.date || !cli.version.startsWith("cli-")) {
      continue;
    }
    const shared = [...cli.changes.keys()].filter(
      (key) => !key.startsWith(":")
    );
    const matches = [...releases.values()].filter(
      (r) =>
        !r.version.startsWith("cli-") &&
        shared.some((key) => r.changes.has(key))
    );
    if (matches.length !== 1) {
      continue;
    }
    const [sdk] = matches;
    inferred.set(`create-chat-sdk@${cli.version.slice(4)}`, {
      date: sdk.date,
      version: sdk.version,
    });
    if (latest.get("create-chat-sdk") === cli.version) {
      // A CLI matched to an older SDK cannot be part of the newest SDK batch.
      latest.delete("create-chat-sdk");
    }
  }
  // When both tips are unknown and unrelated, we cannot tell which changed.
  // Leave their dates blank instead of treating them as a joint release.
  const candidates = [...latest.values()].filter(
    (version) => releases.get(version)?.date === ""
  );
  // Assemble shared changes in the same order as a full checkout.
  const batches = inferred.size
    ? collectReleases(changelogs, new Map([...calendar, ...inferred]), commits)
        .releases
    : releases;
  if (tipDate && candidates.length === 1) {
    const batch = batches.get(candidates[0]);
    if (batch) {
      batch.date = tipDate;
    }
  }
  return [...batches.values()].filter((r) => r.changes.size).map(serialize);
}

export type ReleaseIndex = ReturnType<typeof buildReleases>;
