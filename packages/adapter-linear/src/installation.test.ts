import { createHmac } from "node:crypto";
import { createMockLogger, createMockState } from "@chat-adapter/tests";
import { Chat, type InstallationEvent } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import revoked from "../fixtures/oauth-app-revoked.json";
import {
  LinearAdapter,
  type LinearAdapterConfig,
  type LinearInstallation,
} from "./index";

const CLIENT = { clientId: "client-a", clientSecret: "client-secret" };
const SECRET = "signing-secret";
const REDIRECT = { redirectUri: "https://example.com/callback" };
const CREDENTIALS = "linear:installation:org-a";
const LIFECYCLE = "linear:lifecycle:client-a:linear:installation:org-a";
const APP_FIELD = /\bapp\b/;
// The fixture's revoke is from 12:00. Tokens from before then expire by 14:00.
const START = Date.parse("2026-04-01T11:59:00.000Z");
const LATER = "2026-04-01T14:00:00.000Z";
// Stored by a version that doesn't track installations.
const OLD: LinearInstallation = {
  accessToken: "access-old",
  botUserId: "bot-org-a",
  expiresAt: Date.parse(LATER),
  organizationId: "org-a",
  refreshToken: "refresh-old",
};
const EXPIRED = { ...OLD, expiresAt: null };

afterEach(() => vi.useRealTimers().unstubAllGlobals());

const callback = (code: string) =>
  new Request(`${REDIRECT.redirectUri}?code=${code}&actor=app`);

function webhook(change?: object) {
  const payload = { ...revoked, ...change, webhookTimestamp: Date.now() };
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", SECRET).update(body).digest("hex");
  const headers = { "linear-signature": signature };
  return new Request("https://example.com", { method: "POST", body, headers });
}

/** Starts a worker. More workers share its state and its fake Linear. */
async function setup(config?: LinearAdapterConfig, Adapter = LinearAdapter) {
  vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
  vi.setTimerTickMode("nextTimerAsync");
  const state = createMockState();
  const logger = createMockLogger();
  const events: InstallationEvent[] = [];
  const installations = new Set<string>();
  // Each event's action and installation, and the code usable in its handler.
  const trace: string[] = [];
  const headers: Record<string, string> = {}; // For viewer responses

  // The code `x` buys the token `access-x`, which refreshes to `access-x+`. Codes
  // starting with `b` are for org-b, and with `user` are for an individual.
  const linear = async (url: string, init: RequestInit) => {
    if (url === "https://api.linear.app/oauth/token") {
      const form = new URLSearchParams(String(init.body));
      const old = form.get("refresh_token")?.replace("refresh-", "");
      const code = form.get("code") ?? `${old}+`;
      const token = { access_token: `access-${code}`, expires_in: 3600 };
      return Response.json({ ...token, refresh_token: `refresh-${code}` });
    }
    const authorization = new Headers(init.headers).get("authorization");
    const code = authorization?.split("Bearer access-")[1];
    if (!code) {
      return new Response("Unauthorized", { status: 401 });
    }
    const organization = { id: code.startsWith("b") ? "org-b" : "org-a" };
    const isApp = !code.startsWith("user");
    const app = APP_FIELD.test(String(init.body)) ? isApp : undefined;
    const id = `${isApp ? "bot" : "user"}-${organization.id}`;
    const viewer = { app, displayName: code, id, organization };
    return Response.json({ data: { viewer } }, { headers });
  };
  const fetch = vi.fn(linear);
  vi.stubGlobal("fetch", fetch);
  /** Runs `change` between the next request to Linear and its response. */
  const duringNextRequest = (change: () => Promise<unknown>) =>
    fetch.mockImplementationOnce(async (url, init) => {
      const response = await linear(url, init);
      await change();
      return response;
    });
  /** Fails a call to storage, after letting the next `skip` calls through. */
  const failNext = (method: "delete" | "get" | "set", skip = 0) => {
    const call = vi.mocked<(...args: never[]) => unknown>(state[method]);
    const original = call.getMockImplementation() ?? vi.fn();
    for (let i = 0; i < skip; i++) {
      call.mockImplementationOnce(original);
    }
    call.mockRejectedValueOnce(new Error("Unavailable"));
  };
  const stored = () =>
    (state.cache.get(CREDENTIALS) as LinearInstallation)?.accessToken;
  const shared = { events, fetch, headers, logger, state, stored, trace };

  async function worker(options: LinearAdapterConfig = config ?? CLIENT) {
    const adapter = new Adapter({ logger, webhookSecret: SECRET, ...options });
    const adapters = { linear: adapter };
    const bot = new Chat({ userName: "bot", adapters, state, logger });
    /** The code behind the token that a call for the workspace sends. */
    const viewer = async () => (await adapter.linearClient.viewer).displayName;
    const whoami = (org = "org-a") => adapter.withInstallation(org, viewer);
    const record = async (event: InstallationEvent) => {
      await new Promise(setImmediate); // Finish after the request does.
      events.push(event);
      const { installationId } = event.raw as { installationId: string };
      installations.add(installationId);
      const number = [...installations].indexOf(installationId) + 1;
      const saved = await adapter.getInstallation(event.conversationId);
      const code = saved ? await whoami(event.conversationId) : "none";
      trace.push(`${event.action} #${number} ${code}`);
    };
    bot.onInstalled(record);
    bot.onUninstalled(record);
    await bot.initialize();

    // The trace is complete only if every handler goes through `waitUntil`.
    const tasks: Promise<unknown>[] = [];
    const waitUntil = (task: Promise<unknown>) => tasks.push(task);
    const install = async (code: string) => {
      const options = { ...REDIRECT, waitUntil };
      const result = await adapter.handleOAuthCallback(callback(code), options);
      await Promise.all(tasks.splice(0));
      return result;
    };
    const send = async (change?: object) => {
      const request = webhook(change);
      const { status } = await bot.webhooks.linear(request, { waitUntil });
      await Promise.all(tasks.splice(0));
      return status;
    };
    return { ...shared, adapter, bot, install, send, whoami };
  }
  return { ...(await worker()), duringNextRequest, failNext, worker };
}

