import type { Logger } from "chat";
import { z } from "zod";

export interface GoogleReviewsAdapterConfig {
  accessToken?: string | (() => string | Promise<string>);
  accountId?: string;
  clientId?: string;
  clientSecret?: string;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  pubsubAudience?: string;
  pubsubServiceAccountEmail?: string;
  refreshToken?: string;
  subscription?: string;
  userName?: string;
}

export interface GoogleReviewsThreadId {
  accountId: string;
  locationId: string;
  reviewId: string;
}

const timestamp = z.iso.datetime({ offset: true });
export const replySchema = z.looseObject({
  comment: z.string(),
  reviewReplyState: z.string().optional(),
  policyViolation: z.string().optional(),
  updateTime: timestamp,
});
export const reviewSchema = z.looseObject({
  name: z.string(),
  reviewId: z.string(),
  reviewer: z
    .looseObject({
      displayName: z.string().optional(),
      isAnonymous: z.boolean().optional(),
      profilePhotoUrl: z.string().optional(),
    })
    .optional(),
  starRating: z
    .enum(["STAR_RATING_UNSPECIFIED", "ONE", "TWO", "THREE", "FOUR", "FIVE"])
    .optional(),
  comment: z.string().optional(),
  createTime: timestamp,
  updateTime: timestamp,
  reviewReply: replySchema.optional(),
});

export type GoogleReview = z.infer<typeof reviewSchema>;
export type GoogleReviewReply = z.infer<typeof replySchema>;
export type GoogleReviewsRawMessage =
  | { kind: "review"; review: GoogleReview }
  | { kind: "reply"; reviewName: string; reply: GoogleReviewReply };
