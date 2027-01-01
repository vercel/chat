import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  buildReleases,
  type Commit,
  type Publication,
  releaseCalendar,
} from "./release-history.mts";

const docs = resolve(import.meta.dirname, "..");
const root = resolve(docs, "../..");
const packages = resolve(root, "packages");
const changelogs = readdirSync(packages)
  .map((dir) => resolve(packages, dir, "CHANGELOG.md"))
  .filter((file) => existsSync(file))
  .map((file) => readFileSync(file, "utf8"));

// Git is local enrichment only. Never fetch history or require a remote to build the site.
function git(...args: string[]) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    }).trimEnd();
  } catch {
    return "";
  }
}

const snapshot = resolve(docs, "scripts/release-metadata.json");
const refresh = process.argv.includes("--refresh-metadata");
const shallow = git("rev-parse", "--is-shallow-repository") !== "false";
if (refresh && shallow) {
  throw new Error("Refresh the metadata only from a full checkout.");
}
const saved: {
  calendar: Record<string, Publication>;
  subjects: Record<string, string>;
} = refresh
  ? { calendar: {}, subjects: {} }
  : JSON.parse(readFileSync(snapshot, "utf8"));
const calendar = new Map(Object.entries(saved.calendar));
const subjects = new Map(Object.entries(saved.subjects));
// A shallow boundary has no visible parent. Its synthetic root diff would
// incorrectly date every existing version to the oldest available commit.
const log = git(
  "-c",
  `log.showRoot=${!shallow}`,
  "log",
  "--first-parent",
  "--diff-merges=first-parent",
  "--no-ext-diff",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--no-color",
  "--format=@%ct",
  "-U0",
  "-p",
  "HEAD",
  "--",
  "packages/chat/CHANGELOG.md",
  "packages/create-chat-sdk/CHANGELOG.md"
);
for (const [name, release] of releaseCalendar(log)) {
  calendar.set(name, release);
}
// A depth-one release build can still identify its own version commit, even
// when the parent needed for a diff is unavailable. Never redate the archive.
if (shallow) {
  const tip = git("log", "-1", "--format=%ct %s", "HEAD").match(
    /^(\d+) chore\(release\): version packages(?: \(#\d+\))?$/i
  );
  if (tip) {
    const date = new Date(Number(tip[1]) * 1000).toISOString().slice(0, 10);
    let sdk: string | undefined;
    for (const name of ["chat", "create-chat-sdk"]) {
      const version = changelogs
        .find((file) => file.startsWith(`# ${name}\n`))
        ?.match(/^## (\d+\.\d+\.\d+)$/m)?.[1];
      if (!version || calendar.has(`${name}@${version}`)) {
        continue;
      }
      if (name === "chat") {
        sdk = version;
      }
      calendar.set(`${name}@${version}`, {
        date,
        version: sdk ?? `cli-${version}`,
      });
    }
  }
}
for (const line of git(
  "log",
  "--format=%H %s",
  "HEAD",
  "--",
  ".changeset"
).split("\n")) {
  if (line) {
    subjects.set(line.slice(0, 7), line.slice(41));
  }
}
const commits = new Map<string, Commit>();
for (const [hash, subject] of subjects) {
  const title = subject
    .replace(/ \(#\d+\)$/, "")
    .replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, "");
  commits.set(hash, {
    pr: subject.match(/\(#(\d+)\)$/)?.[1],
    title: title.charAt(0).toUpperCase() + title.slice(1),
  });
}
const releases = buildReleases(changelogs, calendar, commits);
// Optional maintenance only, never part of a build. Store metadata, not note bodies.
if (refresh) {
  if (!(log && subjects.size) || releases.some((r) => !r.date)) {
    throw new Error("Incomplete local history.");
  }
  const data = {
    calendar: Object.fromEntries(calendar),
    subjects: Object.fromEntries(subjects),
  };
  writeFileSync(snapshot, `${JSON.stringify(data, null, 2)}\n`);
}
mkdirSync(resolve(docs, ".generated"), { recursive: true });
writeFileSync(
  resolve(docs, ".generated/release-index.json"),
  JSON.stringify(releases)
);
