import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesNote } from "../lib/group-notes.mts";
import { buildReleases, releaseCalendar } from "./release-history.mts";

const sdk = { version: "5.0.0", date: "2026-06-15" };
const patch = { ...sdk, version: "5.0.1" };
const calendar = new Map([
  ["chat@5.0.0", sdk],
  ["chat@5.0.1", patch],
  ["create-chat-sdk@1.0.0", sdk],
]);
const commits = new Map([
  ["abcdef0", { title: "Allow attachments", pr: "42" }],
]);

test("counts a shared change once and retains each package bump and nested text", () => {
  const note = "- abcdef0: Send files.\n  - Keep the filename.";
  const [release] = buildReleases(
    [
      `# @chat-adapter/slack\n\n## 5.0.0\n\n### Patch Changes\n\n${note}\n- Updated dependencies [abcdef0]\n  - chat@5.0.0`,
      `# chat\n\n## 5.0.0\n\n### Minor Changes\n\n${note}`,
      "# @chat-adapter/teams\n\n## 5.0.0\n\n### Patch Changes\n\n- chat@5.0.0",
    ],
    calendar,
    commits
  );
  assert.equal(release.packages.length, 3);
  assert.deepEqual(release.adapters, ["slack"]);
  assert.deepEqual(release.notes, [
    {
      hash: "abcdef0",
      title: "Allow attachments",
      pr: "42",
      body: "Send files.\n  - Keep the filename.",
      packages: {
        chat: { level: "Minor", version: "5.0.0" },
        "@chat-adapter/slack": { level: "Patch", version: "5.0.0" },
      },
    },
  ]);
});

test("keeps distinct notes on one commit and groups a separately versioned CLI with its SDK release", () => {
  const [release] = buildReleases(
    [
      "# chat\n\n## 5.0.0\n\n### Minor Changes\n\n- abcdef0: Forward files. A second sentence.",
      "# create-chat-sdk\n\n## 1.0.0\n\n### Patch Changes\n\n- abcdef0: Scaffold bots. Another sentence.",
    ],
    calendar,
    commits
  );
  assert.deepEqual(
    release.notes.map((n) => n.title),
    ["Forward files", "Scaffold bots"]
  );
  assert.equal(release.version, sdk.version);
  assert.equal(release.notes[1].packages["create-chat-sdk"].version, "1.0.0");
  assert.equal(release.notes[0].packages.chat.version, "5.0.0");
});

test("preserves separate same-day versions and uses the note when commit history is missing", () => {
  const releases = buildReleases(
    [
      "# chat\n\n## 5.0.1\n\n### Patch Changes\n\n- 0123456: Fix replies.\n\n## 5.0.0\n\n### Minor Changes\n\n- abcdef0: Add replies.",
    ],
    calendar,
    new Map()
  );
  assert.deepEqual(
    releases.map((r) => r.version),
    ["5.0.1", "5.0.0"]
  );
  assert.equal(releases[0].date, releases[1].date);
  assert.equal(releases[0].notes[0].title, "Fix replies.");
  assert.equal(releases[0].notes[0].pr, undefined);
});

test("keeps launch notes without hashes and skips only dependency bullets", () => {
  const [release] = buildReleases(
    [
      `# @chat-adapter/telegram

## 5.0.0

### Minor Changes

- Initial Telegram adapter release.

### Patch Changes

- chat@5.0.0
- @chat-adapter/shared@5.0.0
- Updated dependencies [abcdef0]
  - chat@5.0.0
- Updated dependencies
  - @chat-adapter/shared@5.0.0`,
    ],
    calendar,
    commits
  );
  assert.equal(release?.notes.length, 1);
  assert.equal(release.notes[0].title, "Initial Telegram adapter release.");
  assert.equal(release.notes[0].hash, undefined);
  assert.equal(release.notes[0].pr, undefined);
});

test("filters by exact package, version and visible metadata", () => {
  const packages = "chat create-chat-sdk";
  const content = "Scaffold bots. create-chat-sdk@1.0.0 (patch) #42";
  assert.ok(
    matchesNote(packages, "v5.0.0", content, "create-chat-sdk", "1.0.0")
  );
  assert.ok(matchesNote(packages, "v5.0.0", content, "chat", "v5.0.0"));
  assert.ok(matchesNote(packages, "v5.0.0", content, "", "#42"));
  assert.ok(!matchesNote(packages, "v5.0.0", content, "create", ""));
  assert.ok(
    !matchesNote(packages, "v5.0.0", "Send a message", "", "undefined")
  );
  assert.ok(
    matchesNote(packages, "v5.0.0", "Return undefined", "", "undefined")
  );
});

