import { z } from "zod";
import type { SentMessage, Thread } from "../types";
import type { ChatToolSpec } from "./tools/spec";

const inputSchema = z.object({}).strict();

export type ReplyText = string | { text: string };

type SkipReplySpec = ChatToolSpec<Record<string, never>, { skipped: true }>;

/** Bind one tool execution, loop condition, and delivery decision to the same run. */
export function createSkipReplyControl<T>(
  bind: (spec: SkipReplySpec, isSkipped: () => boolean) => T
) {
  let skipped = false;
  const spec: SkipReplySpec = {
    name: "skipReply",
    description:
      "End this turn without sending a final reply. Use when no response is needed or background work is complete. Call this tool alone, without a text response.",
    inputSchema,
    execute: async () => {
      skipped = true;
      return { skipped: true };
    },
  };

  return {
    ...bind(spec, () => skipped),
    /** Whether the tool executed during this run. */
    get skipped() {
      return skipped;
    },
    /** Wait for final text before posting so a late tool call can't leave a placeholder. */
    async post<TRaw>(
      thread: Pick<Thread<unknown, TRaw>, "post" | "signal">,
      result: ReplyText | PromiseLike<ReplyText>
    ): Promise<SentMessage<TRaw> | null> {
      const output = await result;
      if (skipped || thread.signal.aborted) {
        return null;
      }
      const markdown = typeof output === "string" ? output : output.text;
      if (!markdown.trim()) {
        return null;
      }
      return thread.post({ markdown, aiGenerated: true });
    },
  };
}
