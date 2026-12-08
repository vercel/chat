import { describe, expectTypeOf, it } from "vitest";
import {
  createWhatsAppAdapter,
  WhatsAppAdapter,
  type WhatsAppAdapterConfig,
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
    }
    expectTypeOf(TestSubclass.prototype.checkAccess).toBeFunction();
    expectTypeOf(TestSubclass.prototype.checkMethods).toBeFunction();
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
