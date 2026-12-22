import { expectTypeOf, it } from "vitest";
import type { Chat } from "../index";
import {
  type ChatToolName,
  type ChatToolsOptions,
  createChatTools,
  type ToAiMessagesOptions,
} from "./index";
import {
  createTanStackTools,
  type TanStackChatToolsOptions,
  type ToTanStackMessagesOptions,
} from "./tanstack";

declare const chat: Chat;

it("accepts readonly tool names and rejects unrecognized names", () => {
  const only = ["fetchMessages", "addReaction"] as const;
  createChatTools({ chat, only });
  createTanStackTools({ chat, only });
  expectTypeOf<ChatToolsOptions["only"]>().toEqualTypeOf<
    readonly ChatToolName[] | undefined
  >();
  expectTypeOf<TanStackChatToolsOptions["only"]>().toEqualTypeOf<
    readonly ChatToolName[] | undefined
  >();
  expectTypeOf<readonly ["notAChatTool"]>().not.toMatchTypeOf<
    ChatToolsOptions["only"]
  >();
});

it("makes attachment processing an optional boolean on both converters", () => {
  expectTypeOf<ToAiMessagesOptions["includeAttachments"]>().toEqualTypeOf<
    boolean | undefined
  >();
  expectTypeOf<ToTanStackMessagesOptions["includeAttachments"]>().toEqualTypeOf<
    boolean | undefined
  >();
});
