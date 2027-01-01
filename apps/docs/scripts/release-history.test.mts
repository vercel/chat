import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesNote } from "../lib/group-notes.mts";
import { buildReleases } from "./release-history.mts";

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
      "# chat\n\n## 5.0.1\n\n### Patch Changes\n\n- 0123456: Fix replies.\n\n## 5.0.0\n\n### Minor Changes\n\n- abcdef0: Add replies.\n\n## 4.0.0\n\n### Patch Changes\n\n- 9876543: No known date.",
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
