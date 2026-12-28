import { ValidationError } from "@chat-adapter/shared";
import { z } from "zod";
import type { GoogleReviewsThreadId } from "./types";
import { PushError } from "./webhook";

const numeric = /^\d+$/;
const opaque = /^[A-Za-z0-9_-]+={0,2}$/;
const resource = /^accounts\/(\d+)\/locations\/(\d+)\/reviews\/([\w-]+={0,2})$/;

export function parseName(name: string): GoogleReviewsThreadId {
  const match = resource.exec(name);
  if (!match) {
    throw new ValidationError("google-reviews", "Invalid review name");
  }
  return { accountId: match[1], locationId: match[2], reviewId: match[3] };
}

export function encode(
  { accountId, locationId, reviewId }: GoogleReviewsThreadId,
  expected: string
) {
  if (
    accountId !== expected ||
    !numeric.test(locationId) ||
    !opaque.test(reviewId)
  ) {
    throw new ValidationError(
      "google-reviews",
      "Invalid review IDs or unexpected account"
    );
  }
  return `google-reviews:${accountId}:${locationId}:${reviewId}`;
}

export function decode(id: string, expected: string): GoogleReviewsThreadId {
  const [platform, accountId, locationId, reviewId, ...rest] = id.split(":");
  const ids = { accountId, locationId, reviewId };
  if (
    platform !== "google-reviews" ||
    rest.length ||
    !reviewId ||
    encode(ids, expected) !== id
  ) {
    throw new ValidationError("google-reviews", "Invalid review thread ID");
  }
  return ids;
}

const notification = z.record(z.string(), z.unknown());

export function parseNotification(value: unknown, account: string) {
  const parsed = notification.safeParse(value);
  if (!parsed.success) {
    throw new PushError(400, "Invalid notification");
  }
  const data = parsed.data;
  // Push deliveries use short resource keys. The Notifications API also
  // documents the resource names as review_name and location_name.
  const type = data.type ?? data.notificationType ?? data.notification_type;
  if (typeof type !== "string" || !type) {
    throw new PushError(400, "Missing notification type");
  }
  if (type !== "NEW_REVIEW" && type !== "UPDATED_REVIEW") {
    return null;
  }
  const name = data.review ?? data.reviewName ?? data.review_name;
  const location = data.location ?? data.locationName ?? data.location_name;
  if (typeof name !== "string" || !resource.test(name)) {
    throw new PushError(400, "Invalid review resource");
  }
  const { accountId, locationId } = parseName(name);
  if (accountId !== account) {
    throw new PushError(403, "Unexpected Google Business Profile account");
  }
  if (
    location !== undefined &&
    location !== `accounts/${account}/locations/${locationId}` &&
    location !== `locations/${locationId}`
  ) {
    throw new PushError(400, "Mismatched review location");
  }
  return { name, updated: type === "UPDATED_REVIEW" };
}
