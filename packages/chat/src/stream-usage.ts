import type { StreamMetadata } from "./types";

const DECIMAL_COST = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function modelId(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function addUsage(
  previous: StreamMetadata | undefined,
  usage: { cost?: unknown; inputTokens?: unknown; outputTokens?: unknown }
): StreamMetadata {
  const totals: StreamMetadata = {};
  for (const key of ["cost", "inputTokens", "outputTokens"] as const) {
    const prior = previous ? previous[key] : 0;
    const value = usage[key];
    if (prior === undefined || typeof value !== "number" || value < 0) {
      continue;
    }
    const sum = prior + value;
    if (
      key === "cost"
        ? Number.isFinite(sum)
        : Number.isSafeInteger(value) && Number.isSafeInteger(sum)
    ) {
      totals[key] = sum;
    }
  }
  return totals;
}

export class StreamUsageCollector {
  private readonly models = new Set<string>();
  private totals?: StreamMetadata;

  observe(event: unknown): void {
    const part = record(event);
    if (!part) {
      return;
    }
    if (part.type === "finish-step") {
      const model = modelId(record(part.response)?.modelId);
      if (model) {
        this.models.add(model);
      }
      const usage = record(part.usage);
      const cost = record(record(part.providerMetadata)?.gateway)?.cost;
      this.totals = addUsage(this.totals, {
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        cost:
          typeof cost === "string" && DECIMAL_COST.test(cost)
            ? Number(cost)
            : cost,
      });
    } else if (part.type === "finish" && !this.totals) {
      // AI SDK's final usage already includes all finish-step events.
      const usage = record(part.totalUsage);
      if (usage) {
        this.totals = addUsage(undefined, {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        });
      }
    } else if (
      part.type === "RUN_FINISHED" ||
      part.type === "STEP_FINISHED" ||
      part.type === "RUN_ERROR"
    ) {
      this.observeTanStack(part);
    }
  }

  private observeTanStack(part: Record<string, unknown>): void {
    const metadata = record(record(part.metadata)?.tanstack);
    const model =
      modelId(record(metadata?.source)?.model) ??
      modelId(metadata?.model) ??
      modelId(part.model);
    if (model) {
      this.models.add(model);
    }
    // TanStack emits a step and a run boundary for each call. Count only the run.
    if (part.type !== "STEP_FINISHED") {
      const usage = record(part.usage);
      this.totals = addUsage(this.totals, {
        inputTokens: usage?.promptTokens,
        outputTokens: usage?.completionTokens,
        cost: usage?.cost,
      });
    }
  }

  snapshot(): StreamMetadata {
    const usage = { ...this.totals };
    if (this.models.size > 0) {
      usage.model = [...this.models].join(" + ");
    }
    return usage;
  }
}
