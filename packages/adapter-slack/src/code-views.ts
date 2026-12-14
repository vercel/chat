import { ValidationError } from "@chat-adapter/shared";
import { isRecord } from "./event";
import type {
  SlackCodeContextItem,
  SlackCodeDiff,
  SlackCodeView,
  SlackCodeViewInput,
  SlackCodeViewResult,
  SlackCodeViews,
} from "./types";

type Call = (method: string, args: Record<string, unknown>) => Promise<unknown>;
const PR_URL =
  /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?:[/?#].*)?$/i;
const MAX_DIFF_BYTES = 1_000_000;

function requireText(text: string, field: string, limit?: number) {
  if (typeof text !== "string" || !text.trim()) {
    throw new ValidationError(
      "slack",
      `Slack Code requires a nonempty ${field}`
    );
  }
  if (limit && [...text].length > limit) {
    throw new ValidationError(
      "slack",
      `Slack Code ${field} exceeds ${limit} characters`
    );
  }
}

function contextItems(items: readonly SlackCodeContextItem[]) {
  if (items.length > 5) {
    throw new ValidationError(
      "slack",
      "Slack Code supports at most 5 context items"
    );
  }
  const keys = new Set<string>();
  return items.map(({ key, label, icon, url }) => {
    requireText(key, "context key", 64);
    requireText(label, "context label", 128);
    if (url !== undefined) {
      requireText(url, "context URL", 2048);
    }
    if (keys.has(key)) {
      throw new ValidationError(
        "slack",
        "Slack Code context keys must be unique"
      );
    }
    keys.add(key);
    return { key, label, icon, url };
  });
}

function diffArgs({ baseBranch, diff, headBranch, key, name }: SlackCodeDiff) {
  if (key !== undefined) {
    requireText(key, "diff key");
  }
  if (typeof diff !== "string" || Buffer.byteLength(diff) > MAX_DIFF_BYTES) {
    throw new ValidationError(
      "slack",
      "Slack Code requires a diff of at most 1,000,000 bytes"
    );
  }
  return {
    type: "diff",
    content: diff,
    ...(key !== undefined ? { view_key: key, name } : {}),
    ...(baseBranch !== undefined ? { base_branch: baseBranch } : {}),
    ...(headBranch !== undefined ? { head_branch: headBranch } : {}),
  };
}

function warnings(response: Record<string, unknown>): string[] {
  const values = new Set<string>();
  if (typeof response.warning === "string") {
    for (const warning of response.warning.split(",")) {
      values.add(warning.trim());
    }
  }
  const metadata = response.response_metadata;
  if (isRecord(metadata) && Array.isArray(metadata.warnings)) {
    for (const warning of metadata.warnings) {
      if (typeof warning === "string") {
        values.add(warning);
      }
    }
  }
  return [...values];
}

function metadata(view: Record<string, unknown>) {
  if (
    typeof view.view_id !== "string" ||
    !view.view_id ||
    typeof view.content_version !== "number"
  ) {
    throw new ValidationError("slack", "Invalid Slack Code view metadata");
  }
  return {
    viewId: view.view_id,
    contentVersion: view.content_version,
    ...(typeof view.file_id === "string" && view.file_id
      ? { fileId: view.file_id }
      : {}),
    ...(typeof view.pr_url === "string" ? { prUrl: view.pr_url } : {}),
  };
}

function readView(view: unknown): SlackCodeView {
  if (
    !isRecord(view) ||
    typeof view.type !== "string" ||
    typeof view.date_added !== "number"
  ) {
    throw new ValidationError("slack", "Invalid entry in Slack session_views");
  }
  return {
    ...metadata(view),
    type: view.type,
    dateAdded: view.date_added,
    ...(typeof view.view_key === "string" ? { key: view.view_key } : {}),
    ...(typeof view.name === "string" ? { name: view.name } : {}),
    ...(typeof view.owner_bot_user_id === "string"
      ? { ownerBotUserId: view.owner_bot_user_id }
      : {}),
  };
}

async function publish(
  call: Call,
  args: Record<string, unknown>
): Promise<SlackCodeViewResult> {
  const response = await call("agents.conversations.setView", args);
  if (
    !(
      isRecord(response) &&
      (response.type === "diff" || response.type === "pull_request")
    )
  ) {
    throw new ValidationError(
      "slack",
      "Invalid agents.conversations.setView response"
    );
  }
  return {
    ...metadata(response),
    type: response.type,
    warnings: warnings(response),
  };
}

async function setView(
  call: Call,
  view: SlackCodeViewInput
): Promise<SlackCodeViewResult> {
  if (view.type === "diff") {
    return publish(call, diffArgs(view));
  }
  requireText(view.key, "pull request key");
  if (!PR_URL.test(view.prUrl)) {
    throw new ValidationError(
      "slack",
      "Slack Code requires an HTTPS pull request URL on github.com"
    );
  }
  // Validate before saving the PR. An empty diff is a deliberate clear on a
  // keyed tab, never a useful fallback for a PR that failed to load.
  if (view.fallbackDiff) {
    requireText(view.fallbackDiff.diff, "fallback diff");
  }
  const fallbackArgs = view.fallbackDiff && diffArgs(view.fallbackDiff);
  let pr: SlackCodeViewResult;
  try {
    pr = await publish(call, {
      type: "pull_request",
      view_key: view.key,
      pr_url: view.prUrl,
      name: view.name,
    });
  } catch (error) {
    // Workspaces without PR tabs reject the type. Never publish a diff on a
    // permission failure, a timeout, or an ambiguous write failure.
    if (
      !(
        fallbackArgs &&
        isRecord(error) &&
        error.code === "slack_webapi_platform_error" &&
        isRecord(error.data) &&
        error.data.error === "invalid_view_type"
      )
    ) {
      throw error;
    }
    const fallback = await publish(call, fallbackArgs);
    return { ...fallback, fallbackReason: "invalid_view_type" };
  }
  if (!(fallbackArgs && pr.warnings.includes("github_not_connected"))) {
    return pr;
  }
  // The warning means the PR tab is saved but can't load yet. Keep both IDs.
  const fallback = await publish(call, fallbackArgs);
  return {
    ...fallback,
    fallbackReason: "github_not_connected",
    savedPrViewId: pr.viewId,
    warnings: [...new Set([...pr.warnings, ...fallback.warnings])],
  };
}

/** Every request, including the fallback, goes through the same turn and token checks. */
export function createCodeViews(call: Call): SlackCodeViews {
  return {
    async setContext(items) {
      await call("agents.conversations.setProperties", {
        code_channel: { context_bar_items: contextItems(items) },
      });
    },
    async setPrStatus(status) {
      await call("agents.conversations.setProperties", {
        code_channel: { pr_status: status ?? "" },
      });
    },
    setView: (view) => setView(call, view),
    async listViews() {
      const response = await call("agents.conversations.listViews", {});
      // `views` is the legacy HTML-only list, not a fallback for session_views.
      if (!(isRecord(response) && Array.isArray(response.session_views))) {
        throw new ValidationError(
          "slack",
          "Missing session_views in agents.conversations.listViews response"
        );
      }
      return response.session_views.map(readView);
    },
    async removeView(target) {
      const byKey = typeof target === "string";
      requireText(
        byKey ? target : target.viewId,
        byKey ? "view key" : "view ID"
      );
      await call(
        "agents.conversations.removeView",
        byKey ? { view_key: target } : { view_id: target.viewId }
      );
    },
  };
}
