import { ValidationError } from "@chat-adapter/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createGitHubAdapter, type GitHubArtifact } from "./index";

const pr = "github:acme/app:42";
const review = `${pr}:rc:99`;
const base = "https://github.test/repos/acme/app/pulls/42/artifacts";
const sha = "a".repeat(40);
const report: GitHubArtifact = {
  body: "## Passed",
  commit_oid: sha,
  created_at: null,
  creator: { id: 1, login: "bot" },
  id: 101,
  name: "Test results",
  number: 7,
  type: "generic",
  updated_at: null,
  updated_by_actor: null,
};

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const github = createGitHubAdapter({
    apiUrl: "https://github.test",
    token: "test-token",
    webhookSecret: "test-secret",
  });
  return { fetch, github };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("publishes Markdown from a review and replaces it by name on the PR", async () => {
  const { fetch, github } = setup();
  const updated = { ...report, body: "Updated", commit_oid: null };
  fetch
    .mockResolvedValueOnce(Response.json(report, { status: 201 }))
    .mockResolvedValueOnce(Response.json(updated));
  await expect(
    github.publishArtifact(review, {
      name: report.name,
      markdown: report.body,
      commitSha: sha,
    })
  ).resolves.toEqual(report);
  await expect(
    github.publishArtifact(pr, { name: report.name, markdown: updated.body })
  ).resolves.toEqual(updated);
  expect(
    fetch.mock.calls.map(([url, init]) => [
      url,
      init?.method,
      JSON.parse(String(init?.body)),
    ])
  ).toEqual([
    [
      `${base}/Test%20results`,
      "PUT",
      { type: "generic", body: report.body, commit_oid: sha },
    ],
    [`${base}/Test%20results`, "PUT", { type: "generic", body: updated.body }],
  ]);
});

it("sends the HTML format and propagates type conflicts", async () => {
  const { fetch, github } = setup();
  fetch.mockResolvedValueOnce(
    Response.json({ message: "Type conflict" }, { status: 409 })
  );
  await expect(
    github.publishArtifact(pr, { name: "Résumé", html: "<h1>Hi</h1>" })
  ).rejects.toMatchObject({ status: 409 });
  expect(fetch.mock.calls[0][0]).toBe(`${base}/R%C3%A9sum%C3%A9`);
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
    type: "embedded_html",
    body: "<h1>Hi</h1>",
  });
});

it("follows pagination links and forwards the commit filter", async () => {
  const { fetch, github } = setup();
  const next = `${base}?commit_oid=${sha}&page=2`;
  const other = { ...report, number: 8, commit_oid: null };
  fetch
    .mockResolvedValueOnce(
      Response.json([report], { headers: { link: `<${next}>; rel="next"` } })
    )
    .mockResolvedValueOnce(Response.json([other]));
  await expect(
    github.listArtifacts(review, { commitSha: sha })
  ).resolves.toEqual([report, other]);
  for (const [, init] of fetch.mock.calls) {
    expect(new Headers(init?.headers).get("x-github-api-version")).toBe(
      "2026-03-10"
    );
  }
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    `${base}?commit_oid=${sha}&per_page=100`,
    next,
  ]);
});

it("leaves commit selection to GitHub by default", async () => {
  const { fetch, github } = setup();
  fetch.mockResolvedValueOnce(Response.json([]));
  await expect(github.listArtifacts(pr)).resolves.toEqual([]);
  expect(fetch).toHaveBeenCalledWith(
    `${base}?per_page=100`,
    expect.objectContaining({ method: "GET" })
  );
});

it("reads the artifact by number, not the versions or global ID", async () => {
  const { fetch, github } = setup();
  fetch.mockResolvedValueOnce(
    Response.json({ artifact: report, versions: [], has_next_page: false })
  );
  await expect(github.getArtifact(pr, report.number)).resolves.toEqual(report);
  expect(fetch).toHaveBeenCalledWith(
    `${base}/7?per_page=1`,
    expect.objectContaining({ method: "GET" })
  );
});

it.each([
  [7, "7"],
  ["Test results", "Test%20results"],
] as const)("deletes %s on the parent PR", async (identifier, path) => {
  const { fetch, github } = setup();
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await expect(
    github.deleteArtifact(review, identifier)
  ).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledWith(
    `${base}/${path}`,
    expect.objectContaining({ method: "DELETE" })
  );
});

it.each([
  "github:acme/app:issue:42",
  "github:acme/app:0",
])("rejects invalid PR targets before sending any request: %s", async (threadId) => {
  const { fetch, github } = setup();
  await expect(
    github.publishArtifact(threadId, { name: "Tests", markdown: "ok" })
  ).rejects.toThrow(ValidationError);
  await expect(github.listArtifacts(threadId)).rejects.toThrow(ValidationError);
  await expect(github.getArtifact(threadId, 7)).rejects.toThrow(
    ValidationError
  );
  await expect(github.deleteArtifact(threadId, 7)).rejects.toThrow(
    ValidationError
  );
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  "",
  "..",
  "a/b",
  "a".repeat(232),
  "007",
  0,
  -1,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
])("rejects invalid or ambiguous identifiers: %s", async (identifier) => {
  const { fetch, github } = setup();
  const operation =
    typeof identifier === "number"
      ? github.getArtifact(pr, identifier)
      : github.publishArtifact(pr, { name: identifier, markdown: "ok" });
  await expect(operation).rejects.toThrow(ValidationError);
  await expect(github.deleteArtifact(pr, identifier)).rejects.toThrow(
    ValidationError
  );
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects missing or conflicting formats from JavaScript callers", async () => {
  const { fetch, github } = setup();
  // @ts-expect-error A report must specify its format.
  await expect(github.publishArtifact(pr, { name: "Tests" })).rejects.toThrow(
    ValidationError
  );
  await expect(
    // @ts-expect-error A report cannot use both formats.
    github.publishArtifact(pr, { name: "Tests", markdown: "ok", html: "ok" })
  ).rejects.toThrow(ValidationError);
  expect(fetch).not.toHaveBeenCalled();
});
