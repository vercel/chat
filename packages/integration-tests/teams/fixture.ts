import { once } from "node:events";
import { createServer } from "node:http";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createTeamsAdapter } from "@chat-adapter/teams";
import { resolveTeamsAccessToken } from "@chat-adapter/teams/api";
import type { TeamsGraphOptions } from "@chat-adapter/teams/graph";
import { getRequestListener } from "@hono/node-server";
import { Chat, ConsoleLogger } from "chat";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { test as base, vi } from "vitest";
import { createServer as createEmulator } from "../../../.emulate/packages/@emulators/core/dist/index.js";
import {
  microsoftPlugin,
  seedFromConfig,
} from "../../../.emulate/packages/@emulators/microsoft/dist/index.js";
import { createWaitUntilTracker } from "../src/test-scenarios";

export { expect } from "vitest";
export const channelId = "19:releases@thread.tacv2";
export const teamId = "22222222-2222-4222-8222-222222222222";
export const userOid = "11111111-1111-4111-8111-111111111111";
const user = { oid: userOid, email: "sam@example.com", name: "Sam" };
const credentials = { appId: "release-bot", appPassword: "local-only" };
const userName = "ReleaseBot";

interface Delivery {
  conversation_id: string;
  delivery: { success: boolean; response_body: unknown };
}

export const test = base.extend("teams", async ({ onTestFinished }) => {
  const server = createServer();
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await server[Symbol.asyncDispose]();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP listener");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const { app, store } = createEmulator(microsoftPlugin, { baseUrl });
  seedFromConfig(store, baseUrl, {
    strict_scopes: true,
    allowed_callback_hosts: [new URL(baseUrl).host],
    users: [user],
    teams: [
      {
        id: teamId,
        display_name: "Engineering",
        channels: [{ id: channelId, display_name: "Releases" }],
      },
    ],
    bots: [
      {
        app_id: credentials.appId,
        app_secret: credentials.appPassword,
        name: userName,
        messaging_endpoint: `${baseUrl}/callback`,
      },
    ],
    oauth_clients: [
      {
        client_id: credentials.appId,
        client_secret: credentials.appPassword,
        name: userName,
        redirect_uris: [],
        app_roles: ["ChannelMessage.Read.All", "Chat.Read.All"],
      },
    ],
  });

  // Keep the SDK's separate user-token lookup on loopback, too.
  vi.stubEnv("OAUTH_URL", baseUrl);
  const keys = createRemoteJWKSet(new URL("/v1/.well-known/keys", baseUrl));

  const tokenUrl = `${baseUrl}/oauth2/v2.0/token`;
  // The SDK decodes JWTs while Emulate issues opaque tokens. Wrap only tokens
  // issued here and unwrap them only at the local Connector boundary.
  const tokens = new Map<string, string>();
  const adapter = createTeamsAdapter({
    appId: credentials.appId,
    apiUrl: baseUrl,
    appType: "MultiTenant",
    // Emulate supports listing members but not /members/:id. The adapter
    // falls back to the activity sender when that optional lookup returns 404.
    logger: new ConsoleLogger("error"),
    userName,
    token: async (scope) => {
      const token = await resolveTeamsAccessToken({
        credentials,
        tokenUrl,
        scope: Array.isArray(scope) ? scope.join(" ") : scope,
      });
      const wrapped = `local.e30.${token}`;
      tokens.set(wrapped, token);
      return wrapped;
    },
    webhookVerifier: async (request, body) => {
      const authorization = request.headers.get("authorization");
      if (!authorization?.startsWith("Bearer ")) {
        return false;
      }
      const { payload } = await jwtVerify(authorization.slice(7), keys, {
        algorithms: ["RS256"],
        issuer: "https://api.botframework.com",
        audience: credentials.appId,
        requiredClaims: ["exp"],
      });
      return (
        payload.serviceurl === baseUrl &&
        JSON.parse(body).serviceUrl === baseUrl
      );
    },
  });
  const chat = new Chat({
    adapters: { teams: adapter },
    state: createMemoryState(),
    userName,
    logger: "error",
  });
  onTestFinished(() => chat.shutdown());
  server.on(
    "request",
    getRequestListener(async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/callback") {
        const tracker = createWaitUntilTracker();
        const response = await chat.webhooks.teams(request, {
          waitUntil: tracker.waitUntil,
        });
        await tracker.waitForAll();
        return response;
      }
      const auth = request.headers.get("authorization");
      if (pathname.startsWith("/v3/") && auth?.startsWith("Bearer ")) {
        const token = tokens.get(auth.slice(7));
        if (token) {
          request.headers.set("authorization", `Bearer ${token}`);
        }
      }
      return app.fetch(request);
    })
  );
  await chat.initialize();
  const botToken = await resolveTeamsAccessToken({ credentials, tokenUrl });
  const graph: TeamsGraphOptions = {
    credentials,
    // Preserve paths, query parameters, headers and bodies from the real Graph
    // client. Only the transport destination changes.
    fetch: (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (
        url.origin !== "https://graph.microsoft.com" &&
        url.origin !== "https://login.microsoftonline.com"
      ) {
        throw new Error(`Unexpected origin: ${url.origin}`);
      }
      return fetch(
        new Request(`${baseUrl}${url.pathname}${url.search}`, request)
      );
    },
  };
  function simulate(
    kind: "message",
    body: Record<string, unknown>
  ): Promise<Delivery & { message_id: string }>;
  function simulate(
    kind: "invoke" | "reaction",
    body: Record<string, unknown>
  ): Promise<Delivery>;
  async function simulate(
    kind: "message" | "invoke" | "reaction",
    body: Record<string, unknown>
  ) {
    const response = await fetch(`${baseUrl}/_microsoft/simulate/${kind}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${botToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        bot: credentials.appId,
        user: user.email,
        ...body,
      }),
    });
    const result = (await response.json()) as Delivery & {
      message_id?: string;
    };
    if (!(response.ok && result.delivery?.success)) {
      throw new Error(`${kind} delivery failed: ${JSON.stringify(result)}`);
    }
    if (!result.conversation_id || (kind === "message" && !result.message_id)) {
      throw new Error(`Missing ${kind} identifiers`);
    }
    return result;
  }
  return { chat, adapter, baseUrl, simulate, graph, botToken };
});
