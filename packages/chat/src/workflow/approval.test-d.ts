import { describe, expectTypeOf, it } from "vitest";
import type { CardElement } from "../cards";
import type { ChatElement } from "../jsx-runtime";
import type {
  AnyApprovalCardOptions,
  AnyBuildApprovalCardOptions,
  ApprovalCardOptions,
  BuildApprovalCardOptions,
  buildApprovalCard,
  CustomApprovalCardOptions,
  CustomBuildApprovalCardOptions,
  CustomRequestApprovalOptions,
  RequestApprovalOptions,
} from "./index";

describe("chat/workflow approval option types", () => {
  it("preserves 4.x interface extensibility and assignability to buildApprovalCard", () => {
    interface ExtendedStandard extends ApprovalCardOptions {
      custom?: boolean;
    }
    interface ExtendedRequest extends RequestApprovalOptions {
      custom?: boolean;
    }
    interface ExtendedCustom extends CustomApprovalCardOptions {
      custom?: boolean;
    }

    expectTypeOf<ExtendedStandard["title"]>().toEqualTypeOf<string>();
    expectTypeOf<ExtendedRequest["title"]>().toEqualTypeOf<string>();
    expectTypeOf<ExtendedCustom["card"]>().toEqualTypeOf<
      CardElement | ChatElement
    >();

    expectTypeOf<AnyApprovalCardOptions>().toExtend<
      Parameters<typeof buildApprovalCard>[0]
    >();
    expectTypeOf<BuildApprovalCardOptions>().toExtend<
      Parameters<typeof buildApprovalCard>[0]
    >();
    expectTypeOf<CustomBuildApprovalCardOptions>().toExtend<
      Parameters<typeof buildApprovalCard>[0]
    >();
    expectTypeOf<RequestApprovalOptions>().toExtend<
      Parameters<typeof buildApprovalCard>[0]
    >();
    expectTypeOf<CustomRequestApprovalOptions>().toExtend<
      Parameters<typeof buildApprovalCard>[0]
    >();
    expectTypeOf<AnyBuildApprovalCardOptions>().toEqualTypeOf<
      Parameters<typeof buildApprovalCard>[0]
    >();
  });
});
