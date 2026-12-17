import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  type CallbackReceipt,
  createCallbackReceipt,
  decodeCallbackValue,
  deleteCallbackReceipt,
  encodeCallbackValue,
  isCallbackReceiptNonce,
  postToCallbackUrl,
  processCardCallbackUrls,
  readCallbackReceipt,
  resolveCallbackUrl,
} from "./callback-url";
import { Actions, Button, Card, CardText, Section } from "./cards";
import { createMockState } from "./mock-adapter";

const CALLBACK_TOKEN_PATTERN = /^__cb:[a-f0-9]{16}$/;
const CALLBACK_PREFIX_PATTERN = /^__cb:/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("encodeCallbackValue / decodeCallbackValue", () => {
  it("encodes token", () => {
    const encoded = encodeCallbackValue("abc123");
    expect(encoded).toBe("__cb:abc123");
  });

  it("decodes token from encoded value", () => {
    const decoded = decodeCallbackValue("__cb:abc123");
    expect(decoded.callbackToken).toBe("abc123");
  });

  it("returns no token for regular values", () => {
    const decoded = decodeCallbackValue("regular-value");
    expect(decoded.callbackToken).toBeUndefined();
  });

  it("returns no token for undefined value", () => {
    const decoded = decodeCallbackValue(undefined);
    expect(decoded.callbackToken).toBeUndefined();
  });

  it("round-trips encode/decode", () => {
    const encoded = encodeCallbackValue("tok123");
    const decoded = decodeCallbackValue(encoded);
    expect(decoded.callbackToken).toBe("tok123");
  });
});

