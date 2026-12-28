import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import notification from "../fixtures/notification.json";
import { verifyPush } from "./webhook";

const options = {
  audience: "https://example.com/webhooks/google-reviews",
  serviceAccountEmail: "push@project.iam.gserviceaccount.com",
  subscription: "projects/project/subscriptions/reviews",
};
const data = Buffer.from(JSON.stringify(notification)).toString("base64");
const header = { alg: "RS256", kid: "google-test-key", typ: "JWT" };
let keys: Awaited<ReturnType<typeof generateKeyPair>>;

function sign(claims: Record<string, unknown> = {}, key = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: "https://accounts.google.com",
    aud: options.audience,
    email: options.serviceAccountEmail,
    email_verified: true,
    sub: "123456789",
    iat: now - 1800,
    exp: now + 1800,
    ...claims,
  })
    .setProtectedHeader(header)
    .sign(key);
}

function envelope(subscription = options.subscription) {
  return JSON.stringify({
    subscription,
    message: {
      messageId: "1234567",
      publishTime: "2020-01-01T00:00:00Z",
      data,
    },
  });
}

function request(token: string, body = envelope()) {
  return new Request(options.audience, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body,
  });
}

describe("Google Reviews Pub/Sub push", () => {
  beforeAll(async () => {
    keys = await generateKeyPair("RS256");
    const jwk = await exportJWK(keys.publicKey);
    vi.stubGlobal("fetch", (url: string) => {
      if (String(url) !== "https://www.googleapis.com/oauth2/v3/certs") {
        throw new Error("Unexpected network request");
      }
      return Promise.resolve(
        Response.json({
          keys: [{ ...jwk, kid: header.kid, alg: header.alg, use: "sig" }],
        })
      );
    });
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("returns only the decoded data for a signed delivery, including redeliveries", async () => {
    await expect(verifyPush(request(await sign()), options)).resolves.toEqual(
      notification
    );
  });

  it("tolerates small clock differences but rejects tokens outside the tolerance", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [{ iat: now + 10 }, { exp: now - 10 }]) {
      await expect(
        verifyPush(request(await sign(claims)), options)
      ).resolves.toEqual(notification);
    }
    for (const claims of [{ iat: now + 60 }, { exp: now - 60 }]) {
      await expect(
        verifyPush(request(await sign(claims)), options)
      ).rejects.toMatchObject({ status: 401 });
    }
  });

  it("requires POST", async () => {
    await expect(
      verifyPush(new Request(options.audience), options)
    ).rejects.toMatchObject({ status: 405 });
  });

  it("rejects unauthenticated requests before reading the body", async () => {
    const incoming = new Request(options.audience, {
      method: "POST",
      body: "not JSON",
    });
    await expect(verifyPush(incoming, options)).rejects.toMatchObject({
      status: 401,
    });
    expect(incoming.bodyUsed).toBe(false);
  });

  it("rejects a different signing key with the same key ID", async () => {
    const other = await generateKeyPair("RS256");
    const incoming = request(await sign({}, other.privateKey));
    await expect(verifyPush(incoming, options)).rejects.toMatchObject({
      name: "PushError",
      status: 401,
      message: "Invalid Pub/Sub authentication",
    });
    expect(incoming.bodyUsed).toBe(false);
  });

  it.each([
    { aud: "https://example.com/other" },
    { aud: [options.audience, "other"] },
    { iss: "https://example.com" },
    { email: "other@project.iam.gserviceaccount.com" },
    { email_verified: false },
    { email_verified: "true" },
    { exp: 1 },
    { exp: undefined },
    { iat: 1 },
    { iat: undefined },
    { sub: undefined },
  ])("rejects invalid signed claims (%#): %j", async (claims) => {
    await expect(
      verifyPush(request(await sign(claims)), options)
    ).rejects.toMatchObject({ status: 401 });
  });

  it("rejects a signed delivery for a different subscription", async () => {
    const incoming = request(
      await sign(),
      envelope("projects/other/subscriptions/reviews")
    );
    await expect(verifyPush(incoming, options)).rejects.toMatchObject({
      status: 403,
    });
  });

  it.each([
    "not JSON",
    JSON.stringify({ message: { data } }),
    JSON.stringify({ subscription: options.subscription, message: {} }),
    JSON.stringify({
      subscription: options.subscription,
      message: { data: `${data}!` },
    }),
    JSON.stringify({
      subscription: options.subscription,
      message: { data: Buffer.from("private text").toString("base64") },
    }),
  ])("rejects malformed envelopes and data without echoing the body (%#)", async (body) => {
    await expect(
      verifyPush(request(await sign(), body), options)
    ).rejects.toMatchObject({
      status: 400,
      message: "Invalid Pub/Sub notification",
    });
  });

  it("stops reading when chunks exceed 32 KiB without a Content-Length header", async () => {
    const cancel = vi.fn();
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { authorization: `Bearer ${await sign()}` },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(envelope().padEnd(32_768)));
          controller.enqueue(Buffer.from(" "));
        },
        cancel,
      }),
      duplex: "half",
    };
    const incoming = new Request(options.audience, init);
    await expect(verifyPush(incoming, options)).rejects.toMatchObject({
      status: 413,
    });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
