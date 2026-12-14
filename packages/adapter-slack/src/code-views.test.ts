import { ValidationError } from "@chat-adapter/shared";
import { describe, expect, it, vi } from "vitest";
import { createCodeViews } from "./code-views";

const changes = "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n";
const pr = {
  type: "pull_request",
  key: "acme/web#42",
  prUrl: "https://github.com/acme/web/pull/42/files",
  name: "Login tests",
} as const;
const saved = {
  ok: true,
  type: "pull_request",
  view_id: "CtPR",
  file_id: "",
  content_version: 1,
  pr_url: "https://github.com/acme/web/pull/42",
};
const code = {
  ok: true,
  type: "diff",
  view_id: "code",
  file_id: "F1",
  content_version: 2,
};
const fallbackDiff = { key: "changes", diff: changes, name: "Changes" };

function platformError(error: string) {
  return Object.assign(new Error(error), {
    code: "slack_webapi_platform_error",
    data: { error },
  });
}

describe("Slack Code context and views", () => {
  it("replaces or clears the context bar without changing the PR rollup", async () => {
    const call = vi.fn();
    const views = createCodeViews(call);
    const item = {
      key: "repo",
      label: "acme/web",
      icon: "folder",
      url: "https://github.com/acme/web",
    } as const;
    await views.setContext([item]);
    await views.setPrStatus("draft");
    await views.setContext([]);
    await views.setPrStatus(null);
    expect(call.mock.calls).toEqual([
      [
        "agents.conversations.setProperties",
        { code_channel: { context_bar_items: [item] } },
      ],
      [
        "agents.conversations.setProperties",
        { code_channel: { pr_status: "draft" } },
      ],
      [
        "agents.conversations.setProperties",
        { code_channel: { context_bar_items: [] } },
      ],
      [
        "agents.conversations.setProperties",
        { code_channel: { pr_status: "" } },
      ],
    ]);
  });
  it("rejects items Slack would truncate, invalid keys and oversized UTF-8 diffs before writing", async () => {
    const call = vi.fn();
    const views = createCodeViews(call);
    const item = { key: "repo", label: "repo" };
    for (const items of [
      [item, item],
      Array.from({ length: 6 }, (_, index) => ({
        ...item,
        key: String(index),
      })),
      [{ ...item, key: "x".repeat(65) }],
      [{ ...item, label: "a".repeat(129) }],
    ]) {
      await expect(views.setContext(items)).rejects.toThrow(ValidationError);
    }
    await expect(
      views.setView({ type: "diff", diff: "é".repeat(500001) })
    ).rejects.toThrow(ValidationError);
    await expect(views.setView({ ...pr, key: " " })).rejects.toThrow(
      ValidationError
    );
    await expect(
      views.setView({
        ...pr,
        prUrl: "https://example.com/a/b/pull/1",
        fallbackDiff,
      })
    ).rejects.toThrow(ValidationError);
    await expect(
      views.setView({ ...pr, fallbackDiff: { diff: " " } })
    ).rejects.toThrow(ValidationError);
    await expect(views.removeView({ viewId: "" })).rejects.toThrow(
      ValidationError
    );
    expect(call).not.toHaveBeenCalled();
  });
  it("writes the Code tab without a key, then updates a keyed tab including cleared branch labels", async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce(code)
      .mockResolvedValue({ ...code, view_id: "Ct1" });
    const views = createCodeViews(call);
    expect(await views.setView({ type: "diff", diff: changes })).toEqual({
      type: "diff",
      viewId: "code",
      fileId: "F1",
      contentVersion: 2,
      warnings: [],
    });
    await views.setView({
      type: "diff",
      ...fallbackDiff,
      baseBranch: "main",
      headBranch: "fix",
    });
    await views.setView({
      type: "diff",
      ...fallbackDiff,
      headBranch: "",
      diff: "",
    });
    expect(call.mock.calls).toEqual([
      ["agents.conversations.setView", { type: "diff", content: changes }],
      [
        "agents.conversations.setView",
        {
          type: "diff",
          view_key: "changes",
          name: "Changes",
          content: changes,
          base_branch: "main",
          head_branch: "fix",
        },
      ],
      [
        "agents.conversations.setView",
        {
          type: "diff",
          view_key: "changes",
          name: "Changes",
          content: "",
          head_branch: "",
        },
      ],
    ]);
  });
  it("keeps the canonical PR URL and never includes fallback text in the PR request", async () => {
    const call = vi.fn().mockResolvedValue(saved);
    const result = await createCodeViews(call).setView({ ...pr, fallbackDiff });
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "agents.conversations.setView",
      { type: pr.type, view_key: pr.key, pr_url: pr.prUrl, name: pr.name }
    );
    expect(result).toEqual({
      type: pr.type,
      viewId: saved.view_id,
      contentVersion: 1,
      prUrl: saved.pr_url,
      warnings: [],
    });
  });
  it("keeps a disconnected PR without sharing any diff unless explicitly supplied", async () => {
    const call = vi
      .fn()
      .mockResolvedValue({ ...saved, warning: "github_not_connected" });
    expect(await createCodeViews(call).setView(pr)).toMatchObject({
      viewId: "CtPR",
      warnings: ["github_not_connected"],
    });
    expect(call).toHaveBeenCalledOnce();
  });
  it("keeps both IDs and the warnings when the saved PR tab cannot load", async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        ...saved,
        response_metadata: {
          warnings: ["github_not_connected", "another_warning"],
        },
      })
      .mockResolvedValueOnce({ ...code, view_id: "CtDiff" });
    const result = await createCodeViews(call).setView({ ...pr, fallbackDiff });
    expect(result).toMatchObject({
      type: "diff",
      viewId: "CtDiff",
      savedPrViewId: "CtPR",
      fallbackReason: "github_not_connected",
      warnings: ["github_not_connected", "another_warning"],
    });
    expect(call).toHaveBeenLastCalledWith("agents.conversations.setView", {
      type: "diff",
      view_key: "changes",
      content: changes,
      name: "Changes",
    });
  });
  it("uses an opt-in Code tab fallback when the workspace rejects PR tabs", async () => {
    const error = platformError("invalid_view_type");
    const call = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(code);
    const views = createCodeViews(call);
    await expect(views.setView(pr)).rejects.toBe(error);
    const result = await views.setView({
      ...pr,
      fallbackDiff: { diff: changes },
    });
    expect(result).toMatchObject({
      type: "diff",
      viewId: "code",
      fallbackReason: "invalid_view_type",
    });
    expect(result.savedPrViewId).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(3);
  });
  it.each([
    "not_authorized",
    "not_view_owner",
    "pr_link_failed",
    "too_many_views",
    "ratelimited",
  ])("propagates %s without publishing a fallback", async (error) => {
    const failure = platformError(error);
    const call = vi.fn().mockRejectedValue(failure);
    await expect(
      createCodeViews(call).setView({ ...pr, fallbackDiff })
    ).rejects.toBe(failure);
    expect(call).toHaveBeenCalledOnce();
  });
  it("reads session_views in creation order and removes by key or exact ID", async () => {
    const call = vi.fn().mockResolvedValueOnce({
      ok: true,
      views: [],
      session_views: [
        { ...code, date_added: 11 },
        {
          ...saved,
          date_added: 12,
          view_key: pr.key,
          name: pr.name,
          owner_bot_user_id: "U1",
        },
        { type: "canvas", view_id: "Ct2", date_added: 13, content_version: 4 },
      ],
    });
    const views = createCodeViews(call);
    expect(await views.listViews()).toEqual([
      {
        type: "diff",
        viewId: "code",
        fileId: "F1",
        contentVersion: 2,
        dateAdded: 11,
      },
      {
        type: pr.type,
        viewId: "CtPR",
        contentVersion: 1,
        dateAdded: 12,
        key: pr.key,
        name: pr.name,
        prUrl: saved.pr_url,
        ownerBotUserId: "U1",
      },
      { type: "canvas", viewId: "Ct2", contentVersion: 4, dateAdded: 13 },
    ]);
    await views.removeView(pr.key);
    await views.removeView({ viewId: "code" });
    expect(call.mock.calls).toEqual([
      ["agents.conversations.listViews", {}],
      ["agents.conversations.removeView", { view_key: pr.key }],
      ["agents.conversations.removeView", { view_id: "code" }],
    ]);
  });
  it("rejects malformed responses instead of reporting success or an empty channel", async () => {
    const views = createCodeViews(
      vi.fn().mockResolvedValue({ ok: true, views: [] })
    );
    await expect(views.listViews()).rejects.toThrow(ValidationError);
    await expect(views.setView(pr)).rejects.toThrow(ValidationError);
  });
});