describe("processCardCallbackUrls", () => {
  let state: ReturnType<typeof createMockState>;

  beforeEach(() => {
    state = createMockState();
  });

  it("returns card unchanged when no buttons have callbackUrl", async () => {
    const card = Card({
      title: "Test",
      children: [
        CardText("Hello"),
        Actions([Button({ id: "btn", label: "Click" })]),
      ],
    });

    const result = await processCardCallbackUrls(card, state, {
      id: "slack:C1",
      type: "channel",
    });
    expect(result).toBe(card);
  });

  it("encodes callbackUrl into button value and stores in state", async () => {
    const card = Card({
      title: "Test",
      children: [
        Actions([
          Button({
            id: "approve",
            label: "Approve",
            callbackUrl: "https://example.com/webhook/123",
          }),
        ]),
      ],
    });

    const result = await processCardCallbackUrls(card, state, {
      id: "slack:C1:1.1",
      type: "thread",
    });

    const actions = result.children.find((c) => c.type === "actions");
    expect(actions).toBeDefined();
    const button = actions?.children[0];
    expect(button?.type).toBe("button");
    expect(button?.value).toMatch(CALLBACK_TOKEN_PATTERN);
    expect(button?.callbackUrl).toBeUndefined();

    const decoded = decodeCallbackValue(button?.value);
    expect(decoded.callbackToken).toBeDefined();

    const token = decoded.callbackToken ?? "";
    const resolved = await resolveCallbackUrl(token, state, {
      actionId: "approve",
      threadId: "slack:C1:1.1",
    });
    expect(resolved?.url).toBe("https://example.com/webhook/123");
    expect(resolved?.scope).toEqual({
      id: "slack:C1:1.1",
      type: "thread",
    });
  });

  it("stores original value in state alongside callback URL", async () => {
    const card = Card({
      title: "Test",
      children: [
        Actions([
          Button({
            id: "btn",
            label: "Go",
            value: "item-99",
            callbackUrl: "https://hook.example.com",
          }),
        ]),
      ],
    });

    const result = await processCardCallbackUrls(card, state, {
      id: "slack:C1",
      type: "channel",
    });
    const button = result.children.find((c) => c.type === "actions")
      ?.children[0];

    expect(button?.value).toMatch(CALLBACK_TOKEN_PATTERN);

    const decoded = decodeCallbackValue(button?.value);
    const token = decoded.callbackToken ?? "";
    const resolved = await resolveCallbackUrl(token, state, {
      actionId: "btn",
      channelId: "slack:C1",
    });
    expect(resolved?.url).toBe("https://hook.example.com");
    expect(resolved?.originalValue).toBe("item-99");
  });

  it("only processes buttons with callbackUrl, leaves others untouched", async () => {
    const card = Card({
      title: "Test",
      children: [
        Actions([
          Button({ id: "normal", label: "Normal", value: "keep" }),
          Button({
            id: "callback",
            label: "Callback",
            callbackUrl: "https://example.com",
          }),
        ]),
      ],
    });

    const result = await processCardCallbackUrls(card, state, {
      id: "slack:C1",
      type: "channel",
    });
    const actions = result.children.find((c) => c.type === "actions");
    const normalBtn = actions?.children[0];
    const callbackBtn = actions?.children[1];

    expect(normalBtn?.value).toBe("keep");
    expect(callbackBtn?.value).toMatch(CALLBACK_PREFIX_PATTERN);
  });

  it("keeps every other button field when replacing the callback URL", async () => {
    const card = Card({
      title: "Test",
      children: [
        Actions([
          Button({
            id: "approve",
            label: "Approve",
            style: "primary",
            disabled: true,
            actionType: "modal",
            tooltip: "Approve the request",
            callbackUrl: "https://example.com/hook",
          }),
        ]),
      ],
    });

    const result = await processCardCallbackUrls(card, state, {
      id: "slack:C1",
      type: "channel",
    });
    const actions = result.children.find((c) => c.type === "actions");
    const button = actions?.children[0];

    expect(button).toMatchObject({
      type: "button",
      id: "approve",
      label: "Approve",
      style: "primary",
      disabled: true,
      actionType: "modal",
      tooltip: "Approve the request",
    });
    expect(button).not.toHaveProperty("callbackUrl");
    expect(button?.value).toMatch(CALLBACK_PREFIX_PATTERN);
  });

  it("processes buttons nested inside sections", async () => {
    const card = Card({
      title: "Test",
      children: [
        Section([
          CardText("Nested"),
          Actions([
            Button({
              id: "nested-btn",
              label: "Go",
              callbackUrl: "https://example.com/nested",
            }),
          ]),
        ]),
      ],
    });

    const result = await processCardCallbackUrls(card, state, {
      id: "slack:C1",
      type: "channel",
    });
    const section = result.children.find((c) => c.type === "section");
    expect(section).toBeDefined();
    if (section?.type !== "section") {
      throw new Error("expected section");
    }
    const actions = section.children.find((c) => c.type === "actions");
    if (actions?.type !== "actions") {
      throw new Error("expected actions");
    }
    const button = actions.children[0];
    if (button?.type !== "button") {
      throw new Error("expected button");
    }

    expect(button.value).toMatch(CALLBACK_TOKEN_PATTERN);
    expect(button.callbackUrl).toBeUndefined();

    const decoded = decodeCallbackValue(button.value);
    const token = decoded.callbackToken ?? "";
    const resolved = await resolveCallbackUrl(token, state, {
      actionId: "nested-btn",
      channelId: "slack:C1",
    });
    expect(resolved?.url).toBe("https://example.com/nested");
  });

  it("does not mutate the original card", async () => {
    const card = Card({
      title: "Test",
      children: [
        Actions([
          Button({
            id: "btn",
            label: "Go",
            callbackUrl: "https://example.com",
          }),
        ]),
      ],
    });

    const original = JSON.parse(JSON.stringify(card));
    await processCardCallbackUrls(card, state, {
      id: "slack:C1",
      type: "channel",
    });
    expect(card).toEqual(original);
  });
});

