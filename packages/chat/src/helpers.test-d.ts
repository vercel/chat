import { expectTypeOf, it } from "vitest";
import type {
  Adapter,
  Attachment,
  attachmentToFile,
  Chat,
  FileUpload,
  WebhookHandler,
  WebhookOptions,
} from "./index";

declare const bot: Chat<{ slack: Adapter }>;
declare const platform: string;

it("requires a check for a dynamic webhook but not for a configured property", () => {
  type Handler = (
    request: Request,
    options?: WebhookOptions
  ) => Promise<Response>;
  expectTypeOf<WebhookHandler>().toEqualTypeOf<Handler>();
  expectTypeOf(bot.getWebhook(platform)).toEqualTypeOf<
    WebhookHandler | undefined
  >();
  expectTypeOf(bot.webhooks.slack).toEqualTypeOf<WebhookHandler>();
  expectTypeOf<keyof typeof bot.webhooks>().toEqualTypeOf<"slack">();
});

it("converts any attachment to an upload for files", () => {
  expectTypeOf<typeof attachmentToFile>().toEqualTypeOf<
    (attachment: Attachment) => Promise<FileUpload>
  >();
});
