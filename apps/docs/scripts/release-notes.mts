import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  buildReleases,
  type Commit,
  releaseCalendar,
} from "./release-history.mts";

const docs = resolve(import.meta.dirname, "..");
const root = resolve(docs, "../..");
const packages = resolve(root, "packages");
const files = readdirSync(packages)
  .map((dir) => resolve(packages, dir, "CHANGELOG.md"))
  .filter((file) => existsSync(file));
const changelogs = files.map((file) => readFileSync(file, "utf8"));

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trimEnd();
}

const prSuffix = / \(#(\d+)\)$/;
const conventionalPrefix = /^[a-z]+(?:\([^)]+\))?!?:\s*/i;

// Read only ancestors of the checked-out SHA. A build must not deepen or move the
// caller's checkout, especially when a publish step uses it after the docs build.
function readHistory() {
  const head = git(root, "rev-parse", "HEAD");
  const shallow = git(root, "rev-parse", "--is-shallow-repository") === "true";
  const temp = shallow
    ? mkdtempSync(resolve(tmpdir(), "chat-history-"))
    : undefined;
  try {
    if (temp) {
      // Fetch only at the shallow boundaries, since HEAD may be a local commit.
      // Run from the source directory with its remote config so relative URLs
      // and Git credentials work without passing the URL on the command line.
      const config = git(
        root,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "config"
      );
      const objects = git(
        root,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "objects"
      );
      const boundaries = git(root, "rev-list", "--max-parents=0", head).split(
        "\n"
      );
      git(temp, "init", "--bare", "--quiet");
      try {
        git(
          root,
          `--git-dir=${temp}`,
          "-c",
          `include.path=${config}`,
          "-c",
          "core.bare=true",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          "--refmap=",
          "origin",
          ...boundaries
        );
      } catch {
        throw new Error(
          "Cannot read the full changelog history. Build from a full Git checkout."
        );
      }
      // Only expose local objects after fetching, or Git may skip the boundary.
      writeFileSync(resolve(temp, "objects/info/alternates"), `${objects}\n`);
    }
    const cwd = temp ?? root;
    const log = git(
      cwd,
      "log",
      "--first-parent",
      "--diff-merges=first-parent",
      "--root",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--no-color",
      "--format=@%ct",
      "-U0",
      "-p",
      head,
      "--",
      "packages/chat/CHANGELOG.md",
      "packages/create-chat-sdk/CHANGELOG.md"
    );
    const commits = new Map<string, Commit>();
    for (const line of git(cwd, "log", "--format=%H %s", head).split("\n")) {
      const subject = line.slice(41);
      const title = subject
        .replace(prSuffix, "")
        .replace(conventionalPrefix, "");
      commits.set(line.slice(0, 7), {
        pr: subject.match(prSuffix)?.[1],
        title: title.charAt(0).toUpperCase() + title.slice(1),
      });
    }
    return { commits, calendar: releaseCalendar(log) };
  } finally {
    if (temp) {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}
const { calendar, commits } = readHistory();
const releases = buildReleases(changelogs, calendar, commits);
mkdirSync(resolve(docs, ".generated"), { recursive: true });
writeFileSync(
  resolve(docs, ".generated/release-index.json"),
  JSON.stringify(releases)
);