describe("resolveCallbackUrl", () => {
  let state: ReturnType<typeof createMockState>;

  beforeEach(() => {
    state = createMockState();
  });

  it("returns null for unknown token", async () => {
    const result = await resolveCallbackUrl("nonexistent", state);
    expect(result).toBeNull();
  });

  it("resolves stored callback with URL and original value", async () => {
    await state.set("chat:callback:test-token", {
      actionId: "approve",
      url: "https://example.com/hook",
      originalValue: "item-42",
      scope: { id: "slack:C1:1.1", type: "thread" },
    });
    const result = await resolveCallbackUrl("test-token", state, {
      actionId: "approve",
      threadId: "slack:C1:1.1",
    });
    expect(result?.url).toBe("https://example.com/hook");
    expect(result?.originalValue).toBe("item-42");
    expect(result?.scope).toEqual({
      id: "slack:C1:1.1",
      type: "thread",
    });
    expect(await state.get("chat:callback:test-token")).toBeNull();
  });

  it("rejects legacy unbound callback records", async () => {
    await state.set("chat:callback:legacy-token", "https://example.com/hook");
    const result = await resolveCallbackUrl("legacy-token", state, {
      actionId: "approve",
    });
    expect(result).toBeNull();
  });

  it("allows a callback token to be consumed only once", async () => {
    await state.set("chat:callback:single-use", {
      actionId: "approve",
      scope: { id: "slack:C1", type: "channel" },
      url: "https://example.com/hook",
    });

    await expect(
      resolveCallbackUrl("single-use", state, {
        actionId: "approve",
        channelId: "slack:C1",
      })
    ).resolves.toMatchObject({ url: "https://example.com/hook" });
    await expect(
      resolveCallbackUrl("single-use", state, {
        actionId: "approve",
        channelId: "slack:C1",
      })
    ).resolves.toBeNull();
  });

  it("rejects callback tokens outside their action and thread", async () => {
    await state.set("chat:callback:bound-token", {
      actionId: "approve",
      scope: { id: "slack:C1:1.1", type: "thread" },
      url: "https://example.com/hook",
    });

    await expect(
      resolveCallbackUrl("bound-token", state, {
        actionId: "deny",
        threadId: "slack:C1:1.1",
      })
    ).resolves.toBeNull();
    await expect(
      resolveCallbackUrl("bound-token", state, {
        actionId: "approve",
        threadId: "slack:C1:2.2",
      })
    ).resolves.toBeNull();
    expect(await state.get("chat:callback:bound-token")).not.toBeNull();
  });

  it("rejects callback tokens outside their channel", async () => {
    await state.set("chat:callback:channel-token", {
      actionId: "approve",
      scope: { id: "slack:C1", type: "channel" },
      url: "https://example.com/hook",
    });

    await expect(
      resolveCallbackUrl("channel-token", state, {
        actionId: "approve",
        channelId: "slack:C2",
        threadId: "slack:C2:2.2",
      })
    ).resolves.toBeNull();
    await expect(
      resolveCallbackUrl("channel-token", state, {
        actionId: "approve",
        channelId: "slack:C1",
        threadId: "slack:C1:2.2",
      })
    ).resolves.toMatchObject({ url: "https://example.com/hook" });
  });
});