it.each([
  "comments",
  "agent-sessions",
] as const)("follows workspaces from install to removal across restarts in %s mode", async (mode) => {
  const first = await setup({ ...CLIENT, mode });
  const { events, state, trace } = first;
  await first.install("a1");
  const installed = state.cache.get(LIFECYCLE);
  await first.install("b1");
  const second = await first.worker();
  const { adapter, send } = second;
  vi.setSystemTime(revoked.createdAt);
  // Handlers don't inherit the credentials in the caller's context.
  expect(await adapter.withInstallation("org-a", () => send())).toBe(200);
  await expect(second.whoami("org-a")).rejects.toThrow("No installation");
  // Reinstall in the same millisecond. Then Linear retries the old revoke.
  await second.install("a2");
  expect(await first.send()).toBe(200);
  expect(await first.whoami("org-a")).toBe("a2");
  expect(await first.send({ createdAt: LATER })).toBe(200);
  expect(await first.send({ createdAt: LATER })).toBe(200);
  expect(await first.whoami("org-b")).toBe("b1");
  expect(trace.join()).toBe(
    "add #1 a1,add #2 b1,remove #1 none,add #3 a2,remove #3 none"
  );
  // These are the complete events and records, so they hold no credentials.
  const { installationId: id } = events[0].raw as { installationId: string };
  const app = { oauthClientId: "client-a", organizationId: "org-a" };
  expect(events[0]).toStrictEqual({
    action: "add",
    adapter: first.adapter,
    conversationId: "org-a",
    id: `linear:${id}:add`,
    raw: { ...app, installationId: id, source: "oauth_callback" },
  });
  expect(events[2]).toStrictEqual({
    action: "remove",
    adapter,
    conversationId: "org-a",
    id: `linear:${id}:remove`,
    raw: { ...app, installationId: id, source: "OAuthApp.revoked" },
  });
  expect(installed).toStrictEqual({ at: START, id, status: "installed" });
  const removed = { at: Date.parse(LATER), status: "removed" };
  expect(state.set).toHaveBeenLastCalledWith(LIFECYCLE, removed, 86_400_000);
});

it("keeps one installation through refreshes, reauthorizations, and user grants", async () => {
  const { install, send, state, trace, whoami, worker } = await setup();
  const installation = {
    ...OLD,
    accessToken: "access-one",
    expiresAt: Date.parse("2026-04-01T12:59:00.000Z"),
    refreshToken: "refresh-one",
  };
  const organizationId = "org-a";
  expect(await install("one")).toStrictEqual({ installation, organizationId });
  expect(state.cache.get(CREDENTIALS)).toStrictEqual(installation);
  vi.setSystemTime(LATER);
  expect(await whoami()).toBe("one+");
  const restarted = await worker();
  for (const code of ["two", "user", "three"]) {
    await restarted.install(code);
    expect(await whoami()).toBe(code);
  }
  expect(await send({ createdAt: "2026-04-01T14:05:00.000Z" })).toBe(200);
  expect(trace).toEqual(["add #1 one", "remove #1 none"]);
});

