import type { ContextBlock } from "@slack/web-api";
import { createSlackMrkdwn, escapeSlackText } from "./format";
import type { AiUsageOptions, SlackFooter, SlackFooterContext } from "./types";

const FOOTER_TIMEOUT_MS = 1000;

function isNonNegative(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function formatTokens(tokens: number): string {
  return tokens
    .toLocaleString("en-US", { maximumFractionDigits: 1, notation: "compact" })
    .replace("K", "k");
}

function formatCost(cost: number): string {
  if (cost > 0 && cost < 0.0001) {
    return "&lt;$0.0001";
  }
  return cost.toLocaleString("en-US", {
    currency: "USD",
    maximumFractionDigits: 4,
    style: "currency",
  });
}

/** Format available usage as a Slack footer. Shows only the model and cost by default. */
export function aiUsage(
  options: AiUsageOptions = {}
): (context: SlackFooterContext) => string | null {
  return ({ model, inputTokens, outputTokens, cost, durationMs }) => {
    const parts: string[] = [];
    if (options.model !== false && model?.trim()) {
      parts.push(escapeSlackText(model.trim()));
    }
    if (options.inputTokens && isNonNegative(inputTokens)) {
      parts.push(`${formatTokens(inputTokens)} in`);
    }
    if (options.outputTokens && isNonNegative(outputTokens)) {
      parts.push(`${formatTokens(outputTokens)} out`);
    }
    if (options.cost !== false && isNonNegative(cost)) {
      parts.push(formatCost(cost));
    }
    if (options.duration && isNonNegative(durationMs)) {
      parts.push(
        durationMs < 1000
          ? `${Math.round(durationMs)}ms`
          : `${Math.round(durationMs / 100) / 10}s`
      );
    }
    return parts.length ? parts.join(" · ") : null;
  };
}

/** A failed or slow footer must not prevent Slack from finalizing the reply. */
export async function resolveFooter(
  footer: SlackFooter,
  context: SlackFooterContext
): Promise<ContextBlock | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let text = typeof footer === "function" ? footer(context) : footer;
    if (text && typeof text !== "string") {
      text = await Promise.race([
        text,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), FOOTER_TIMEOUT_MS);
        }),
      ]);
    }
    if (typeof text !== "string" || !text.trim()) {
      return;
    }
    return {
      type: "context",
      elements: [createSlackMrkdwn(text, { verbatim: true })],
    };
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}
