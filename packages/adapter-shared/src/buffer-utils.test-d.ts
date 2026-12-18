import { expectTypeOf, it } from "vitest";
import { toBuffer } from "./buffer-utils";

it("only requires a null check when unsupported input can return null", () => {
  const platform = "test";
  const data = new ArrayBuffer(1);
  expectTypeOf(toBuffer(data, { platform })).resolves.toEqualTypeOf<Buffer>();
  expectTypeOf(
    toBuffer(data, { platform, throwOnUnsupported: true })
  ).resolves.toEqualTypeOf<Buffer>();
  expectTypeOf(
    toBuffer(data, { platform, throwOnUnsupported: false })
  ).resolves.toEqualTypeOf<Buffer | null>();
  const convert = (throwOnUnsupported: boolean) =>
    toBuffer(data, { platform, throwOnUnsupported });
  expectTypeOf(convert).returns.resolves.toEqualTypeOf<Buffer | null>();
});
