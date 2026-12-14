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
  } else if (name !== undefined) {
    // Slack ignores the name without a key, so the label would never change.
    throw new ValidationError(
      "slack",
      "Slack Code requires a diff key to name a tab. The Code tab can't be renamed."
    );
  }
  if (typeof diff !== "string" || Buffer.byteLength(diff) > MAX_DIFF_BYTES) {
    throw new ValidationError(
      "slack",
      "Slack Code requires a diff of at most 1,000,000 bytes"
    );
  }
  return {
    type: "diff" as const,
    content: diff,
    ...(key !== undefined ? { view_key: key, name } : {}),
    ...(baseBranch !== undefined ? { base_branch: baseBranch } : {}),
    ...(headBranch !== undefined ? { head_branch: headBranch } : {}),
  };
}

function warnings(response: Record<string, unknown>): string[] {
  const metadata = response.response_metadata;
  const values = [
    ...(typeof response.warning === "string"
      ? response.warning.split(",")
      : []),
    ...(isRecord(metadata) && Array.isArray(metadata.warnings)
      ? metadata.warnings
      : []),
  ];
  const names = new Set<string>();
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      names.add(value.trim());
    }
  }
  return [...names];
}

function optional<K extends string>(
  key: K,
  value: unknown
): Partial<Record<K, string>> {
  return typeof value === "string" && value
    ? ({ [key]: value } as Record<K, string>)
    : {};
}

function metadata(view: Record<string, unknown>) {
  return {
    ...(typeof view.content_version === "number"
      ? { contentVersion: view.content_version }
      : {}),
    ...optional("fileId", view.file_id),
    ...optional("prUrl", view.pr_url),
  };
}

/**
 * An entry needs an ID and a type to be shown or removed. Skip one without
 * them so another agent's tab can't make the whole list unreadable.
 */
function readView(view: unknown): SlackCodeView[] {
  if (
    !isRecord(view) ||
    typeof view.view_id !== "string" ||
    !view.view_id ||
    typeof view.type !== "string" ||
    !view.type
  ) {
    return [];
  }
  return [
    {
      ...metadata(view),
      viewId: view.view_id,
      type: view.type,
      ...(typeof view.date_added === "number"
        ? { dateAdded: view.date_added }
        : {}),
      ...optional("key", view.view_key),
      ...optional("name", view.name),
      ...optional("ownerBotUserId", view.owner_bot_user_id),
    },
  ];
}

async function publish(
  call: Call,
  args: Record<string, unknown> & { type: "diff" | "pull_request" }
): Promise<SlackCodeViewResult> {
  const response = await call("agents.conversations.setView", args);
  // Slack has saved the view by now, and the ID is all a caller needs to use
  // it. Don't fail a completed write over any other field.
  if (
    !(
      isRecord(response) &&
      typeof response.view_id === "string" &&
      response.view_id
    )
  ) {
    throw new ValidationError(
      "slack",
      "Missing view_id in agents.conversations.setView response"
    );
  }
  return {
    ...metadata(response),
    viewId: response.view_id,
    type:
      response.type === "diff" || response.type === "pull_request"
        ? response.type
        : args.type,
    warnings: warnings(response),
  };
}

async function setView(
  call: Call,
  view: SlackCodeViewInput
): Promise<SlackCodeViewResult> {
  if (view.type === "diff") {
    return await publish(call, diffArgs(view));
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

/**
 * Every request, including the fallback, goes through `call`. A session's
 * `call` checks its message turn before each one. A button handler has no turn,
 * so Stop doesn't cancel its requests.
 */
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
      if (!isRecord(response)) {
        throw new ValidationError(
          "slack",
          "Invalid agents.conversations.listViews response"
        );
      }
      // Slack doesn't say whether a channel with no views omits session_views.
      // `views` is the legacy HTML-only list, not a fallback for it.
      return Array.isArray(response.session_views)
        ? response.session_views.flatMap(readView)
        : [];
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