describe("createCallbackReceipt / readCallbackReceipt", () => {
  const url = "https://example.com/webhook/token-1";
  const threadId = "slack:C1:1.1";
  const receipt: CallbackReceipt = {
    url,
    actionId: "approve",
    user: { id: "U1", name: "alice" },
    threadId,
    messageId: "msg-1",
  };
  const key = (nonce: string) => `chat:callback-receipt:${nonce}`;
  let state: ReturnType<typeof createMockState>;

  beforeEach(() => {
    state = createMockState();
  });

  it("stores the receipt under a fresh UUID nonce for 24 hours", async () => {
    const nonce = await createCallbackReceipt(state, receipt);
    const other = await createCallbackReceipt(state, receipt);

    expect(nonce).toMatch(UUID_PATTERN);
    expect(other).not.toBe(nonce);
    expect(state.set).toHaveBeenCalledWith(
      key(nonce),
      receipt,
      24 * 60 * 60 * 1000
    );
  });

  it("returns the receipt on every read without locking or deleting it", async () => {
    const nonce = await createCallbackReceipt(state, receipt);

    await expect(
      readCallbackReceipt(state, nonce, { url, threadId })
    ).resolves.toEqual(receipt);
    await expect(
      readCallbackReceipt(state, nonce, { url, threadId })
    ).resolves.toEqual(receipt);
    expect(state.cache.has(key(nonce))).toBe(true);
    expect(state.acquireLock).not.toHaveBeenCalled();
    expect(state.delete).not.toHaveBeenCalled();
  });

  it("rejects a receipt issued for another URL or thread", async () => {
    const nonce = await createCallbackReceipt(state, receipt);

    await expect(
      readCallbackReceipt(state, nonce, {
        url: "https://example.com/webhook/token-2",
        threadId,
      })
    ).resolves.toBeNull();
    await expect(
      readCallbackReceipt(state, nonce, { url, threadId: "slack:C1:2.2" })
    ).resolves.toBeNull();
    expect(state.cache.has(key(nonce))).toBe(true);

    await expect(
      readCallbackReceipt(state, nonce, { url, threadId })
    ).resolves.toEqual(receipt);
  });

  it("rejects a receipt with no thread when one is expected", async () => {
    const nonce = await createCallbackReceipt(state, {
      ...receipt,
      threadId: undefined,
    });

    await expect(
      readCallbackReceipt(state, nonce, { url, threadId })
    ).resolves.toBeNull();
    expect(state.cache.has(key(nonce))).toBe(true);
  });

  it("rejects nonces that are not UUIDs without touching state", async () => {
    state.cache.set(key("forged"), receipt);

    await expect(
      readCallbackReceipt(state, "forged", { url, threadId })
    ).resolves.toBeNull();
    expect(state.get).not.toHaveBeenCalled();
    expect(state.cache.has(key("forged"))).toBe(true);
  });

  // url and threadId match in every case, so only the shape check rejects.
  it.each<[string, unknown]>([
    ["a non-string actionId", { ...receipt, actionId: 1 }],
    ["a non-string messageId", { ...receipt, messageId: 1 }],
    ["no user", { ...receipt, user: undefined }],
    ["a null user", { ...receipt, user: null }],
    ["a string user", { ...receipt, user: "U1" }],
    ["a non-string user id", { ...receipt, user: { id: 1, name: "alice" } }],
    ["a non-string user name", { ...receipt, user: { id: "U1", name: 1 } }],
  ])("rejects a stored receipt with %s", async (_name, stored) => {
    const nonce = crypto.randomUUID();
    state.cache.set(key(nonce), stored);

    await expect(
      readCallbackReceipt(state, nonce, { url, threadId })
    ).resolves.toBeNull();
    expect(state.cache.has(key(nonce))).toBe(true);
  });

  it("propagates state read errors so the caller can retry", async () => {
    const nonce = await createCallbackReceipt(state, receipt);
    (state.get as Mock).mockRejectedValueOnce(new Error("state down"));

    await expect(
      readCallbackReceipt(state, nonce, { url, threadId })
    ).rejects.toThrow("state down");
    await expect(
      readCallbackReceipt(state, nonce, { url, threadId })
    ).resolves.toEqual(receipt);
  });

  it("deletes a receipt by nonce", async () => {
    const nonce = await createCallbackReceipt(state, receipt);
    const other = await createCallbackReceipt(state, receipt);

    await deleteCallbackReceipt(state, nonce);
    expect(state.cache.has(key(nonce))).toBe(false);
    expect(state.cache.has(key(other))).toBe(true);
  });

  it("ignores delete requests for malformed nonces without touching state", async () => {
    state.cache.set(key("forged"), receipt);

    await deleteCallbackReceipt(state, "forged");
    expect(state.delete).not.toHaveBeenCalled();
    expect(state.cache.has(key("forged"))).toBe(true);
  });

  it("round-trips value and values and strips prototype-pollution keys", async () => {
    const rawValues = JSON.parse(
      '{"__proto__":"bad","constructor":"bad","region":"iad1","notes":"ship it"}'
    ) as Record<string, string>;
    const nonce = await createCallbackReceipt(state, {
      ...receipt,
      value: "prod",
      values: rawValues,
    });

    const loaded = await readCallbackReceipt(state, nonce, { url, threadId });
    expect(loaded).toEqual({
      ...receipt,
      value: "prod",
      values: { region: "iad1", notes: "ship it" },
    });
    expect(Object.hasOwn(loaded?.values ?? {}, "__proto__")).toBe(false);
    expect(Object.hasOwn(loaded?.values ?? {}, "constructor")).toBe(false);
  });

  it("omits empty values objects on storage and rejects malformed stored value/values", async () => {
    const emptyNonce = await createCallbackReceipt(state, {
      ...receipt,
      values: {},
    });
    const loaded = await readCallbackReceipt(state, emptyNonce, {
      url,
      threadId,
    });
    expect(loaded).toEqual(receipt);
    expect("values" in (loaded ?? {})).toBe(false);

    const badValueNonce = "0f8fad5b-d9cb-469f-a165-708677289501";
    state.cache.set(key(badValueNonce), { ...receipt, value: 42 });
    await expect(
      readCallbackReceipt(state, badValueNonce, { url, threadId })
    ).resolves.toBeNull();

    const badValuesNonce = "0f8fad5b-d9cb-469f-a165-708677289502";
    state.cache.set(key(badValuesNonce), { ...receipt, values: { a: 1 } });
    await expect(
      readCallbackReceipt(state, badValuesNonce, { url, threadId })
    ).resolves.toBeNull();
  });
});