test("derives UTC dates from version additions by file, not their position in the diff", () => {
  const history = releaseCalendar(`@1798812000
diff --git a/packages/create-chat-sdk/CHANGELOG.md b/packages/create-chat-sdk/CHANGELOG.md
+## 1.1.0
diff --git a/packages/chat/CHANGELOG.md b/packages/chat/CHANGELOG.md
+Correct the text of an existing version.
@1797241351
diff --git a/packages/create-chat-sdk/CHANGELOG.md b/packages/create-chat-sdk/CHANGELOG.md
+## 1.0.0
diff --git a/packages/chat/CHANGELOG.md b/packages/chat/CHANGELOG.md
+## 5.0.0`);
  assert.equal(history.has("chat@1.1.0"), false);
  assert.deepEqual(history.get("create-chat-sdk@1.1.0"), {
    date: "2027-01-01",
    version: "cli-1.1.0",
  });
  assert.deepEqual(history.get("create-chat-sdk@1.0.0"), {
    date: "2026-12-14",
    version: "5.0.0",
  });
  assert.deepEqual(
    history.get("chat@5.0.0"),
    history.get("create-chat-sdk@1.0.0")
  );
});

test("keeps new versions visible when Git metadata is unavailable", () => {
  const [release] = buildReleases(
    ["# chat\n\n## 6.0.0\n\n### Minor Changes\n\n- abcdef0: New release"],
    calendar,
    commits
  );
  assert.equal(release.date, "");
  assert.equal(release.version, "6.0.0");
  assert.equal(release.notes[0].body, "New release");
});

test("shared notes and tied adapter icons do not depend on directory order", () => {
  const files = ["slack", "discord"].map(
    (name) =>
      `# @chat-adapter/${name}\n\n## 5.0.0\n\n### Minor Changes\n\n- abcdef0: Same change.`
  );
  const [release] = buildReleases(files, calendar, commits);
  assert.deepEqual(release.adapters, ["discord", "slack"]);
  assert.deepEqual(
    release,
    buildReleases(files.reverse(), calendar, commits)[0]
  );
});

test("uses a shared changeset to avoid duplicate undated CLI notes without Git", () => {
  const body = "\n\n### Minor Changes\n\n- abcdef0: Forward files.";
  const result = buildReleases(
    [
      `# chat\n\n## 6.0.0${body}`,
      `# create-chat-sdk\n\n## 1.2.0${body}\n- 1234567: CLI-only change.`,
    ],
    new Map(),
    commits
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].notes.length, 2);
  assert.equal(result[0].notes[0].packages["create-chat-sdk"].version, "1.2.0");
});

test("a shallow SDK-only tip leaves the CLI with its earlier shared release", () => {
  const shared = "\n\n### Minor Changes\n\n- abcdef0: Shared feature.";
  const cli = `# create-chat-sdk\n\n## 0.9.0${shared}\n- 1234567: CLI change.`;
  const previous = `## 4.50.0${shared}`;
  const tip = "2027-01-01";
  const releases = buildReleases(
    [
      `# chat\n\n## 4.51.0\n\n### Minor Changes\n\n- 0123456: SDK only.\n\n${previous}`,
      cli,
    ],
    new Map(),
    commits,
    tip
  );
  assert.deepEqual(
    releases.map((r) => [r.version, r.date, r.packages, r.notes.length]),
    [
      ["4.51.0", tip, ["chat"], 1],
      ["4.50.0", "", ["chat", "create-chat-sdk"], 2],
    ]
  );
  const joint = buildReleases(
    [`# chat\n\n${previous}`, cli],
    new Map(),
    commits,
    tip
  );
  assert.equal(joint.length, 1);
  assert.equal(joint[0].date, tip);
});

test("a shallow release subject alone cannot join unrelated undated versions", () => {
  const releases = buildReleases(
    [
      "# chat\n\n## 4.51.0\n\n### Minor Changes\n\n- 0123456: SDK only.",
      "# create-chat-sdk\n\n## 0.9.0\n\n### Minor Changes\n\n- abcdef0: CLI only.",
    ],
    new Map(),
    commits,
    "2027-01-01"
  );
  assert.deepEqual(
    releases.map((r) => [r.version, r.date]),
    [
      ["4.51.0", ""],
      ["cli-0.9.0", ""],
    ]
  );
});
