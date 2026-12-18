import { generateKeyPairSync } from "node:crypto";
import { createMockChatInstance, mockLogger } from "@chat-adapter/tests";
import { afterEach, expect, it, vi } from "vitest";
import issueOpened from "../fixtures/issue-opened.json";
import { createGitHubAdapter, type GitHubRawMessage } from "./index";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("uses the delivery's installation for users and the saved repository installation for subjects", async () => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const { pathname } = new URL(input);
    if (pathname.startsWith("/app/installations/")) {
      return Response.json({
        token: `test-${pathname.split("/")[3]}`,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const token = new Headers(init.headers).get("authorization")?.split(" ")[1];
    requests.push(`${init.method} ${pathname} ${token}`);
    return Response.json(
      pathname.startsWith("/user/") ? issueOpened.sender : issueOpened.issue
    );
  });
  const adapter = createGitHubAdapter({
    apiUrl: "https://github.test",
    appId: "12345",
    privateKey,
    botUserId: 777,
    webhookVerifier: () => true,
    logger: mockLogger,
  });
  const chat = createMockChatInstance();
  await adapter.initialize(chat);
  let user: ReturnType<typeof adapter.getUser> | undefined;
  vi.mocked(chat.processMessage).mockImplementation(() => {
    user = adapter.getUser("123");
    return Promise.resolve();
  });
  for (const [name, id] of [
    ["app", 101],
    ["other", 202],
  ] as const) {
    const repository = {
      ...issueOpened.repository,
      name,
      full_name: `acme/${name}`,
    };
    await adapter.handleWebhook(
      new Request("https://example.com/webhooks/github", {
        method: "POST",
        headers: { "x-github-event": "issues" },
        body: JSON.stringify({
          ...issueOpened,
          repository,
          installation: { id },
        }),
      })
    );
    expect
      .soft(await user)
      .toMatchObject({ userName: issueOpened.sender.login });
  }
  await expect(adapter.getUser("123")).resolves.toBeNull();
  const [, , message] = vi.mocked(chat.processMessage).mock.calls[0];
  if (typeof message === "function") {
    throw new Error("Expected a parsed issue");
  }
  expect
    .soft(await adapter.fetchSubject(message.raw as GitHubRawMessage))
    .toMatchObject({
      type: "issue",
      title: issueOpened.issue.title,
    });
  expect(requests).toEqual([
    "GET /user/123 test-101",
    "GET /user/123 test-202",
    "GET /repos/acme/app/issues/42 test-101",
  ]);
});
