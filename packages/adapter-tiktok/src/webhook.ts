import { createHmac, timingSafeEqual } from "node:crypto";
import { JSONParse } from "json-with-bigint";
import type { TikTokComment } from "./api";

const TIMESTAMP = /^t=\d+$/;
const SIGNATURE = /^s=[\da-f]{64}$/i;
export const TIKTOK_ID = /^[1-9]\d*$/;

// Check delivery time, not comment time: TikTok may delay or retry a notification.
export function verifySignature(
  header: string | null,
  body: Uint8Array,
  secret: string
): boolean {
  if (!header) {
    return false;
  }
  const fields = header.split(",").map((part) => part.trim());
  const times = fields.filter((part) => part.startsWith("t="));
  const timestamp = times[0]?.slice(2);
  const signatures = fields.filter((part) => part.startsWith("s="));
  if (
    times.length !== 1 ||
    !TIMESTAMP.test(times[0]) ||
    !signatures.length ||
    signatures.some((s) => !SIGNATURE.test(s)) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300
  ) {
    return false;
  }
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(body)
    .digest();
  return signatures.some((s) =>
    timingSafeEqual(expected, Buffer.from(s.slice(2), "hex"))
  );
}

function id(value: unknown): string {
  if (
    (typeof value === "string" ||
      typeof value === "bigint" ||
      (typeof value === "number" && Number.isSafeInteger(value))) &&
    TIKTOK_ID.test(String(value))
  ) {
    return String(value);
  }
  throw new Error("Invalid TikTok ID");
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalize the nested notification to the same shape as the history API. */
export function parseWebhook(
  body: Uint8Array,
  businessId: string
): TikTokComment | null {
  const event: unknown = JSON.parse(new TextDecoder().decode(body));
  if (!record(event) || typeof event.event !== "string") {
    throw new Error("Invalid TikTok event");
  }
  if (event.event !== "comment.update" || event.user_openid !== businessId) {
    return null;
  }
  if (typeof event.content !== "string") {
    throw new Error("Missing comment content");
  }
  // TikTok sends unquoted 64-bit IDs inside the serialized content field.
  const data: unknown = JSONParse(event.content);
  if (!record(data)) {
    throw new Error("Invalid comment content");
  }
  if (
    data.comment_action !== "insert" ||
    data.text == null ||
    data.text === ""
  ) {
    return null;
  }
  if (
    (data.comment_type !== "comment" && data.comment_type !== "reply") ||
    typeof data.text !== "string" ||
    typeof data.unique_identifier !== "string" ||
    !data.unique_identifier ||
    typeof data.timestamp !== "number" ||
    !Number.isSafeInteger(data.timestamp) ||
    data.timestamp <= 0
  ) {
    throw new Error("Invalid TikTok comment");
  }
  return {
    comment_id: id(data.comment_id),
    video_id: id(data.video_id),
    ...(data.comment_type === "reply"
      ? { parent_comment_id: id(data.parent_comment_id) }
      : {}),
    unique_identifier: data.unique_identifier,
    create_time: String(
      data.timestamp >= 1e12 ? data.timestamp / 1000 : data.timestamp
    ),
    text: data.text,
  };
}
