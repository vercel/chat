import {
  AdapterError,
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  parseRetryAfter,
  ValidationError,
} from "@chat-adapter/shared";
import { JSONParse } from "json-with-bigint";
import type { TikTokAccessToken } from "./types";
import { TIKTOK_ID } from "./webhook";

const COMMENT_API =
  "https://business-api.tiktok.com/open_api/v1.3/business/comment/";
const INTEGER = /^(?:0|[1-9]\d*)$/;
const OPTIONAL_STRINGS = [
  "text",
  "display_name",
  "username",
  "image_url",
  "status",
] as const;

export interface TikTokComment {
  comment_id: string;
  create_time: string;
  display_name?: string;
  image_url?: string;
  owner?: boolean;
  parent_comment_id?: string;
  status?: string;
  text?: string;
  unique_identifier: string;
  username?: string;
  video_id: string;
}

function invalidResponse(): AdapterError {
  return new AdapterError("Invalid TikTok comment API response", "tiktok");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && TIKTOK_ID.test(value);
}

function parseComment(value: unknown): TikTokComment {
  if (
    !(isRecord(value) && isId(value.comment_id) && isId(value.video_id)) ||
    typeof value.unique_identifier !== "string" ||
    !value.unique_identifier.trim() ||
    typeof value.create_time !== "string" ||
    !INTEGER.test(value.create_time) ||
    !Number.isFinite(new Date(Number(value.create_time) * 1000).getTime())
  ) {
    throw invalidResponse();
  }
  const comment: TikTokComment = {
    comment_id: value.comment_id,
    video_id: value.video_id,
    unique_identifier: value.unique_identifier,
    create_time: value.create_time,
  };
  if (value.parent_comment_id != null && value.parent_comment_id !== "") {
    if (!isId(value.parent_comment_id)) {
      throw invalidResponse();
    }
    comment.parent_comment_id = value.parent_comment_id;
  }
  if (value.owner != null) {
    if (typeof value.owner !== "boolean") {
      throw invalidResponse();
    }
    comment.owner = value.owner;
  }
  for (const key of OPTIONAL_STRINGS) {
    const field = value[key];
    if (field != null) {
      if (typeof field !== "string") {
        throw invalidResponse();
      }
      comment[key] = field;
    }
  }
  return comment;
}

function publicComments(data: Record<string, unknown>): TikTokComment[] {
  if (data.comments == null && data.has_more === false) {
    return [];
  }
  if (!Array.isArray(data.comments)) {
    throw invalidResponse();
  }
  const comments: TikTokComment[] = [];
  for (const item of data.comments) {
    if (item?.status === "HIDDEN") {
      continue;
    }
    if (item?.status !== "PUBLIC") {
      throw invalidResponse();
    }
    comments.push(parseComment(item));
  }
  return comments;
}

async function resolveAccessToken(source: TikTokAccessToken): Promise<string> {
  let token: string;
  try {
    token = typeof source === "function" ? await source() : source;
  } catch {
    throw new AuthenticationError("tiktok");
  }
  if (typeof token !== "string" || !token.trim()) {
    throw new AuthenticationError("tiktok");
  }
  return token.trim();
}

// TikTok reports API errors in the response body even on HTTP 200.
function requestError(
  response: Response,
  post: boolean,
  code = response.status
): AdapterError {
  switch (code) {
    case 401:
    case 40102:
    case 40104:
    case 40105:
    case 40106:
      return new AuthenticationError("tiktok");
    case 403:
    case 40001:
    case 40125:
      return new PermissionError(
        "tiktok",
        post ? "reply to comments" : "read comments"
      );
    case 429:
    case 40016:
    case 40100:
    case 40132:
    case 40133:
      return new AdapterRateLimitError(
        "tiktok",
        parseRetryAfter(response.headers.get("retry-after"))
      );
    default:
      return new AdapterError(
        `TikTok request failed (${response.ok ? "code" : "HTTP"} ${code})`,
        "tiktok",
        String(code)
      );
  }
}

export class TikTokApi {
  readonly #accessToken: TikTokAccessToken;
  private readonly businessId: string;

