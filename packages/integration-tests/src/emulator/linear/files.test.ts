import { once } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { createLinearAdapter } from "@chat-adapter/linear";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createServer, serve } from "@emulators/core";
import {
  getLinearStore,
  linearPlugin,
  seedFromConfig,
} from "@emulators/linear";
import { AgentActivityType, LinearClient } from "@linear/sdk";
import { attachmentToFile, Chat, type Message } from "chat";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWaitUntilTracker } from "../../test-scenarios";

const ISSUE = "3f0c2f4e-5d4b-4d0e-9a51-0b6f6f0d7c11";
const TOKEN = "lin_agent";

/** The emulator has no file storage, so this adds Linear's upload and download protocol. */
function createStorage() {
  const stored = new Map<string, { bytes: Buffer; type: string }>();
  const downloads: (string | undefined)[] = [];
  vi.spyOn(https, "request").mockImplementation(((
    url: URL,
    options: { headers: Record<string, string> },
    done: (response: unknown) => void
  ) => {
    const { authorization } = options.headers;
    downloads.push(authorization);
    const file = stored.get(url.pathname);
    const allowed = file && authorization === `Bearer ${TOKEN}`;
    done(
      Object.assign(Readable.from([allowed ? file.bytes : ""]), {
        headers: { "content-type": file?.type },
        statusCode: allowed ? 200 : 401,
      })
    );
    return { end() {}, on() {} };
  }) as never);
  syncBuiltinESMExports();
  onTestFinished(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });
  return {
    downloads,
    stored,
    async handle(request: Request, baseUrl: string) {
      const { pathname } = new URL(request.url);
      if (request.method === "PUT") {
        stored.set(pathname, {
          bytes: Buffer.from(await request.arrayBuffer()),
          type: request.headers.get("content-type") ?? "",
        });
        return new Response();
      }
      const body = await request
        .clone()
        .json()
        .catch(() => ({}));
      if (!body.query?.includes("fileUpload(")) {
        return;
      }
      const path = `/org/${stored.size}`;
      return Response.json({
        data: {
          fileUpload: {
            success: true,
            lastSyncId: 1,
            uploadFile: {
              assetUrl: `https://uploads.linear.app${path}`,
              uploadUrl: `${baseUrl}${path}`,
              contentType: body.variables.contentType,
              filename: body.variables.filename,
              size: body.variables.size,
              headers: [],
            },
          },
        },
      });
    },
  };
}

it("forwards a file from a prompt that waited in the queue", async () => {
  const storage = createStorage();
  const { app, store } = createServer(linearPlugin);
  const tracker = createWaitUntilTracker();
  const writes: (string | null)[] = [];
  let baseUrl = "";
  const server = serve({
    port: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname === "/webhook") {
        return await chat.webhooks.linear(request, {
          waitUntil: tracker.waitUntil,
          propagateHandlerErrors: true,
        });
      }
      const handled = await storage.handle(request, baseUrl);
      if (handled) {
        writes.push(request.headers.get("authorization"));
      }
      return handled ?? (await app.fetch(request));
    },
  });
  onTestFinished(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected the Linear emulator to listen on a TCP port");
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
  const apiUrl = `${baseUrl}/graphql`;
  linearPlugin.seed?.(store, baseUrl);
  seedFromConfig(store, baseUrl, {
    issues: [{ id: ISSUE, team: "ENG", title: "Broken chart" }],
    oauth_apps: [
      {
        client_id: "client",
        client_secret: "secret",
        name: "FileBot",
        redirect_uris: [],
        actor: "app",
        assignable: true,
        mentionable: true,
      },
    ],
    tokens: [{ token: TOKEN, type: "oauth_access", app: "client" }],
    webhooks: [
      {
        url: `${baseUrl}/webhook`,
        resource_types: ["AgentSessionEvent"],
        secret: "hook",
      },
    ],
  });
  const db = getLinearStore(store);
  const organizationId = db.organizations.all()[0].linear_id;
  const human = new LinearClient({ apiUrl, apiKey: "lin_test_admin" });
  const botUserId = (
    await new LinearClient({ apiUrl, accessToken: TOKEN }).viewer
  ).id;
  const adapter = createLinearAdapter({
    apiUrl,
    clientId: "client",
    clientSecret: "secret",
    mode: "agent-sessions",
    userName: "FileBot",
    webhookSecret: "hook",
  });
  // Redis and Postgres store queued messages as JSON, which drops fetchData.
  const state = createMemoryState();
  const enqueue = state.enqueue.bind(state);
  state.enqueue = (key, entry, limit) =>
    enqueue(key, JSON.parse(JSON.stringify(entry)), limit);
  const chat = new Chat({
    userName: "FileBot",
    adapters: { linear: adapter },
    concurrency: "queue",
    logger: "silent",
    state,
  });
  await chat.initialize();
  onTestFinished(() => chat.shutdown());
  await adapter.setInstallation(organizationId, {
    accessToken: TOKEN,
    botUserId,
    expiresAt: null,
    organizationId,
  });

  const png = Buffer.from("screenshot");
  storage.stored.set("/org/pasted", { bytes: png, type: "image/png" });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let received: Message | undefined;
  const posted: string[] = [];
  chat.onNewMention(async (thread) => {
    await thread.subscribe();
    await held;
  });
  chat.onSubscribedMessage(async (thread, message) => {
    received = message;
    const files = await Promise.all(message.attachments.map(attachmentToFile));
    const sent = await thread.post({ markdown: "Here it is", files });
    posted.push(sent.attachments[0].url ?? "");
  });

  await human.updateIssue(ISSUE, { delegateId: botUserId });
  const agentSessionId = await vi.waitFor(() => {
    const [session] = db.agentSessions.all();
    expect(session).toBeDefined();
    return session.linear_id;
  });
  await human.createAgentActivity({
    agentSessionId,
    content: {
      type: AgentActivityType.Prompt,
      body: "See\n\n![](https://uploads.linear.app/org/pasted)",
    },
  });
  release();
  await tracker.waitForAll();

  expect(received?.attachments).toMatchObject([
    { type: "image", name: "attachment", mimeType: "image/png" },
  ]);
  expect(storage.stored.get(new URL(posted[0]).pathname)).toEqual({
    bytes: png,
    type: "image/png",
  });
  const reply = db.agentActivities.all().at(-1);
  expect(reply?.content).toMatchObject({
    type: "response",
    body: `Here it is\n\n![attachment](${posted[0]})`,
  });
  expect(storage.downloads).toEqual([`Bearer ${TOKEN}`]);
  // The upload request needs the token. The storage provider must not get it.
  expect(writes).toEqual([`Bearer ${TOKEN}`, null]);
});
