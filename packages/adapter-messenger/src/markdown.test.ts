import { markdownConverterContract } from "@chat-adapter/tests";
import { describe, expect, it } from "vitest";
import { MessengerFormatConverter } from "./markdown";

const converter = new MessengerFormatConverter();

describe("MessengerFormatConverter", () => {
  markdownConverterContract({ name: "messenger", converter });

  it("throws on invalid postable message shapes", () => {
    expect(() =>
      converter.renderPostable({ unknown: "value" } as never)
    ).toThrow();
  });
});
