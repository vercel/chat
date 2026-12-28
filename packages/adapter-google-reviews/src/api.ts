import {
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  parseRetryAfter,
  ResourceNotFoundError,
  ValidationError,
} from "@chat-adapter/shared";
import { z } from "zod";
import { BodyTooLargeError, readJson } from "./body";
import {
  type GoogleReviewsAdapterConfig,
  replySchema,
  reviewSchema,
} from "./types";

const platform = "google-reviews";
const tokenSchema = z.object({
  access_token: z.string().trim().min(1),
  expires_in: z.number().positive(),
});

async function send(request: typeof fetch, url: string, init: RequestInit) {
  try {
    return await request(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new NetworkError(platform);
  }
}

async function parseResponse<T>(
  response: Response,
  schema: z.ZodType<T>,
  kind: "token" | "review" | "reply"
) {
  const data = await readJson(response, 256 * 1024).catch((error: unknown) => {
    if (
      !response.body ||
      error instanceof SyntaxError ||
      error instanceof BodyTooLargeError ||
      (error instanceof TypeError &&
        "code" in error &&
        error.code === "ERR_ENCODING_INVALID_ENCODED_DATA")
    ) {
      return undefined;
    }
    throw new NetworkError(platform);
  });
  const result = schema.safeParse(data);
  if (result.success) {
    return result.data;
  }
  if (kind === "token") {
    throw new AuthenticationError(platform, "Invalid Google OAuth response");
  }
  throw new ValidationError(platform, `Invalid Google ${kind} response`);
}

function tokenProvider(
  config: GoogleReviewsAdapterConfig,
  request: typeof fetch
) {
  const useOAuth =
    config.clientId !== undefined ||
    config.clientSecret !== undefined ||
    config.refreshToken !== undefined;
  const token =
    config.accessToken ??
    (useOAuth
      ? undefined
      : process.env.GOOGLE_REVIEWS_ACCESS_TOKEN?.trim() || undefined);
  if (typeof token === "string" && !token.trim()) {
    throw new ValidationError(platform, "accessToken cannot be blank");
  }
  if (token) {
    return { get: typeof token === "function" ? token : () => token };
  }
  const clientId = config.clientId ?? process.env.GOOGLE_REVIEWS_CLIENT_ID;
  const clientSecret =
    config.clientSecret ?? process.env.GOOGLE_REVIEWS_CLIENT_SECRET;
  const refreshToken =
    config.refreshToken ?? process.env.GOOGLE_REVIEWS_REFRESH_TOKEN;
  if (!(clientId && clientSecret && refreshToken)) {
    throw new ValidationError(
      platform,
      "Provide accessToken or clientId, clientSecret and refreshToken for Google Reviews"
    );
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  let cached: { token: string; expires: number } | undefined;
  let pending: Promise<string> | undefined;
  const refresh = async () => {
    const response = await send(
      request,
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        body,
      }
    );
    if (!response.ok) {
      throw new AuthenticationError(
        platform,
        "Google OAuth token refresh failed"
      );
    }
    const data = await parseResponse(response, tokenSchema, "token");
    cached = {
      token: data.access_token,
      expires: Date.now() + (data.expires_in - 60) * 1000,
    };
    return cached.token;
  };
  return {
    get() {
      if (cached && cached.expires > Date.now()) {
        return cached.token;
      }
      pending ??= refresh().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    invalidate(rejected: string) {
      if (cached?.token === rejected) {
        cached = undefined;
      }
    },
  };
}

export class ReviewsClient {
  private readonly fetch: typeof globalThis.fetch;
  private readonly token;

  constructor(config: GoogleReviewsAdapterConfig) {
    this.fetch = config.fetch ?? globalThis.fetch;
    this.token = tokenProvider(config, this.fetch);
  }

  private async request(
    name: string,
    method: "GET" | "PUT" | "DELETE",
    comment?: string
  ) {
    const token = (await this.token.get())?.trim();
    if (!token) {
      throw new AuthenticationError(platform);
    }
    const path = method === "GET" ? name : `${name}/reply`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    };
    const init: RequestInit = { method, headers };
    if (comment !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify({ comment });
    }
    const response = await send(
      this.fetch,
      `https://mybusiness.googleapis.com/v4/${path}`,
      init
    );
    switch (response.status) {
      case 401:
        this.token.invalidate?.(token);
        throw new AuthenticationError(platform);
      case 403:
        throw new PermissionError(
          platform,
          "access Google Business Profile reviews",
          "business.manage"
        );
      case 404:
        throw new ResourceNotFoundError(platform, "review or reply", name);
      case 429:
        throw new AdapterRateLimitError(
          platform,
          parseRetryAfter(response.headers.get("retry-after"))
        );
      case 400:
        throw new ValidationError(
          platform,
          "Google rejected the review request"
        );
      default:
        if (!response.ok) {
          throw new NetworkError(
            platform,
            `Google Reviews returned HTTP ${response.status}`
          );
        }
    }
    return response;
  }

  async get(name: string) {
    const response = await this.request(name, "GET");
    const review = await parseResponse(response, reviewSchema, "review");
    if (review.name !== name || review.reviewId !== name.split("/").at(-1)) {
      throw new ValidationError(platform, "Google returned a different review");
    }
    return review;
  }

  async updateReply(name: string, comment: string) {
    const response = await this.request(name, "PUT", comment);
    return parseResponse(response, replySchema, "reply");
  }

  async deleteReply(name: string) {
    await this.request(name, "DELETE");
  }
}