it("announces nothing when the app stores or deletes credentials itself", async () => {
  const { adapter, install, send, state, trace } = await setup();
  await adapter.setInstallation("org-a", OLD);
  expect([...state.cache]).toStrictEqual([[CREDENTIALS, OLD]]);
  await adapter.deleteInstallation("org-a");
  await install("one");
  await adapter.deleteInstallation("org-a");
  expect(await send()).toBe(200); // Nothing is left to remove.
  expect(trace).toEqual(["add #1 one"]);
});

it("never announces an individual user's grant", async () => {
  const { install, send, stored, trace, whoami } = await setup();
  await install("user1");
  expect(await whoami()).toBe("user1");
  expect(await send()).toBe(200);
  expect(stored()).toBeUndefined();
  await install("user2");
  await install("app");
  expect(trace).toEqual(["add #1 app"]);
});

it("announces nothing until a callback saves its credentials", async () => {
  const { failNext, fetch, install, send, state, trace } = await setup();
  await expect(install("&error=denied")).rejects.toThrow("failed: denied");
  fetch.mockResolvedValueOnce(new Response("invalid_grant", { status: 400 }));
  await expect(install("exchange")).rejects.toThrow("400 invalid_grant");
  fetch.mockResolvedValueOnce(Response.json({ access_token: "unknown" }));
  await expect(install("viewer")).rejects.toThrow("401");
  failNext("set");
  await expect(install("storage")).rejects.toThrow("Unavailable");
  expect(state.cache.size).toBe(0);
  // Linear still lists the app, so an admin can remove it before a retry.
  expect(await send()).toBe(200);
  failNext("set", 1); // Saves the credentials but can't track them.
  await install("saved");
  expect(trace).toEqual(["add #1 saved"]);
});

it.each<[string, number, object, LinearAdapterConfig?]>([
  ["for another app", 200, { oauthClientId: "client-b" }],
  ["without an organization", 200, { organizationId: undefined }],
  ["with another action", 200, { action: "updated" }],
  ["of a user's authorization", 200, { type: "OAuthAuthorization" }],
  ["with a bad signature", 400, {}, { ...CLIENT, webhookSecret: "other" }],
  ["a verifier rejects", 401, {}, { ...CLIENT, webhookVerifier: () => false }],
])("ignores a revoke %s", async (_, status, change, config) => {
  const { install, send, state, trace, worker } = await setup();
  await install("one");
  const receiver = await worker(config);
  expect(await receiver.send(change)).toBe(status);
  expect([...state.cache.keys()]).toEqual([CREDENTIALS, LIFECYCLE]);
  // The unchanged webhook does remove the app.
  expect(await send()).toBe(200);
  expect(trace).toEqual(["add #1 one", "remove #1 none"]);
});

it.each<[string, LinearAdapterConfig]>([
  ["an API key", { apiKey: "api-key" }],
  ["an access token", { accessToken: "access-x" }],
  ["client credentials", { clientCredentials: CLIENT }],
  ["Connect", { accessToken: () => "access-x", webhookVerifier: () => true }],
])("only deletes credentials on a revoke with %s", async (_, config) => {
  const { failNext, send, state, stored, trace } = await setup(config);
  state.cache.set(CREDENTIALS, OLD);
  failNext("delete");
  expect(await send()).toBe(200);
  expect(stored()).toBe("access-old");
  expect(await send()).toBe(200);
  expect(state.cache.size).toBe(0);
  expect(trace).toEqual([]);
});

it.each([
  "setInstallation",
  "getInstallation",
  "deleteInstallation",
] as const)("tracks nothing if a subclass overrides %s", async (method) => {
  class Custom extends LinearAdapter {}
  const inherited = LinearAdapter.prototype[method] as () => unknown;
  Object.assign(Custom.prototype, { [method]: vi.fn(inherited) });
  const bot = await setup(CLIENT, Custom);
  await bot.install("one");
  bot.failNext("delete");
  expect(await bot.send()).toBe(200);
  expect(bot.stored()).toBe("access-one");
  expect(await bot.send()).toBe(200);
  expect(bot.state.cache.size).toBe(0);
  expect(bot.trace).toEqual([]);
});

