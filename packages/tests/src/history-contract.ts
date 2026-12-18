import type { Adapter, FetchResult } from "chat";
import { describe, expect, it } from "vitest";

type HistoryAdapter<TRaw> = Required<
  Pick<
    Adapter<unknown, TRaw>,
    "fetchMessage" | "fetchMessages" | "handleWebhook" | "parseMessage"
  >
>;

interface HistoryMessage {
  id: string;
  text: string;
  threadId: string;
}

export interface MessageHistoryContractDescriptor<TRaw> {
  controlThreadId: string;
  /** Build an inbound event with a send time in milliseconds. */
  makeEvent: (message: HistoryMessage & { timestamp: number }) => TRaw;
  makeWebhookRequest: (events: TRaw[]) => Request;
  name: string;
  /** Return a fresh, initialized adapter for each case. */
  setup: () => Promise<HistoryAdapter<TRaw>>;
  threadId: string;
}

function page({ messages, nextCursor }: FetchResult) {
  return {
    messages: messages.map(({ id, text, threadId }) => ({
      id,
      text,
      threadId,
    })),
    nextCursor,
  };
}

/**
 * Test a 100-message per-thread cache with message-ID cursors and sequence ties.
 * Pages must be thread-scoped. Single-message lookups may use globally unique IDs.
 */
export function messageHistoryContract<TRaw>({
  controlThreadId,
  makeEvent,
  makeWebhookRequest,
  name,
  setup,
  threadId,
}: MessageHistoryContractDescriptor<TRaw>): void {
  function event(message: HistoryMessage, offset: number) {
    return makeEvent({
      ...message,
      timestamp: 1_735_689_600_000 + offset * 1000,
    });
  }

  function numbered(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      id: `mid.${index + 1}`,
      text: `message ${index + 1}`,
      threadId,
    }));
  }

  async function seed(count: number) {
    const adapter = await setup();
    const messages = numbered(count);
    for (const [index, message] of messages.entries()) {
      adapter.parseMessage(event(message, index));
    }
    return { adapter, messages };
  }

  describe(`message history contract (${name})`, () => {
    it("returns an empty page and null for unknown messages", async () => {
      const adapter = await setup();
      expect(await adapter.fetchMessages(threadId)).toEqual({ messages: [] });
      await expect(
        adapter.fetchMessage(threadId, "missing")
      ).resolves.toBeNull();
    });

    it("orders by send time, then numeric message ID sequence", async () => {
      const adapter = await setup();
      const first = { threadId, id: "mid.same:2", text: "first" };
      const second = { threadId, id: "mid.same:10", text: "second" };
      const third = { threadId, id: "mid.later", text: "third" };
      adapter.parseMessage(event(third, 1));
      adapter.parseMessage(event(second, 0));
      expect(adapter.parseMessage(event(first, 0))).toMatchObject(first);
      expect(page(await adapter.fetchMessages(threadId))).toEqual({
        messages: [first, second, third],
      });
    });

    it("replaces a parsed message in both history and single lookups", async () => {
      const { adapter } = await seed(1);
      const update = { threadId, id: "mid.1", text: "updated" };
      adapter.parseMessage(event(update, 0));
      expect(page(await adapter.fetchMessages(threadId))).toEqual({
        messages: [update],
      });
      await expect(
        adapter.fetchMessage(threadId, update.id)
      ).resolves.toMatchObject(update);
    });

    it("defaults to the latest 50 and clamps negative limits to one", async () => {
      const { adapter, messages } = await seed(60);
      expect(page(await adapter.fetchMessages(threadId))).toEqual({
        messages: messages.slice(10),
        nextCursor: "mid.11",
      });
      expect(
        page(await adapter.fetchMessages(threadId, { limit: -10 }))
      ).toEqual({
        messages: messages.slice(-1),
        nextCursor: "mid.60",
      });
    });

    for (const direction of ["backward", "forward"] as const) {
      const backward = direction === "backward";
      it(`pages ${direction} without repeating the cursor`, async () => {
        const { adapter, messages } = await seed(5);
        const expected = backward
          ? [
              { messages: messages.slice(3), nextCursor: "mid.4" },
              { messages: messages.slice(1, 3), nextCursor: "mid.2" },
              { messages: messages.slice(0, 1) },
            ]
          : [
              { messages: messages.slice(0, 2), nextCursor: "mid.2" },
              { messages: messages.slice(2, 4), nextCursor: "mid.4" },
              { messages: messages.slice(4) },
            ];
        let cursor: string | undefined;
        for (const result of expected) {
          const actual = await adapter.fetchMessages(threadId, {
            direction,
            cursor,
            limit: 2,
          });
          expect(page(actual)).toEqual(result);
          cursor = actual.nextCursor;
        }
      });

      it(`handles unknown and terminal cursors going ${direction}`, async () => {
        const { adapter, messages } = await seed(3);
        const fetch = (cursor: string) =>
          adapter.fetchMessages(threadId, { direction, cursor, limit: 2 });
        expect(page(await fetch("missing"))).toEqual({
          messages: backward ? messages.slice(1) : messages.slice(0, 2),
          nextCursor: "mid.2",
        });
        expect(await fetch(backward ? "mid.1" : "mid.3")).toEqual({
          messages: [],
        });
      });
    }

    it("keeps the newest 100 webhook messages per thread", async () => {
      const adapter = await setup();
      const control = numbered(3).map((message) => ({
        ...message,
        id: `control.${message.id}`,
        threadId: controlThreadId,
      }));
      const messages = numbered(105);
      const deliver = async (events: TRaw[]) => {
        const response = await adapter.handleWebhook(
          makeWebhookRequest(events)
        );
        expect(response.status).toBe(200);
      };
      await deliver(control.map((message, index) => event(message, index - 3)));
      // Deliver the oldest message last to distinguish send time from arrival order.
      const events = messages.map(event);
      await deliver([...events.slice(1), events[0]]);
      for (const { id } of messages.slice(0, 5)) {
        await expect(adapter.fetchMessage(threadId, id)).resolves.toBeNull();
      }
      const retained = messages.slice(5);
      expect(
        page(await adapter.fetchMessages(threadId, { limit: 100 }))
      ).toEqual({ messages: retained });
      for (const expected of [retained, control]) {
        const thread = expected[0].threadId;
        let cursor: string | undefined;
        for (let end = expected.length; end > 0; end -= 30) {
          const start = Math.max(0, end - 30);
          const actual = await adapter.fetchMessages(thread, {
            cursor,
            limit: 30,
          });
          expect(page(actual)).toEqual({
            messages: expected.slice(start, end),
            nextCursor: start > 0 ? expected[start].id : undefined,
          });
          cursor = actual.nextCursor;
        }
        for (const message of expected) {
          await expect(
            adapter.fetchMessage(thread, message.id)
          ).resolves.toMatchObject(message);
        }
      }
    });
  });
}
