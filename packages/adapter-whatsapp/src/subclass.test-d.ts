import { describe, expectTypeOf, it } from "vitest";
import {
  createWhatsAppAdapter,
  type WhatsAppAccountUpdate,
  WhatsAppAdapter,
  type WhatsAppAdapterConfig,
  type WhatsAppAppStateSync,
  type WhatsAppChangeContext,
  type WhatsAppHistoryChunk,
  type WhatsAppHistoryMedia,
  type WhatsAppMessageEcho,
  type WhatsAppMessageEchoContext,
  type WhatsAppPhoneNumberChangeContext,
  type WhatsAppStatus,
  type WhatsAppStatusContext,
  type WhatsAppStatusError,
} from "./index";
import type { WhatsAppInboundMessage } from "./types";

describe("subclass extensibility", () => {
  it("exposes protected members and methods to subclasses", () => {
    class TestSubclass extends WhatsAppAdapter {
      checkAccess() {
        // Compile-time check: if any of these revert to `private`, this fails to type-check.
        return [
          this.logger,
          this.formatConverter,
          this.verifySignature,
          this.onStatus,
          this.onMessageEcho,
          this.onHistory,
          this.onHistoryMedia,
          this.onAppStateSync,
          this.onAccountUpdate,
          this.onUnhandledChange,
        ] as const;
      }

      checkMethods(message: WhatsAppInboundMessage, status: WhatsAppStatus) {
        return [
          () => this.handleInboundMessage(message, undefined, "123"),
          () => this.handleReaction(message, undefined, "123"),
          () => this.handleInteractiveReply(message, undefined, "123"),
          () => this.handleButtonResponse(message, undefined, "123"),
          () => this.buildMessage(message, undefined, "thread", "text", "123"),
          () => this.handleStatus(status, { phoneNumberId: "123" }),
        ];
      }

      checkChangeMethods(
        echo: WhatsAppMessageEcho,
        chunk: WhatsAppHistoryChunk,
        media: WhatsAppHistoryMedia,
        item: WhatsAppAppStateSync,
        update: WhatsAppAccountUpdate,
        phoneContext: WhatsAppPhoneNumberChangeContext,
        echoContext: WhatsAppMessageEchoContext,
        context: WhatsAppChangeContext
      ) {
        return [
          () => this.handleMessageEcho(echo, echoContext),
          () => this.handleHistory(chunk, phoneContext),
          () => this.handleHistoryMedia(media, phoneContext),
          () => this.handleAppStateSync(item, phoneContext),
          () => this.handleAccountUpdate(update, context),
          () => this.handleUnhandledChange("field", {}, context),
        ];
      }
    }
    expectTypeOf(TestSubclass.prototype.checkAccess).toBeFunction();
    expectTypeOf(TestSubclass.prototype.checkMethods).toBeFunction();
    expectTypeOf(TestSubclass.prototype.checkChangeMethods).toBeFunction();
  });

  it("lets a subclass override handleStatus as an awaited step", () => {
    class StatusSubclass extends WhatsAppAdapter {
      protected override async handleStatus(
        status: WhatsAppStatus,
        context: WhatsAppStatusContext
      ): Promise<void> {
        await super.handleStatus(status, context);
      }

      checkBase() {
        expectTypeOf(super.handleStatus).parameters.toEqualTypeOf<
          [status: WhatsAppStatus, context: WhatsAppStatusContext]
        >();
        expectTypeOf(super.handleStatus).returns.toEqualTypeOf<Promise<void>>();
        expectTypeOf(this.onStatus).toEqualTypeOf<
          WhatsAppAdapterConfig["onStatus"]
        >();
      }
    }
    expectTypeOf(StatusSubclass.prototype.checkBase).toBeFunction();
  });
});

