import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  createSlackEmulator,
  postAsHuman,
  type SlackEmulatorHandle,
} from "../emulator/slack/utils";
import { createSlackEvent, createSlackWebhookRequest } from "../slack-utils";

const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const originPattern = /http:\/\/127\.0\.0\.1:\d+(?=\s)/;
let slack: SlackEmulatorHandle;
let cwd: string;
let server: ChildProcess;
let webhook: string;

beforeAll(async () => {
  slack = await createSlackEmulator();
  // Build in a disposable sibling so Next can resolve the workspace packages.
  cwd = await mkdtemp(join(import.meta.dirname, "../../.next-e2e-"));
  await cp(join(import.meta.dirname, "next-app"), cwd, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    SLACK_API_URL: slack.apiUrl,
    SLACK_BOT_TOKEN: slack.botToken,
    SLACK_SIGNING_SECRET: slack.signingSecret,
  };
  await promisify(execFile)(process.execPath, [next, "build"], {
    cwd,
    env,
    timeout: 90_000,
  });
  const child = spawn(
    process.execPath,
    [next, "start", "-H", "127.0.0.1", "-p", "0"],
    {
      cwd,
      env,
      stdio: ["ignore", "pipe", "inherit"],
    }
  );
  server = child;
  await once(child, "spawn");
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  const origin = await vi.waitUntil(() => {
    if (child.exitCode !== null || child.signalCode) {
      throw new Error(`Next.js exited during startup: ${output}`);
    }
    return output.match(originPattern)?.[0];
  }, 15_000);
  webhook = `${origin}/api/webhooks/slack`;
}, 120_000);

afterAll(async () => {
  if (server?.kill()) {
    const force = setTimeout(() => server.kill("SIGKILL"), 3000);
    await once(server, "close");
    clearTimeout(force);
  }
  await Promise.all([
    slack?.close(),
    cwd && rm(cwd, { recursive: true, force: true }),
  ]);
});

beforeEach(() => slack.reset());

async function deliver(
  text: string,
  {
    threadTs,
    secret = slack.signingSecret,
  }: { threadTs?: string; secret?: string } = {}
) {
  const { channel, ts } = await postAsHuman(slack, { text, threadTs });
  const event = createSlackEvent({
    channel,
    messageTs: ts,
    threadTs: threadTs ?? ts,
    userId: slack.humanUserId,
    teamId: slack.teamId,
    text,
    type: threadTs ? "message" : "app_mention",
  });
  const signed = createSlackWebhookRequest(event, secret);
  const response = await fetch(webhook, {
    method: signed.method,
    headers: signed.headers,
    body: await signed.text(),
    signal: AbortSignal.timeout(10_000),
  });
  return { ts, status: response.status, body: await response.text() };
}

function replies() {
  return slack.slackStore.messages
    .all()
    .filter((m) => m.user === slack.botUserId);
}

it("rejects a Slack mention signed with the wrong secret", async () => {
  const ack = await deliver(`<@${slack.botUserId}> hello`, { secret: "wrong" });
  expect(ack).toMatchObject({ status: 401, body: "Invalid signature" });
});

it("acknowledges Slack before the handler completes and follows the thread across requests", async () => {
  const ack = await deliver(`<@${slack.botUserId}> hello`);
  expect(ack).toMatchObject({ status: 200, body: "ok" });
  expect(replies()).toHaveLength(0);

  const release = await fetch(webhook, {
    method: "PUT",
    signal: AbortSignal.timeout(10_000),
  });
  expect(release.status).toBe(204);
  const thread = { channel_id: slack.channelId, thread_ts: ack.ts };
  expect(replies()).toMatchObject([{ ...thread, text: "Listening" }]);

  const followUp = await deliver("still here?", { threadTs: ack.ts });
  expect(followUp.status).toBe(200);
  await expect.poll(replies, { timeout: 5000 }).toMatchObject([
    { ...thread, text: "Listening" },
    { ...thread, text: "Heard: still here?" },
  ]);
});
