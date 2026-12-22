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
