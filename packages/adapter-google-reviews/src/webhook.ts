import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { BodyTooLargeError, readJson } from "./body";

const googleKeys = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs")
);
const bearer = /^Bearer (\S+)$/i;
const envelope = z.object({
  subscription: z.string().regex(/^projects\/[^/\s]+\/subscriptions\/[^/\s]+$/),
  message: z.object({ data: z.base64() }),
});
const maxBodyBytes = 32_768;

interface PushOptions {
  audience: string;
  serviceAccountEmail: string;
  subscription: string;
}

export class PushError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PushError";
    this.status = status;
  }
}

async function authenticate(request: Request, options: PushOptions) {
  const token = bearer.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) {
    throw new PushError(401, "Missing Pub/Sub authentication");
  }
  try {
    const { payload } = await jwtVerify(token, googleKeys, {
      algorithms: ["RS256"],
      audience: options.audience,
      issuer: ["accounts.google.com", "https://accounts.google.com"],
      clockTolerance: 30,
      maxTokenAge: "1h",
      requiredClaims: ["aud", "exp", "iat", "sub", "email", "email_verified"],
    });
    if (
      payload.aud === options.audience &&
      payload.email === options.serviceAccountEmail &&
      payload.email_verified === true &&
      typeof payload.sub === "string" &&
      payload.sub.length > 0
    ) {
      return;
    }
  } catch {
    // Don't expose token claims or key retrieval errors to the sender.
  }
  throw new PushError(401, "Invalid Pub/Sub authentication");
}

function parseJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export async function verifyPush(
  request: Request,
  options: PushOptions
): Promise<unknown> {
  if (request.method !== "POST") {
    throw new PushError(405, "Pub/Sub notifications require POST");
  }
  await authenticate(request, options);
  try {
    const { message, subscription } = envelope.parse(
      await readJson(request, maxBodyBytes)
    );
    if (subscription !== options.subscription) {
      throw new PushError(403, "Unexpected Pub/Sub subscription");
    }
    return parseJson(Buffer.from(message.data, "base64"));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      throw new PushError(413, "Pub/Sub body exceeds the size limit");
    }
    if (error instanceof PushError) {
      throw error;
    }
    throw new PushError(400, "Invalid Pub/Sub notification");
  }
}
