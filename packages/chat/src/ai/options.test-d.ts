import type { InferToolInput, InferToolOutput } from "ai";
import { expectTypeOf, it } from "vitest";
import type { Chat, SentMessage } from "../index";
import {
  type ChatToolInfo,
  type ChatToolName,
  type ChatToolsOptions,
  createChatTools,
  createSkipReply,
  isThreadSubscribed,
  type ListChatToolsOptions,
  listChatTools,
  type ToAiMessagesOptions,
} from "./index";
import {
  createSkipReply as createTanStackSkipReply,
  createTanStackTools,
  listChatTools as listTanStackTools,
  type TanStackChatToolsOptions,
  type ToTanStackMessagesOptions,
} from "./tanstack";

interface Selection {
  exclude?: readonly ChatToolName[];
  include?: readonly ChatToolName[];
}

declare const chat: Chat;

it("accepts readonly tool names and rejects unrecognized names", () => {
  const include = ["fetchMessages", "addReaction"] as const;
  const exclude = ["addReaction"] as const;
  createChatTools({ chat, include, exclude });
  createTanStackTools({ chat, include, exclude });
  expectTypeOf<
    Pick<ChatToolsOptions, keyof Selection>
  >().toEqualTypeOf<Selection>();
  expectTypeOf<
    Pick<TanStackChatToolsOptions, keyof Selection>
  >().toEqualTypeOf<Selection>();
  expectTypeOf<"notAChatTool">().not.toMatchTypeOf<ChatToolName>();
});

it("makes attachment processing an optional boolean on both converters", () => {
  expectTypeOf<ToAiMessagesOptions["includeAttachments"]>().toEqualTypeOf<
    boolean | undefined
  >();
  expectTypeOf<ToTanStackMessagesOptions["includeAttachments"]>().toEqualTypeOf<
    boolean | undefined
  >();
});

it("previews only selection options and preserves the subscription tool types", () => {
  const include = ["isThreadSubscribed"] as const;
  expectTypeOf(listChatTools({ include })).toEqualTypeOf<ChatToolInfo[]>();
  expectTypeOf(listTanStackTools).toEqualTypeOf<typeof listChatTools>();
  expectTypeOf<keyof ListChatToolsOptions>().toEqualTypeOf<
    "preset" | "include" | "exclude"
  >();
  expectTypeOf<ChatToolInfo>().toEqualTypeOf<{
    name: ChatToolName;
    needsApprovalByDefault: boolean;
  }>();
  const tool = isThreadSubscribed(chat);
  expectTypeOf(
    createChatTools({ chat, include }).isThreadSubscribed
  ).toEqualTypeOf<typeof tool | undefined>();
  expectTypeOf<InferToolInput<typeof tool>>().toEqualTypeOf<{
    threadId: string;
  }>();
  expectTypeOf<InferToolOutput<typeof tool>>().toEqualTypeOf<{
    threadId: string;
    subscribed: boolean;
  }>();
});

it("keeps skipReply opt-in and accepts completed text, not live streams", () => {
  const reply = createSkipReply();
  const tanstack = createTanStackSkipReply();
  expectTypeOf<"skipReply">().not.toMatchTypeOf<ChatToolName>();
  expectTypeOf<InferToolInput<typeof reply.tool>>().toEqualTypeOf<
    Record<string, never>
  >();
  expectTypeOf<InferToolOutput<typeof reply.tool>>().toEqualTypeOf<{
    skipped: true;
  }>();
  expectTypeOf(reply.post).toEqualTypeOf<typeof tanstack.post>();
  expectTypeOf<AsyncIterable<string>>().not.toMatchTypeOf<
    Parameters<typeof reply.post>[1]
  >();
  const thread = chat.thread("slack:C123:1");
  expectTypeOf(reply.post(thread, Promise.resolve("ok"))).toEqualTypeOf<
    Promise<SentMessage | null>
  >();
});