  constructor(businessId: string, accessToken: TikTokAccessToken) {
    if (
      !businessId.trim() ||
      (typeof accessToken !== "function" && !accessToken.trim())
    ) {
      throw new ValidationError(
        "tiktok",
        "TikTok requires a business ID and access token"
      );
    }
    this.businessId = businessId;
    this.#accessToken = accessToken;
  }

  async reply(
    videoId: string,
    commentId: string,
    text: string
  ): Promise<TikTokComment> {
    if (!text.trim() || [...text].length > 1200) {
      throw new ValidationError(
        "tiktok",
        "A TikTok reply must contain 1 to 1,200 characters"
      );
    }
    const reply = parseComment(
      await this.request("reply/create", videoId, commentId, { text })
    );
    if (reply.video_id !== videoId || reply.parent_comment_id !== commentId) {
      throw invalidResponse();
    }
    return reply;
  }

  async comment(
    videoId: string,
    commentId: string
  ): Promise<TikTokComment | null> {
    const data = await this.request("list", videoId, commentId);
    return (
      publicComments(data).find(
        (comment) =>
          comment.video_id === videoId && comment.comment_id === commentId
      ) ?? null
    );
  }

  async root(
    videoId: string,
    commentId: string
  ): Promise<TikTokComment | null> {
    const comment = await this.comment(videoId, commentId);
    return comment?.parent_comment_id ? null : comment;
  }

  async replies(
    videoId: string,
    commentId: string,
    options: {
      cursor?: string;
      limit: number;
      direction: "forward" | "backward";
    }
  ): Promise<{ comments: TikTokComment[]; nextCursor?: string }> {
    const { cursor = "0", limit, direction } = options;
    if (!(INTEGER.test(cursor) && Number.isInteger(limit)) || limit < 1) {
      throw new ValidationError(
        "tiktok",
        "Invalid TikTok reply cursor or page size"
      );
    }
    const data = await this.request("reply/list", videoId, commentId, {
      sort_field: "create_time",
      sort_order: direction === "forward" ? "asc" : "desc",
      cursor,
      max_count: String(Math.min(30, limit)),
    });
    const comments = publicComments(data);
    if (
      comments.some(
        (comment) => comment.video_id !== videoId || !comment.parent_comment_id
      )
    ) {
      throw invalidResponse();
    }
    if (data.has_more === false) {
      return { comments };
    }
    if (
      data.has_more !== true ||
      !(
        typeof data.cursor === "bigint" ||
        (typeof data.cursor === "number" && Number.isSafeInteger(data.cursor))
      ) ||
      data.cursor < 0 ||
      String(data.cursor) === cursor
    ) {
      throw invalidResponse();
    }
    return { comments, nextCursor: String(data.cursor) };
  }

  private async request(
    path: "list" | "reply/list" | "reply/create",
    videoId: string,
    commentId: string,
    fields: Record<string, string> = {}
  ): Promise<Record<string, unknown>> {
    if (!(isId(videoId) && isId(commentId))) {
      throw new ValidationError("tiktok", "Invalid TikTok video or comment ID");
    }
    const post = path === "reply/create";
    const params: Record<string, string> = {
      business_id: this.businessId,
      video_id: videoId,
      ...fields,
    };
    if (path === "list") {
      params.comment_ids = JSON.stringify([commentId]);
    } else {
      params.comment_id = commentId;
    }
    const url = new URL(`${COMMENT_API}${path}/`);
    if (!post) {
      params.status = "PUBLIC";
      url.search = new URLSearchParams(params).toString();
    }
    const token = await resolveAccessToken(this.#accessToken);
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: post ? "POST" : "GET",
        headers: {
          "Access-Token": token,
          ...(post && { "Content-Type": "application/json" }),
        },
        body: post ? JSON.stringify(params) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new NetworkError("tiktok");
    }
    if (!response.ok) {
      throw requestError(response, post);
    }
    let body: unknown;
    try {
      body = JSONParse(await response.text());
    } catch {
      throw invalidResponse();
    }
    if (
      !isRecord(body) ||
      typeof body.code !== "number" ||
      !Number.isSafeInteger(body.code)
    ) {
      throw invalidResponse();
    }
    if (body.code !== 0) {
      throw requestError(response, post, body.code);
    }
    if (!isRecord(body.data)) {
      throw invalidResponse();
    }
    return body.data;
  }
}
