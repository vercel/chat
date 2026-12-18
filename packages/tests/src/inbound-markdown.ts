import type { FormatConverter, Message } from "chat";
import { describe, expect, it, vi } from "vitest";

/** Named [label, body] pairs for it.each. Use Object.values for the full set. */
export const markdownFallbackCases = {
  emphasis: ["unmatched emphasis markers", "*a".repeat(8192)],
  blockquotes: ["deeply nested blockquotes", ">".repeat(6000)],
  footnote: ["a footnote opening 40 nested lists", `[^a]: ${"- ".repeat(40)}a`],
  autolinks: ["65 www. autolinks in one word", "www.example.com/".repeat(65)],
} as const;

export const inboundMarkdownSample = {
  body: "**bold** with [a link](https://example.com) and `code`",
  plainText: "bold with a link and code",
} as const;

type InboundMessage = Pick<Message, "text" | "formatted">;

export interface InboundMarkdownContractDescriptor {
  /** Instance or prototype whose toAst method the adapter calls. */
  converter: Pick<FormatConverter, "toAst">;
  /** The adapter's parse limit, usually DEFAULT_MAX_INCOMING_PARSE_LENGTH. */
  maxLength: number;
  name: string;
  receive: (body: string) => InboundMessage | Promise<InboundMessage>;
}

/**
 * For paths that strip Markdown from text and keep formatting in the AST.
 * Register the kit matchers with `@chat-adapter/tests/setup` first.
 */
export function inboundMarkdownContract({
  name,
  converter,
  maxLength,
  receive,
}: InboundMarkdownContractDescriptor): void {
  async function read(body: string) {
    const spy = vi.spyOn(converter, "toAst");
    try {
      const message = await receive(body);
      return { message, calls: spy.mock.calls.length };
    } finally {
      spy.mockRestore();
    }
  }

  describe(`inbound Markdown (${name})`, () => {
    it("parses markdown once into text and formatted", async () => {
      const { message, calls } = await read(inboundMarkdownSample.body);
      expect(calls).toBe(1);
      expect(message.text).toBe(inboundMarkdownSample.plainText);
      expect(message.formatted).toMatchObject({
        children: [
          {
            type: "paragraph",
            children: expect.arrayContaining([
              expect.objectContaining({ type: "strong" }),
            ]),
          },
        ],
      });
    });

    it("keeps an over-limit message verbatim without parsing", async () => {
      const body = `**bold** ${"a".repeat(maxLength)}`;
      const { message, calls } = await read(body);
      expect(calls).toBe(0);
      expect(message).toBeMarkdownFallback(body);
    });
  });
}