describe("status callback types", () => {
  type OnStatus = NonNullable<WhatsAppAdapterConfig["onStatus"]>;
  type StatusValue = WhatsAppStatus["status"];

  it("calls onStatus with the status and its context", () => {
    expectTypeOf<OnStatus>().parameters.toEqualTypeOf<
      [status: WhatsAppStatus, context: WhatsAppStatusContext]
    >();
    expectTypeOf<OnStatus>().returns.toEqualTypeOf<void | Promise<void>>();
    expectTypeOf<WhatsAppStatusContext>().toEqualTypeOf<{
      phoneNumberId: string;
    }>();
    expectTypeOf<WhatsAppAdapterConfig>()
      .toHaveProperty("onStatus")
      .toEqualTypeOf<OnStatus | undefined>();
  });

  it("infers both parameters for a callback written inline in the factory config", () => {
    expectTypeOf(createWhatsAppAdapter).toBeCallableWith({
      onStatus: (status, context) => {
        expectTypeOf(status).toEqualTypeOf<WhatsAppStatus>();
        expectTypeOf(context).toEqualTypeOf<WhatsAppStatusContext>();
        expectTypeOf(status.errors).toEqualTypeOf<
          WhatsAppStatusError[] | undefined
        >();
      },
    });
  });

  it("accepts a callback that takes only the status", () => {
    expectTypeOf<(status: WhatsAppStatus) => void>().toExtend<OnStatus>();
    expectTypeOf<
      (status: WhatsAppStatus) => Promise<void>
    >().toExtend<OnStatus>();
    expectTypeOf<
      (status: WhatsAppStatus, context: string) => void
    >().not.toExtend<OnStatus>();
  });

  it("keeps the known status literals while accepting any string", () => {
    expectTypeOf<StatusValue>().toEqualTypeOf<
      "sent" | "delivered" | "read" | "played" | "failed" | (string & {})
    >();
    expectTypeOf<StatusValue>().not.toEqualTypeOf<string>();
    expectTypeOf<
      "sent" | "delivered" | "read" | "played" | "failed"
    >().toExtend<StatusValue>();
    expectTypeOf<string>().toExtend<StatusValue>();
  });

  it("makes every status error field optional", () => {
    expectTypeOf<
      Pick<WhatsAppStatusError, "code" | "error_data" | "href" | "title">
    >().toEqualTypeOf<{
      code?: number;
      error_data?: { details?: string };
      href?: string;
      title?: string;
    }>();
    expectTypeOf({}).toExtend<WhatsAppStatusError>();
    expectTypeOf({ error_data: {} }).toExtend<WhatsAppStatusError>();
  });
});

describe("change callback types", () => {
  it("calls each change callback with its item and context", () => {
    expectTypeOf<
      NonNullable<WhatsAppAdapterConfig["onMessageEcho"]>
    >().parameters.toEqualTypeOf<
      [echo: WhatsAppMessageEcho, context: WhatsAppMessageEchoContext]
    >();
    expectTypeOf<
      NonNullable<WhatsAppAdapterConfig["onHistory"]>
    >().parameters.toEqualTypeOf<
      [chunk: WhatsAppHistoryChunk, context: WhatsAppPhoneNumberChangeContext]
    >();
    expectTypeOf<
      NonNullable<WhatsAppAdapterConfig["onHistoryMedia"]>
    >().parameters.toEqualTypeOf<
      [media: WhatsAppHistoryMedia, context: WhatsAppPhoneNumberChangeContext]
    >();
    expectTypeOf<
      NonNullable<WhatsAppAdapterConfig["onAppStateSync"]>
    >().parameters.toEqualTypeOf<
      [item: WhatsAppAppStateSync, context: WhatsAppPhoneNumberChangeContext]
    >();
    expectTypeOf<
      NonNullable<WhatsAppAdapterConfig["onAccountUpdate"]>
    >().parameters.toEqualTypeOf<
      [update: WhatsAppAccountUpdate, context: WhatsAppChangeContext]
    >();
    expectTypeOf<
      NonNullable<WhatsAppAdapterConfig["onUnhandledChange"]>
    >().parameters.toEqualTypeOf<
      [field: string, value: unknown, context: WhatsAppChangeContext]
    >();
  });

  it("requires the phone number fields only on the phone number context", () => {
    expectTypeOf<
      WhatsAppPhoneNumberChangeContext["phoneNumberId"]
    >().toEqualTypeOf<string>();
    expectTypeOf<WhatsAppChangeContext["phoneNumberId"]>().toEqualTypeOf<
      string | undefined
    >();
    expectTypeOf<WhatsAppPhoneNumberChangeContext>().toExtend<WhatsAppChangeContext>();
  });

  it("keeps the known account update events while accepting any string", () => {
    expectTypeOf<"PARTNER_REMOVED">().toExtend<
      WhatsAppAccountUpdate["event"]
    >();
    expectTypeOf<string>().toExtend<WhatsAppAccountUpdate["event"]>();
    expectTypeOf<WhatsAppAccountUpdate["event"]>().not.toEqualTypeOf<string>();
  });

  it("narrows history media by direction", () => {
    const check = (media: WhatsAppHistoryMedia) => {
      if (media.direction === "inbound") {
        expectTypeOf(media.message).toEqualTypeOf<WhatsAppInboundMessage>();
      } else {
        expectTypeOf(media.message).toEqualTypeOf<WhatsAppMessageEcho>();
      }
    };
    expectTypeOf(check).toBeFunction();
  });
});
