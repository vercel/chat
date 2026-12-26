import type { InferToolInput, InferToolOutput } from "ai";
import { expectTypeOf, it } from "vitest";
import type { Chat } from "../index";
import {
  type ChatToolInfo,
  type ChatToolName,
  type ChatToolsOptions,
  createChatTools,
  isThreadSubscribed,
  type ListChatToolsOptions,
  listChatTools,
  type ToAiMessagesOptions,
} from "./index";
import {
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
