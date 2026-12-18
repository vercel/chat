import {
  resolveTeamsAccessToken,
  type TeamsFetch,
} from "@chat-adapter/teams/api";
import {
  callTeamsGraphApi,
  resolveGraphAccessToken,
} from "@chat-adapter/teams/graph";
import { createServer } from "@emulators/core";
import {
  getMicrosoftStore,
  microsoftPlugin,
  seedFromConfig,
} from "@emulators/microsoft";
import { describe, expect, it } from "vitest";

const credentials = {
  appId: "chat-app",
  appPassword: "local+secret&value=1",
  tenantId: "chat-tenant",
};
const user = { email: "sam@example.com", name: "Sam Taylor" };
const delegatedToken = "local-delegated-token";

function createMicrosoftEmulator() {
  const { app, baseUrl, store, tokenMap } = createServer(microsoftPlugin, {
    tokens: {
      [delegatedToken]: { id: 1, login: user.email, scopes: ["User.Read"] },
    },
  });
  seedFromConfig(store, baseUrl, {
    users: [user],
    oauth_clients: [
      {
        client_id: credentials.appId,
        client_secret: credentials.appPassword,
        tenant_id: credentials.tenantId,
        name: "Chat",
        redirect_uris: [],
      },
    ],
  });
  // /users/:id accepts anonymous requests, so also check the bearer token
  // that the Graph helper sent, independently of the returned profile.
  const graphAuth: (string | null)[] = [];
  // The published emulator exposes one unprefixed v2 token route. Only
  // translate the exact tenant URL; leave the SDK's request body intact.
  const request: TeamsFetch = (input, init) => {
    const original = new Request(input, init);
    const url = new URL(original.url);
    if (
      url.href ===
      "https://login.microsoftonline.com/chat-tenant/oauth2/v2.0/token"
    ) {
      return app.fetch(new Request(`${baseUrl}/oauth2/v2.0/token`, original));
    }
    if (url.origin !== "https://graph.microsoft.com") {
      throw new Error(`Unexpected Microsoft request: ${url.href}`);
    }
    graphAuth.push(original.headers.get("authorization"));
    return app.fetch(
      new Request(`${baseUrl}${url.pathname}${url.search}`, original)
    );
  };
  return {
    app,
    baseUrl,
    tokenMap,
    graphAuth,
    fetch: request,
    users: getMicrosoftStore(store).users,
  };
}

describe("Teams authentication against Microsoft Entra", () => {
  it("requests distinct Bot Connector and Graph scopes for the same application", async () => {
    const { fetch, tokenMap } = createMicrosoftEmulator();
    const [bot, graph] = await Promise.all([
      resolveTeamsAccessToken({ credentials, fetch }),
      resolveGraphAccessToken({ credentials, fetch }),
    ]);
    expect(tokenMap.get(bot)).toMatchObject({
      login: credentials.appId,
      scopes: ["https://api.botframework.com/.default"],
    });
    expect(tokenMap.get(graph)).toMatchObject({
      login: credentials.appId,
      scopes: ["https://graph.microsoft.com/.default"],
    });
  });

  it("propagates the Entra error for an invalid client secret", async () => {
    const { fetch, graphAuth } = createMicrosoftEmulator();
    await expect(
      callTeamsGraphApi("me", {
        credentials: { ...credentials, appPassword: "incorrect" },
        fetch,
      })
    ).rejects.toMatchObject({
      name: "TeamsApiError",
      status: 401,
      body: { error: "invalid_client" },
    });
    expect(graphAuth).toEqual([]);
  });

  it("reads the signed-in user with a supplied bearer token and reports revocation", async () => {
    const { fetch, app, baseUrl } = createMicrosoftEmulator();
    const options = {
      credentials: { accessToken: async () => delegatedToken },
      fetch,
    };
    expect(await callTeamsGraphApi("me", options)).toMatchObject({
      displayName: user.name,
      mail: user.email,
    });
    const revoked = await app.fetch(
      new Request(`${baseUrl}/oauth2/v2.0/revoke`, {
        method: "POST",
        body: new URLSearchParams({ token: delegatedToken }),
      })
    );
    expect(revoked.ok).toBe(true);
    await expect(callTeamsGraphApi("me", options)).rejects.toMatchObject({
      name: "TeamsApiError",
      status: 401,
      body: { error: { code: "InvalidAuthenticationToken" } },
    });
  });

  it("resolves a directory user by object ID and preserves Graph's missing-user error", async () => {
    const { fetch, users, graphAuth, tokenMap } = createMicrosoftEmulator();
    const sam = users.findOneBy("email", user.email);
    expect.assert(sam);
    const options = { credentials, fetch };
    expect(await callTeamsGraphApi(`users/${sam.oid}`, options)).toMatchObject({
      id: sam.oid,
      displayName: user.name,
      mail: user.email,
    });
    const [accessToken] = [...tokenMap.keys()].filter(
      (token) => token !== delegatedToken
    );
    expect.assert(accessToken);
    expect(graphAuth).toEqual([`Bearer ${accessToken}`]);
    await expect(
      callTeamsGraphApi("users/missing", options)
    ).rejects.toMatchObject({
      name: "TeamsApiError",
      status: 404,
      body: { error: { code: "Request_ResourceNotFound" } },
    });
  });
});
