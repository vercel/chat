import { describe, expect, it, vi } from "vitest";
import {
  createMockAdapter,
  createMockState,
  createTestMessage,
} from "../mock-adapter";
import { ThreadImpl } from "../thread";
import { ThreadHistoryApiImpl } from "./thread";

async function ids(items: AsyncIterable<{ id: string }>) {
  const result: string[] = [];
  for await (const item of items) {
    result.push(item.id);
  }
  return result;
}

describe("pagination with a repeated cursor", () => {
  it.each([
    "messages",
    "allMessages",
    "channel",
    "collect",
  ] as const)("%s yields the last page without requesting the same cursor twice", async (source) => {
    const adapter = createMockAdapter();
    const thread = new ThreadImpl({
      adapter,
      channelId: "slack:C123",
      id: "slack:C123:1234.5678",
      stateAdapter: createMockState(),
    });
    const fetchPage = vi
      .fn<typeof adapter.fetchMessages>()
      .mockResolvedValueOnce({
        messages: [createTestMessage("1", "first")],
        nextCursor: "c2",
      })
      .mockResolvedValueOnce({
        messages: [createTestMessage("2", "last")],
        nextCursor: "c2",
      })
      .mockRejectedValue(new Error("Requested a repeated cursor"));
    if (source === "channel") {
      adapter.fetchChannelMessages = fetchPage;
    } else {
      adapter.fetchMessages = fetchPage;
    }
    const history = new ThreadHistoryApiImpl(() => adapter);
    const sources = {
      messages: thread.messages,
      allMessages: thread.allMessages,
      channel: thread.channel.messages,
      collect: history.collect(thread.id),
    };

    expect(await ids(sources[source])).toEqual(["1", "2"]);
    expect(fetchPage.mock.calls.map(([, options]) => options?.cursor)).toEqual([
      undefined,
      "c2",
    ]);
  });
});