it("leaves credentials to a subclass with its own storage, even without Chat", async () => {
  const records = new Map<string, LinearInstallation>();
  class OwnStorage extends LinearAdapter {}
  Object.assign(OwnStorage.prototype, {
    deleteInstallation: async (org: string) => records.delete(org),
    getInstallation: async (org: string) => records.get(org) ?? null,
    setInstallation: async (org: string, saved: LinearInstallation) =>
      records.set(org, saved),
  });
  const { adapter, events, state } = await setup(CLIENT, OwnStorage);
  const alone = new OwnStorage({ ...CLIENT, webhookSecret: SECRET });
  for (const own of [adapter, alone]) {
    await own.handleOAuthCallback(callback("one"), REDIRECT);
    expect(records.get("org-a")?.accessToken).toBe("access-one");
    await own.refreshInstallation(EXPIRED);
    expect(records.get("org-a")?.accessToken).toBe("access-old+");
    expect((await own.handleWebhook(webhook())).status).toBe(200);
    expect(records.size).toBe(0);
  }
  expect(state.cache.size).toBe(0);
  await new Promise(setImmediate); // Any handler has started by now.
  expect(events).toEqual([]);
});

it("ignores a late revoke from before a reinstall by Linear's clock, unless it's undated", async () => {
  const { headers, install, send, state, trace, whoami } = await setup();
  await install("one");
  headers.Date = "Wed, 01 Apr 2026 12:01:00 GMT";
  await install("two");
  expect(await send()).toBe(200);
  expect(await whoami()).toBe("two");
  const undated = { createdAt: undefined, oauthClientId: undefined };
  expect(await send(undated)).toBe(200);
  expect(trace).toEqual(["add #1 one", "remove #1 none"]);
  expect(state.cache.get(LIFECYCLE)).toEqual({ at: START, status: "removed" });
});

it("handles concurrent callbacks and concurrent revokes once", async () => {
  const first = await setup();
  const second = await first.worker();
  await Promise.all([first.install("one"), second.install("two")]);
  expect(await first.whoami()).toBe("two");
  expect(await Promise.all([first.send(), second.send()])).toEqual([200, 200]);
  expect(first.trace).toEqual(["add #1 one", "remove #1 none"]);
});

describe.each<[string, string, [string, string]]>([
  ["tracked", "", ["AuthenticationError", "access-user"]],
  ["pre-upgrade", LIFECYCLE, ["one+", "access-one+"]],
])("a refresh of %s credentials", (_, missing, afterGrant) => {
  it.each<[string, string[], string, string?]>([
    ["removed", ["revoke"], "AuthenticationError"],
    ["reinstalled", ["revoke", "two"], "two", "access-two"],
    ["reauthorized", ["two"], "two", "access-two"],
    ["reauthorized, then deleted", ["two", "delete"], "one+"],
    ["granted to a user", ["user"], "one+", "access-one+"],
    ["deleted, then granted", ["delete", "user"], ...afterGrant],
  ])("gets the right result if they're %s meanwhile", async (__, steps, used, left) => {
    const first = await setup();
    const second = await first.worker();
    await first.install("one");
    first.state.cache.delete(missing);
    const act: Record<string, () => Promise<unknown>> = {
      delete: () => second.adapter.deleteInstallation("org-a"),
      revoke: () => second.send({ createdAt: LATER }),
    };
    first.duringNextRequest(async () => {
      for (const step of steps) {
        await (act[step]?.() ?? second.install(step));
      }
    });
    // The caller's context still holds the credentials from before the change.
    const refreshed = first.adapter.withInstallation("org-a", () => {
      vi.setSystemTime(LATER);
      return first.whoami();
    });
    expect(await refreshed.catch((error: Error) => error.name)).toBe(used);
    expect(first.stored()).toBe(left);
  });
});

it("finishes a failed removal when Linear retries it on either webhook route", async () => {
  const signed = await setup();
  const { duringNextRequest, failNext, stored, trace, whoami } = signed;
  const revoke = { createdAt: LATER };
  // This route must act on the verifier's body, not the request's.
  const webhookVerifier = () => JSON.stringify({ ...revoked, ...revoke });
  const verified = await signed.worker({ ...CLIENT, webhookVerifier });
  await signed.install("one");
  vi.setSystemTime(LATER);
  // No attempt lets a refresh that's in flight save new credentials.
  duringNextRequest(async () => {
    failNext("delete");
    expect(await signed.send(revoke)).toBe(500);
  });
  await expect(whoami()).rejects.toThrow("removed during the token refresh");
  expect(stored()).toBe("access-one");
  duringNextRequest(async () => {
    failNext("set", 1); // Deletes the credentials but can't record that.
    expect(await verified.send({ organizationId: "org-b" })).toBe(500);
    expect(trace).toEqual(["add #1 one"]);
    expect(await verified.send({ organizationId: "org-b" })).toBe(200);
  });
  await expect(whoami()).rejects.toThrow("removed during the token refresh");
  expect(stored()).toBeUndefined();
  expect(trace).toEqual(["add #1 one", "remove #1 none"]);
});

