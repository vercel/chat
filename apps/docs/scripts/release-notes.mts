import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  buildReleases,
  type Commit,
  type Publication,
} from "./release-history.mts";

const docs = resolve(import.meta.dirname, "..");
const root = resolve(docs, "../..");
const packages = resolve(root, "packages");
const files = readdirSync(packages)
  .map((dir) => resolve(packages, dir, "CHANGELOG.md"))
  .filter((file) => existsSync(file));
const changelogs = files.map((file) => readFileSync(file, "utf8"));

function git(...args: string[]) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return "";
  }
}

// The shallow boundary is not a release: its diff would date the entire archive to one day.
const log = git(
  "-c",
  "log.showRoot=false",
  "log",
  "--format=@%ct",
  "-U0",
  "-p",
  "--",
  "packages/chat/CHANGELOG.md",
  "packages/create-chat-sdk/CHANGELOG.md"
);
// These version sections were superseded on the same day before npm publication.
// Keep their changes visible even in checkouts missing the original release commits.
const calendar = new Map<string, Publication>([
  ["chat@4.28.0", { date: "2026-05-08", version: "4.28.0" }],
  ["chat@4.46.0", { date: "2026-12-08", version: "4.46.0" }],
  ["create-chat-sdk@0.7.2", { date: "2026-12-08", version: "4.46.0" }],
]);
for (const patch of log.split(/^@(?=\d+\n)/m)) {
  const timestamp = Number(patch.split("\n")[0]);
  const versions = [...patch.matchAll(/^\+## (\d+\.\d+\.\d+)$/gm)].map(
    (m) => m[1]
  );
  // Changesets writes the fixed SDK packages and the independently versioned CLI together.
  const sdk = patch.includes("+++ b/packages/chat/CHANGELOG.md")
    ? versions.shift()
    : undefined;
  if (sdk || versions.length) {
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
    const release = { date, version: sdk ?? `cli-${versions[0]}` };
    if (sdk) {
      calendar.set(`chat@${sdk}`, release);
    }
    for (const cli of versions) {
      calendar.set(`create-chat-sdk@${cli}`, release);
    }
  }
}

const commits = new Map<string, Commit>();
for (const line of git("log", "--format=%H %s").trim().split("\n")) {
  const subject = line.slice(41);
  const title = subject
    .replace(/ \(#\d+\)$/, "")
    .replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, "");
  commits.set(line.slice(0, 7), {
    pr: subject.match(/\(#(\d+)\)$/)?.[1],
    title: title.charAt(0).toUpperCase() + title.slice(1),
  });
}

const semver = /^\d+\.\d+\.\d+$/;
async function publishedTimes(name: string): Promise<Record<string, string>> {
  const response = await fetch(`https://registry.npmjs.org/${name}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(
      `Cannot read ${name} publication dates: ${response.status}`
    );
  }
  return (await response.json()).time;
}

// Previews and CI may have only the tip of the release branch. Never require npm to build offline.
if (git("rev-parse", "--is-shallow-repository").trim() !== "false") {
  try {
    const [sdk, cli] = await Promise.all([
      publishedTimes("chat"),
      publishedTimes("create-chat-sdk"),
    ]);
    for (const [version, time] of Object.entries(sdk)) {
      if (semver.test(version)) {
        calendar.set(`chat@${version}`, { version, date: time.slice(0, 10) });
      }
    }
    for (const [version, time] of Object.entries(cli)) {
      if (!semver.test(version)) {
        continue;
      }
      const date = time.slice(0, 10);
      const sameDay = Object.keys(sdk).filter(
        (v) => semver.test(v) && sdk[v].startsWith(date)
      );
      if (!calendar.has(`create-chat-sdk@${version}`)) {
        calendar.set(`create-chat-sdk@${version}`, {
          date,
          version: sameDay.length === 1 ? sameDay[0] : `cli-${version}`,
        });
      }
    }
  } catch (error) {
    console.warn("Using only locally dated changelog entries.", error);
  }
}

const target = resolve(docs, "public/api/release-notes");
mkdirSync(target, { recursive: true });
for (const file of readdirSync(target)) {
  if (/^(?:cli-)?\d+\.\d+\.\d+\.json$/.test(file)) {
    unlinkSync(resolve(target, file));
  }
}
mkdirSync(resolve(docs, ".generated"), { recursive: true });
const index = buildReleases(changelogs, calendar, commits).map(
  ({ notes, ...release }) => {
    writeFileSync(
      resolve(target, `${release.version}.json`),
      JSON.stringify(notes)
    );
    return { ...release, changes: notes.length };
  }
);
writeFileSync(
  resolve(docs, ".generated/release-index.json"),
  JSON.stringify(index)
);
