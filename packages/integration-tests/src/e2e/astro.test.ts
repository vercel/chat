import { execFile } from "node:child_process";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dev } from "astro";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  createSlackEmulator,
  type SlackEmulatorHandle,
} from "../emulator/slack/utils";
import { createSignedSlackRequest } from "../replay-test-utils";
import { createSlackBlockActionsRequest } from "../slack-utils";

let cwd: string;
let server: Awaited<ReturnType<typeof dev>>;
let slack: SlackEmulatorHandle;

beforeAll(async () => {
  // Resolve the generated app's dependencies from the workspace, not npm.
  cwd = await mkdtemp(join(import.meta.dirname, "../../.astro-e2e-"));
  const cli = fileURLToPath(import.meta.resolve("create-chat-sdk"));
  await promisify(execFile)(
    process.execPath,
    [
      cli,
      "bot",
      "--framework",
      "astro",
      "--adapter",
      "slack",
      "memory",
      "--skip-install",
      "--no-git",
      "-yq",
    ],
    { cwd }
  );
  const root = join(cwd, "bot");
  await appendFile(
    join(root, "src/lib/bot.ts"),
    `
bot.onAction("approve", async ({ thread, value }) => {
  await thread?.post("Approved " + value);
});
`
  );
  slack = await createSlackEmulator();
  vi.stubEnv("SLACK_API_URL", slack.apiUrl);
  vi.stubEnv("SLACK_BOT_TOKEN", slack.botToken);
  vi.stubEnv("SLACK_SIGNING_SECRET", slack.signingSecret);
  vi.stubEnv("ASTRO_TELEMETRY_DISABLED", "1");
  vi.stubEnv("ASTRO_DISABLE_UPDATE_CHECK", "true");
  // Astro skips its HTTP middleware when it detects Vitest.
  vi.stubEnv("VITEST", undefined);
  server = await dev({
    root,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0 },
  });
}, 60_000);

afterAll(async () => {
  await server?.stop();
  vi.unstubAllEnvs();
  await Promise.all([
    slack?.close(),
    cwd && rm(cwd, { recursive: true, force: true }),
  ]);
});

async function deliver(request: Request) {
  const response = await fetch(
    `http://127.0.0.1:${server.address.port}/api/webhooks/slack`,
    {
      method: "POST",
      headers: request.headers,
      body: await request.text(),
      signal: AbortSignal.timeout(10_000),
    }
  );
  return { status: response.status, body: await response.text() };
}

function command() {
  const body = new URLSearchParams({
    channel_id: slack.channelId,
    command: "/hello",
    team_id: slack.teamId,
    user_id: slack.humanUserId,
  });
  return createSignedSlackRequest(
    body.toString(),
    "application/x-www-form-urlencoded"
  );
}

it("accepts signed Slack forms without browser origin headers", async () => {
  expect(await deliver(command())).toEqual({ status: 200, body: "" });
  const action = createSlackBlockActionsRequest(
    {
      actionId: "approve",
      actionValue: "ticket-42",
      channel: slack.channelId,
      messageTs: "1700000000.700001",
      userId: slack.humanUserId,
    },
    slack.signingSecret
  );
  expect(await deliver(action)).toEqual({ status: 200, body: "" });
  await expect
    .poll(() => slack.slackStore.messages.all(), { timeout: 5000 })
    .toMatchObject([
      { text: "Approved ticket-42", thread_ts: "1700000000.700001" },
    ]);
});

it("lets Slack reject unsigned forms without an Origin", async () => {
  const unsigned = command();
  unsigned.headers.delete("x-slack-signature");
  expect(await deliver(unsigned)).toEqual({
    status: 401,
    body: "Invalid signature",
  });
});

it("blocks cross-origin form posts before Slack handles them", async () => {
  const crossOrigin = command();
  crossOrigin.headers.set("origin", "https://other.example");
  expect(await deliver(crossOrigin)).toEqual({
    status: 403,
    body: "Cross-site POST form submissions are forbidden",
  });
});