describe("isCallbackReceiptNonce", () => {
  it("accepts the lowercase UUIDs createCallbackReceipt issues", async () => {
    const nonce = await createCallbackReceipt(createMockState(), {
      url: "https://example.com/hook",
      actionId: "approve",
      user: { id: "U1" },
    });
    expect(isCallbackReceiptNonce(nonce)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["an uppercase UUID", "0F8FAD5B-D9CB-469F-A165-70867728950E"],
    ["a UUID without dashes", "0f8fad5bd9cb469fa16570867728950e"],
    ["a UUID with extra characters", "0f8fad5b-d9cb-469f-a165-70867728950e "],
    ["a key path segment", "../0f8fad5b-d9cb-469f-a165-70867728950e"],
    ["an empty string", ""],
    ["a number", 12_345],
    ["null", null],
    ["an array holding a UUID", ["0f8fad5b-d9cb-469f-a165-70867728950e"]],
  ])("rejects %s", (_name, value) => {
    expect(isCallbackReceiptNonce(value)).toBe(false);
  });
});

describe("postToCallbackUrl", () => {
  it("POSTs JSON payload to the URL", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("ok"));

    const result = await postToCallbackUrl("https://example.com/hook", {
      type: "action",
      actionId: "approve",
    });

    expect(result.error).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith("https://example.com/hook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "action", actionId: "approve" }),
    });

    fetchSpy.mockRestore();
  });

  it("returns error for non-2xx responses", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

    const result = await postToCallbackUrl("https://example.com/hook", {});
    expect(result.error).toBeInstanceOf(Error);
    expect(result.status).toBe(404);

    fetchSpy.mockRestore();
  });

  it("catches fetch errors and returns them", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("Network error"));

    const result = await postToCallbackUrl("https://example.com/hook", {});
    expect(result.error).toBeInstanceOf(Error);

    fetchSpy.mockRestore();
  });
});
