import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TikTokApi } from "./api";

const api = new TikTokApi("account+/=", "test-token");
const videoId = "7111111111111111111";
const commentId = "7222222222222222222";
const root = {
  video_id: videoId,
  comment_id: commentId,
  create_time: "1701334608",
  text: "Any updates?",
  unique_identifier: "viewer+/=",
  display_name: "Viewer",
  status: "PUBLIC",
};
const reply = {
  video_id: videoId,
  parent_comment_id: commentId,
  comment_id: "7333333333333333333",
  create_time: "1701334609",
  text: "Yes! 🙂",
  unique_identifier: "creator+/=",
};
const first = { ...reply, status: "PUBLIC" };
const second = {
  ...first,
  comment_id: "7444444444444444444",
  create_time: "1701334610",
};
const fetchMock = vi.fn<typeof fetch>();

function success(data: unknown) {
  fetchMock.mockResolvedValueOnce(
    Response.json({ code: 0, message: "OK", data })
  );
}

function request(index = 0) {
  const [url, init] = fetchMock.mock.calls[index];
  return new Request(url, init);
}

describe("TikTok comment API", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock.mockReset());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves fresh credentials for each operation", async () => {
    const client = new TikTokApi(
      "business",
      vi.fn().mockReturnValueOnce("first").mockResolvedValueOnce("second")
    );
    success({ comments: [root] });
    success(reply);
    await client.root(videoId, commentId);
    await client.reply(videoId, commentId, reply.text);
    expect(request().headers.get("access-token")).toBe("first");
    expect(request(1).headers.get("access-token")).toBe("second");
  });

  it.each([
    () => "  ",
    () => {
      throw new Error("test-token");
    },
    () => Promise.reject(new Error("test-token")),
  ])("sanitizes credential failures without making a request (%#)", async (provider) => {
    const client = new TikTokApi("business", provider);
    await expect(client.comment(videoId, commentId)).rejects.toMatchObject({
      code: "AUTH_FAILED",
      message: expect.not.stringContaining("test-token"),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts the reply as JSON and returns the created comment with full-precision IDs", async () => {
    success(reply);
    expect(await api.reply(videoId, commentId, reply.text)).toEqual(reply);
    expect(fetchMock).toHaveBeenCalledOnce();
    const sent = request();
    expect(sent.url).toBe(
      "https://business-api.tiktok.com/open_api/v1.3/business/comment/reply/create/"
    );
    expect(sent.method).toBe("POST");
    expect(sent.headers.get("access-token")).toBe("test-token");
    expect(sent.headers.get("content-type")).toBe("application/json");
    expect(sent.redirect).toBe("error");
    expect(await sent.json()).toEqual({
      business_id: "account+/=",
      video_id: videoId,
      comment_id: commentId,
      text: "Yes! 🙂",
    });
  });

  it("looks up a public root by its string ID without fetching the entire video", async () => {
    success({ comments: [root] });
    expect(await api.root(videoId, commentId)).toEqual(root);
    expect(fetchMock).toHaveBeenCalledOnce();
    const sent = request();
    const url = new URL(sent.url);
    expect(url.pathname).toBe("/open_api/v1.3/business/comment/list/");
    expect(sent.method).toBe("GET");
    expect(sent.headers.get("access-token")).toBe("test-token");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      business_id: "account+/=",
      video_id: videoId,
      comment_ids: '["7222222222222222222"]',
      status: "PUBLIC",
    });
  });

  it.each([
    { comments: [] },
    { comments: [{ ...root, status: "HIDDEN" }] },
    { comments: [{ ...root, comment_id: "123" }] },
    { comments: [{ ...root, parent_comment_id: "123" }] },
  ])("returns null when the requested public root is absent (%#)", async (data) => {
    success(data);
    expect(await api.root(videoId, commentId)).toBeNull();
  });

  it("looks up a public reply by ID without treating it as the root", async () => {
    success({ comments: [first] });
    success({ comments: [first] });
    expect(await api.comment(videoId, first.comment_id)).toEqual(first);
    expect(new URL(request().url).searchParams.get("comment_ids")).toBe(
      '["7333333333333333333"]'
    );
    expect(await api.root(videoId, first.comment_id)).toBeNull();
  });

  it.each([
    null,
    "",
  ])("normalizes a missing parent and nullable image metadata (%#)", async (parent) => {
    const image = {
      video_id: videoId,
      comment_id: commentId,
      unique_identifier: "viewer",
      create_time: "1701334608",
      status: "PUBLIC",
      image_url: "https://example.com/image.png",
    };
    success({
      comments: [
        {
          ...image,
          text: null,
          owner: null,
          display_name: null,
          username: null,
          parent_comment_id: parent,
        },
      ],
    });
    expect(await api.root(videoId, commentId)).toStrictEqual(image);
  });

  it.each([
    { comments: null },
    {},
    { comments: [{ status: "HIDDEN" }] },
  ])("accepts an empty final page or redacted hidden comments (%#)", async (data) => {
    success({ ...data, has_more: false });
    expect(
      await api.replies(videoId, commentId, { direction: "backward", limit: 2 })
    ).toEqual({ comments: [] });
  });

  it.each([
    {},
    { comments: "not a list" },
    { comments: [null] },
    { comments: [{ ...root, status: null }] },
    { comments: [{ ...root, comment_id: "-5" }] },
    { comments: [{ ...root, video_id: "1.5" }] },
    { comments: [{ ...root, parent_comment_id: "not-a-comment" }] },
    { comments: [{ ...root, unique_identifier: " " }] },
    { comments: [{ ...root, text: 42 }] },
  ])("rejects malformed public results instead of returning a missing comment (%#)", async (data) => {
    success(data);
    await expect(api.comment(videoId, commentId)).rejects.toMatchObject({
      name: "AdapterError",
    });
  });

  it("preserves large unquoted page cursors across requests", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        '{"code":0,"data":{"comments":[],"has_more":true,"cursor":9223372036854775807}}'
      )
    );
    success({ comments: [first], has_more: false });
    const options = { direction: "forward", limit: 2 } as const;
    const page = await api.replies(videoId, commentId, options);
    expect(page.nextCursor).toBe("9223372036854775807");
    await api.replies(videoId, commentId, {
      ...options,
      cursor: page.nextCursor,
    });
    expect(new URL(request(1).url).searchParams.get("cursor")).toBe(
      "9223372036854775807"
    );
  });

  it("keeps the newest reply first and follows has_more even for a short page", async () => {
    success({
      comments: [second, { ...first, status: "HIDDEN" }, first],
      cursor: 23,
      has_more: true,
    });
    const page = await api.replies(videoId, commentId, {
      direction: "backward",
      limit: 50,
      cursor: "10",
    });
    expect(page).toEqual({ comments: [second, first], nextCursor: "23" });
    expect(fetchMock).toHaveBeenCalledOnce();
    const sent = request();
    const url = new URL(sent.url);
    expect(sent.method).toBe("GET");
    expect(url.pathname).toBe("/open_api/v1.3/business/comment/reply/list/");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      business_id: "account+/=",
      video_id: videoId,
      comment_id: commentId,
      status: "PUBLIC",
      sort_field: "create_time",
      sort_order: "desc",
      cursor: "10",
      max_count: "30",
    });
  });

  it("requests oldest replies first and omits the final cursor", async () => {
    success({ comments: [first, second], cursor: 2, has_more: false });
    const page = await api.replies(videoId, commentId, {
      direction: "forward",
      limit: 2,
    });
    expect(page).toEqual({ comments: [first, second] });
    expect(
      Object.fromEntries(new URL(request().url).searchParams)
    ).toMatchObject({
      sort_order: "asc",
      cursor: "0",
      max_count: "2",
    });
  });

  it.each([
    " ",
    "x".repeat(1201),
  ])("rejects invalid reply text before sending it (%#)", async (text) => {
    await expect(api.reply(videoId, commentId, text)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects missing IDs and invalid cursors before fetching comments", async () => {
    await expect(api.root("not-a-video", commentId)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(api.reply(videoId, "-1", reply.text)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(api.root(videoId, "")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(
      api.replies(videoId, commentId, {
        cursor: "-1",
        direction: "forward",
        limit: 3,
      })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects numeric IDs instead of returning a rounded comment ID", async () => {
    success({ ...reply, comment_id: Number(reply.comment_id) });
    await expect(
      api.reply(videoId, commentId, reply.text)
    ).rejects.toMatchObject({ name: "AdapterError" });
  });

  it("rejects an unchanged cursor rather than repeatedly fetching the same page", async () => {
    success({ comments: [], cursor: 10, has_more: true });
    await expect(
      api.replies(videoId, commentId, {
        direction: "forward",
        limit: 1,
        cursor: "10",
      })
    ).rejects.toMatchObject({ name: "AdapterError" });
  });

  it.each([
    [401, "AUTH_FAILED"],
    [403, "PERMISSION_DENIED"],
    [503, "503"],
  ] as const)("reports HTTP %i without exposing the response body", async (status, code) => {
    fetchMock.mockResolvedValueOnce(new Response("test-token", { status }));
    await expect(api.root(videoId, commentId)).rejects.toMatchObject({
      code,
      message: expect.not.stringContaining("test-token"),
    });
  });

  it("reports throttling with the server's retry delay", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "Retry-After": "15" } })
    );
    await expect(api.root(videoId, commentId)).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryAfter: 15,
    });
  });

  it.each([
    [40102, "AUTH_FAILED"],
    [40104, "AUTH_FAILED"],
    [40105, "AUTH_FAILED"],
    [40106, "AUTH_FAILED"],
    [40001, "PERMISSION_DENIED"],
    [40125, "PERMISSION_DENIED"],
    [40016, "RATE_LIMITED"],
    [40100, "RATE_LIMITED"],
    [40132, "RATE_LIMITED"],
    [40133, "RATE_LIMITED"],
  ] as const)("maps TikTok code %i on HTTP 200 without exposing the response message", async (code, expected) => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { code, message: "test-token" },
        { headers: { "retry-after": "15" } }
      )
    );
    await expect(
      api.reply(videoId, commentId, reply.text)
    ).rejects.toMatchObject({
      code: expected,
      message: expect.not.stringContaining("test-token"),
      ...(expected === "RATE_LIMITED" && { retryAfter: 15 }),
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reports API failure codes on HTTP 200 without exposing response messages", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ code: 40002, message: "Invalid: test-token", data: {} })
    );
    await expect(api.root(videoId, commentId)).rejects.toMatchObject({
      adapter: "tiktok",
      code: "40002",
      message: expect.not.stringContaining("test-token"),
    });
  });

  it("keeps sensitive data out of network and malformed response errors", async () => {
    fetchMock.mockRejectedValueOnce(new Error("Invalid header: test-token"));
    await expect(api.root(videoId, commentId)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      message: expect.not.stringContaining("test-token"),
      originalError: undefined,
    });
    fetchMock.mockResolvedValueOnce(new Response("test-token"));
    await expect(api.root(videoId, commentId)).rejects.toMatchObject({
      name: "AdapterError",
      message: expect.not.stringContaining("test-token"),
    });
  });
});