it("leaves a reinstall alone when Linear retries a failed removal", async () => {
  const { failNext, install, send, trace, whoami } = await setup();
  await install("one");
  failNext("delete");
  expect(await send()).toBe(500);
  await install("two");
  expect(await send()).toBe(200);
  expect(await whoami()).toBe("two");
  expect(trace).toEqual(["add #1 one", "add #2 two"]);
});

it("goes ahead if the lock is stuck or unavailable", async () => {
  const { adapter, install, send, state, trace } = await setup();
  const error = new Error("Unavailable");
  vi.mocked(state.releaseLock).mockRejectedValueOnce(error);
  await install("one");
  await adapter.refreshInstallation(EXPIRED);
  expect(Date.now()).toBe(START); // A refresh doesn't need the lock.
  expect(await send()).toBe(200);
  expect(Date.now() - START).toBe(5025);
  vi.mocked(state.acquireLock).mockRejectedValueOnce(error);
  await install("two");
  expect(trace).toEqual(["add #1 one", "remove #1 none", "add #2 two"]);
});

it("saves credentials, but doesn't remove them, if it can't read its state", async () => {
  const { adapter, failNext, install, send, stored, trace } = await setup();
  failNext("get");
  await install("one");
  expect(stored()).toBe("access-one");
  await install("two");
  // Refreshes and revokes both read twice.
  for (const reads of [0, 1]) {
    failNext("get", reads);
    const expired = { ...EXPIRED, refreshToken: `refresh-${reads}` };
    await adapter.refreshInstallation(expired);
    failNext("get", reads);
    expect(await send()).toBe(500);
    expect(stored()).toBe(`access-${reads}+`);
  }
  expect(trace).toEqual([]);
});

it("works alongside an older worker that only stores credentials", async () => {
  const { install, send, state, trace } = await setup();
  // The older worker stores a user's grant,
  state.cache.set(CREDENTIALS, { ...OLD, botUserId: "user-org-a" });
  await install("one");
  state.cache.set(CREDENTIALS, OLD); // refreshes the app's token,
  expect(await send()).toBe(200);
  state.cache.set(CREDENTIALS, OLD); // handles a callback,
  expect(await send()).toBe(200);
  expect(state.cache.get(CREDENTIALS)).toBe(OLD);
  expect(await send({ createdAt: LATER })).toBe(200);
  await install("two");
  state.cache.delete(CREDENTIALS); // and handles a revoke.
  await install("three");
  expect(trace.join()).toBe(
    "add #1 one,remove #1 none,remove #2 none,add #3 two,add #4 three"
  );
});

it("replaces and removes pre-upgrade credentials that it can't decrypt", async () => {
  const first = await setup({ ...CLIENT, encryptionKey: "12".repeat(32) });
  const rotated = { ...CLIENT, encryptionKey: "34".repeat(32) };
  const second = await first.worker(rotated);
  await first.adapter.setInstallation("org-a", OLD);
  await expect(second.whoami()).rejects.toThrow();
  // It's the same app, so this isn't a new installation.
  await second.install("two");
  expect(await second.whoami()).toBe("two");
  expect(await first.send()).toBe(200);
  expect(first.trace).toEqual(["remove #1 none"]);
});

it("keeps the change if handlers fail or Chat has no hooks for them", async () => {
  const { bot, install, logger, send, stored, trace } = await setup();
  const fail = () => Promise.reject(new Error("Handler failed"));
  bot.onInstalled(fail);
  bot.onUninstalled(fail);
  await install("one");
  expect(stored()).toBe("access-one");
  expect(await send()).toBe(200);
  expect(stored()).toBeUndefined();
  expect(logger.error).toHaveBeenCalledTimes(2);
  // Older versions of Chat don't have these methods.
  Object.assign(bot, { processInstalled: null, processUninstalled: null });
  await install("two");
  expect(await send({ createdAt: LATER })).toBe(200);
  expect(stored()).toBeUndefined();
  expect(trace).toEqual(["add #1 one", "remove #1 none"]);
});
