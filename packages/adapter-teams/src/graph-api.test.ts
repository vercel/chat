import { PermissionError, ValidationError } from "@chat-adapter/shared";
import {
  createMockChatInstance,
  createMockState,
  markdownFallbackCases,
} from "@chat-adapter/tests";
import { Client as GraphClient } from "@microsoft/teams.graph";
import { chats, shares, teams } from "@microsoft/teams.graph-endpoints";
import { ConsoleLogger, NotImplementedError, ThreadImpl } from "chat";
import { describe, expect, it, vi } from "vitest";
import graphReplyMentions from "../fixtures/graph-reply-mentions.json";
import type { TeamsApp } from "./app";
import { isGraphHostedContentUrl, TeamsGraphReader } from "./graph-api";
import { createTeamsAdapter, type TeamsAdapter } from "./index";
import { TeamsFormatConverter } from "./markdown";
import { decodeThreadId, encodeThreadId, isDM } from "./thread-id";

const CREATED_BEFORE_PATTERN = /^createdDateTime lt (\S+)$/;

function createAttachmentFetchers() {
  return {
    createAnonymousFetchData: vi.fn(),
    fetchAuthenticated: vi.fn(),
    fetchGraphFile: vi.fn(),
    fetchGraphHostedContent: vi.fn(),
  };
}

function createTestReader(): TeamsGraphReader {
  return new TeamsGraphReader({
    attachmentFetchers: createAttachmentFetchers(),
    botId: "test-app",
    graph: new GraphClient(),
    formatConverter: new TeamsFormatConverter(),
    getGraphContext: async () => null,
    logger: new ConsoleLogger("error"),
  });
}

it("returns the corrected caption through the text-only reader", () => {
  const reader = createTestReader();
  const text = reader.extractTextFromGraphMessage({
    id: "1",
    body: {
      content: '<p>caption</p><img alt="2 > 1" src="photo.png">',
      contentType: "html",
    },
  });
  expect(text).toBe("caption");
});

describe("extractGraphMessageBody", () => {
  it("should extract plain text content", () => {
    const reader = createTestReader();
    const msg = {
      id: "1",
      body: { content: "Hello world", contentType: "text" },
    };
    expect(reader.extractGraphMessageBody(msg as never).text).toBe(
      "Hello world"
    );
  });

  it("should strip HTML tags from html content", () => {
    const reader = createTestReader();
    const msg = {
      id: "1",
      body: {
        content: "<p>Hello <b>world</b></p>",
        contentType: "html",
      },
    };
    expect(reader.extractGraphMessageBody(msg as never).text).toBe(
      "Hello world"
    );
  });

  it("should return empty string for missing body", () => {
    const reader = createTestReader();
    const msg = { id: "1" };
    expect(reader.extractGraphMessageBody(msg as never).text).toBe("");
  });

  it("should return '[Card]' for adaptive card without title", () => {
    const reader = createTestReader();
    const msg = {
      id: "1",
      body: { content: "", contentType: "html" },
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: JSON.stringify({ type: "AdaptiveCard", body: [] }),
        },
      ],
    };
    expect(reader.extractGraphMessageBody(msg as never).text).toBe("[Card]");
  });

  it("should extract card title from bolder TextBlock", () => {
    const reader = createTestReader();
    const msg = {
      id: "1",
      body: { content: "", contentType: "html" },
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: JSON.stringify({
            type: "AdaptiveCard",
            body: [
              { type: "TextBlock", text: "Some description" },
              { type: "TextBlock", text: "My Card Title", weight: "bolder" },
            ],
          }),
        },
      ],
    };
    expect(reader.extractGraphMessageBody(msg as never).text).toBe(
      "My Card Title"
    );
  });

  it("should return '[Card]' for invalid JSON in card content", () => {
    const reader = createTestReader();
    const msg = {
      id: "1",
      body: { content: "", contentType: "html" },
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: "not valid json",
        },
      ],
    };
    expect(reader.extractGraphMessageBody(msg as never).text).toBe("[Card]");
  });
});

describe("extractCardTitle", () => {
  it("should return null for null/undefined", () => {
    const reader = createTestReader();
    expect(reader.extractCardTitle(null)).toBeNull();
    expect(reader.extractCardTitle(undefined)).toBeNull();
  });

  it("should return null for non-object values", () => {
    const reader = createTestReader();
    expect(reader.extractCardTitle("string")).toBeNull();
    expect(reader.extractCardTitle(42)).toBeNull();
  });

  it("should return null for empty body", () => {
    const reader = createTestReader();
    expect(reader.extractCardTitle({ body: [] })).toBeNull();
  });

  it("should find title with size: large", () => {
    const reader = createTestReader();
    const card = {
      body: [
        { type: "TextBlock", text: "Big Title", size: "large" },
        { type: "TextBlock", text: "Description" },
      ],
    };
    expect(reader.extractCardTitle(card)).toBe("Big Title");
  });

  it("should fallback to first TextBlock when no styled title found", () => {
    const reader = createTestReader();
    const card = {
      body: [
        { type: "TextBlock", text: "First block" },
        { type: "TextBlock", text: "Second block" },
      ],
    };
    expect(reader.extractCardTitle(card)).toBe("First block");
  });
});

describe("TeamsAdapter.fetchMessages Graph routing", () => {
  it.each([
    {
      name: "resolves an opaque DM conversation through stored Graph context",
      conversationId: "a:opaque-conversation-id",
      conversationType: "personal" as const,
      context: {
        type: "dm",
        graphChatId: "19:user-aad-id_bot-id@unq.gbl.spaces",
      },
      expectedChatId: "19:user-aad-id_bot-id@unq.gbl.spaces",
    },
    {
      name: "uses a group conversation ID without stored context",
      conversationId: "19:group-chat@thread.v2",
      conversationType: "groupChat" as const,
      context: undefined,
      expectedChatId: "19:group-chat@thread.v2",
    },
  ])("$name", async ({
    conversationId,
    conversationType,
    context,
    expectedChatId,
  }) => {
    const state = createMockState();
    if (context) {
      await state.set(
        `teams:channelContext:${conversationId}`,
        JSON.stringify(context)
      );
    }
    const adapter = createTeamsAdapter({
      appId: "bot-id",
      appPassword: "test",
      logger: new ConsoleLogger("error"),
    });
    const app = (adapter as unknown as { app: TeamsApp }).app;
    vi.spyOn(app, "initialize").mockResolvedValue(undefined);
    const call = vi.spyOn(app.graph, "call").mockResolvedValue({
      value: [
        { id: "message-1", body: { content: "Hello", contentType: "text" } },
      ],
    });
    await adapter.initialize(createMockChatInstance({ state }));

    const result = await adapter.fetchMessages(
      adapter.encodeThreadId({
        conversationId,
        conversationType,
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      })
    );

    expect(call).toHaveBeenCalledExactlyOnceWith(
      chats.messages.list,
      expect.objectContaining({ "chat-id": expectedChatId })
    );
    expect(result.messages).toMatchObject([{ id: "message-1", text: "Hello" }]);
  });

  it("downloads group chat file references through Microsoft Graph", async () => {
    const fileUrl =
      "https://contoso-my.sharepoint.com/personal/user/Documents/report.pdf";
    const downloadUrl = "https://contoso-my.sharepoint.com/download?token=abc";
    const adapter = createTeamsAdapter({
      appId: "bot-id",
      appPassword: "test",
      logger: new ConsoleLogger("error"),
    });
    const app = (adapter as unknown as { app: TeamsApp }).app;
    vi.spyOn(app, "initialize").mockResolvedValue(undefined);
    const call = vi
      .spyOn(app.graph, "call")
      .mockResolvedValueOnce({
        value: [
          {
            id: "1747634491000",
            body: { content: "summarize this", contentType: "html" },
            attachments: [
              {
                contentType: "reference",
                contentUrl: fileUrl,
                name: "report.pdf",
              },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({
        "@microsoft.graph.downloadUrl": downloadUrl,
      });
    const download = vi.fn(async () => Buffer.from("pdf bytes"));
    const createFetchDataFn = vi
      .spyOn(
        adapter as unknown as {
          createFetchDataFn: (url: string) => () => Promise<Buffer>;
        },
        "createFetchDataFn"
      )
      .mockReturnValue(download);
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const result = await adapter.fetchMessages(
      adapter.encodeThreadId({
        conversationId: "19:group-chat@thread.v2",
        conversationType: "groupChat",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      })
    );
    const attachment = result.messages[0]?.attachments[0];

    expect(attachment).toMatchObject({
      type: "file",
      name: "report.pdf",
      mimeType: "application/pdf",
    });
    await expect(attachment?.fetchData?.()).resolves.toEqual(
      Buffer.from("pdf bytes")
    );
    expect(call).toHaveBeenLastCalledWith(shares.driveItem.get, {
      "sharedDriveItem-id": `u!${Buffer.from(fileUrl).toString("base64url")}`,
    });
    expect(createFetchDataFn).toHaveBeenCalledWith(downloadUrl);
  });

  it("downloads images pasted into a message through Microsoft Graph", async () => {
    const imageUrl =
      "https://graph.microsoft.com/v1.0/chats/19:group-chat@thread.v2/messages/1747634491000/hostedContents/aWQ9eF8w/$value";
    const adapter = createTeamsAdapter({
      appId: "bot-id",
      appPassword: "test",
      logger: new ConsoleLogger("error"),
    });
    const app = (adapter as unknown as { app: TeamsApp }).app;
    vi.spyOn(app, "initialize").mockResolvedValue(undefined);
    vi.spyOn(app.graph, "call").mockResolvedValueOnce({
      value: [
        {
          id: "1747634491000",
          body: {
            content: `<p>these boxes should be the same size</p><p><img src="${imageUrl}" data-src="https://example.com/x" alt="image"><img src="https://graph.microsoft.com/v1.0/chats/19:other-chat@thread.v2/messages/1747634491000/hostedContents/aWQ9eF8w/$value"></p>`,
            contentType: "html",
          },
          attachments: [],
        },
      ],
    });
    const get = vi
      .spyOn(app.graph.http, "get")
      .mockResolvedValue({ data: Buffer.from("png bytes") } as never);
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const result = await adapter.fetchMessages(
      adapter.encodeThreadId({
        conversationId: "19:group-chat@thread.v2",
        conversationType: "groupChat",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      })
    );
    const [message] = result.messages;

    expect(message?.text).toBe("these boxes should be the same size");
    expect(message?.attachments).toHaveLength(1);
    const [image] = message?.attachments ?? [];
    expect(image).toMatchObject({
      type: "image",
      url: imageUrl,
      fetchMetadata: { url: imageUrl, auth: "graph-hosted-content" },
    });
    await expect(image?.fetchData?.()).resolves.toEqual(
      Buffer.from("png bytes")
    );

    const { fetchData: _fetchData, ...serialized } = image ?? { type: "image" };
    const rehydrated = adapter.rehydrateAttachment(
      JSON.parse(JSON.stringify(serialized)) as typeof serialized
    );
    await expect(rehydrated.fetchData?.()).resolves.toEqual(
      Buffer.from("png bytes")
    );
    expect(get).toHaveBeenCalledWith(imageUrl, {
      maxContentLength: 25 * 1024 * 1024,
      maxRedirects: 0,
      responseType: "arraybuffer",
      timeout: 30_000,
    });
  });

  it("does not send the Graph token to a rehydrated image outside Graph", async () => {
    const adapter = createTeamsAdapter({
      appId: "bot-id",
      appPassword: "test",
      logger: new ConsoleLogger("error"),
    });
    const app = (adapter as unknown as { app: TeamsApp }).app;
    const get = vi.spyOn(app.graph.http, "get");
    const url = "https://example.com/hostedContents/x/$value";

    const rehydrated = adapter.rehydrateAttachment({
      type: "image",
      url,
      fetchMetadata: { url, auth: "graph-hosted-content" },
    });

    await expect(rehydrated.fetchData?.()).rejects.toThrow(
      "Refusing to send a Graph token"
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("maps Graph permission failures when downloading a pasted image", async () => {
    const adapter = createTeamsAdapter({
      appId: "bot-id",
      appPassword: "test",
      logger: new ConsoleLogger("error"),
    });
    const app = (adapter as unknown as { app: TeamsApp }).app;
    vi.spyOn(app.graph.http, "get").mockRejectedValueOnce(
      Object.assign(new Error("Forbidden"), { statusCode: 403 })
    );
    const url =
      "https://graph.microsoft.com/v1.0/chats/19:c@thread.v2/messages/1/hostedContents/a/$value";

    const rehydrated = adapter.rehydrateAttachment({
      type: "image",
      url,
      fetchMetadata: { url, auth: "graph-hosted-content" },
    });

    await expect(rehydrated.fetchData?.()).rejects.toBeInstanceOf(
      PermissionError
    );
  });

  it("maps Graph permission failures when resolving a file reference", async () => {
    const adapter = createTeamsAdapter({
      appId: "bot-id",
      appPassword: "test",
      logger: new ConsoleLogger("error"),
    });
    const app = (adapter as unknown as { app: TeamsApp }).app;
    vi.spyOn(app, "initialize").mockResolvedValue(undefined);
    vi.spyOn(app.graph, "call")
      .mockResolvedValueOnce({
        value: [
          {
            id: "1747634491000",
            body: { content: "summarize this", contentType: "html" },
            attachments: [
              {
                contentType: "reference",
                contentUrl:
                  "https://contoso.sharepoint.com/sites/team/report.pdf",
                name: "report.pdf",
              },
            ],
          },
        ],
      })
      .mockRejectedValueOnce(
        Object.assign(new Error("Forbidden"), { statusCode: 403 })
      );
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );

    const result = await adapter.fetchMessages(
      adapter.encodeThreadId({
        conversationId: "19:group-chat@thread.v2",
        conversationType: "groupChat",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      })
    );

    await expect(
      result.messages[0]?.attachments[0]?.fetchData?.()
    ).rejects.toThrow(PermissionError);
  });
});

describe("listThreads", () => {
  it("preserves an explicit group-chat conversation type", async () => {
    const graph = {
      call: vi.fn(async () => ({
        value: [
          {
            id: "message-1",
            body: { content: "Hello", contentType: "text" },
          },
        ],
      })),
    };
    const reader = new TeamsGraphReader({
      attachmentFetchers: createAttachmentFetchers(),
      botId: "test-app",
      graph: graph as unknown as GraphClient,
      formatConverter: new TeamsFormatConverter(),
      getGraphContext: async () => ({
        type: "dm",
        graphChatId: "19:stale-personal-chat@unq.gbl.spaces",
      }),
      logger: new ConsoleLogger("error"),
    });
    const channelId = encodeThreadId({
      conversationId: "a:group-chat-id",
      conversationType: "groupChat",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    });

    const result = await reader.listThreads(channelId);
    const threadId = result.threads[0]?.id;

    expect(graph.call).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ "chat-id": "a:group-chat-id" })
    );
    expect(threadId).toBeDefined();
    expect(decodeThreadId(threadId as string).conversationType).toBe(
      "groupChat"
    );
    expect(isDM(threadId as string)).toBe(false);
  });
});

describe("channel pagination", () => {
  const context = {
    type: "channel" as const,
    teamId: "team-id",
    channelId: "19:channel@thread.tacv2",
  };
  const channelId = encodeThreadId({
    conversationId: context.channelId,
    serviceUrl: "https://smba.trafficmanager.net/teams/",
  });
  const collectionUrl = `https://graph.microsoft.com/v1.0/teams/${context.teamId}/channels/${encodeURIComponent(context.channelId)}/messages`;
  const root = (id: number, day: number) => ({
    id: `179100000000${id}`,
    createdDateTime: `2026-10-0${day}T00:00:00Z`,
    body: { content: `Root ${id}`, contentType: "text" },
  });
  const roots = [root(1, 1), root(2, 2), root(3, 3), root(4, 4), root(5, 4)];

  function fixture(botId = "test-app") {
    // Graph orders roots by activity in their reply chains, not creation time.
    const pages = [
      {
        value: [roots[0], roots[3]],
        "@odata.nextLink": `${collectionUrl}?$skiptoken=1`,
      },
      { value: [], "@odata.nextLink": `${collectionUrl}?$skiptoken=2` },
      {
        value: [{ body: { content: "Missing ID" } }, roots[2]],
        "@odata.nextLink": `${collectionUrl}?$skiptoken=3`,
      },
      { value: [roots[4], roots[1]] },
    ];
    const graph = {
      call: vi.fn(async () => structuredClone(pages[0])),
      http: {
        get: vi.fn(async (url: string) => ({
          data: structuredClone(
            pages[Number(new URL(url).searchParams.get("$skiptoken"))]
          ),
        })),
      },
    };
    const reader = new TeamsGraphReader({
      attachmentFetchers: createAttachmentFetchers(),
      botId,
      graph: graph as unknown as GraphClient,
      formatConverter: new TeamsFormatConverter(),
      getGraphContext: async (id) =>
        id === context.channelId ? context : null,
      logger: new ConsoleLogger("error"),
    });
    return { reader, graph };
  }

  it.each([
    "forward",
    "backward",
  ] as const)("returns all roots in creation order when paging %s", async (direction) => {
    const { reader, graph } = fixture();
    const seen = new Set<string>();
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const result = await reader.fetchChannelMessages(channelId, {
        direction,
        limit: 2,
        cursor,
      });
      pages.push(result.messages.map((message) => message.id));
      expect(pages.length).toBeLessThanOrEqual(3);
      if (result.nextCursor) {
        expect(seen.has(result.nextCursor)).toBe(false);
        seen.add(result.nextCursor);
      }
      cursor = result.nextCursor;
    } while (cursor);
    expect(pages).toEqual(
      direction === "forward"
        ? [
            [roots[0].id, roots[1].id],
            [roots[2].id, roots[3].id],
            [roots[4].id],
          ]
        : [
            [roots[3].id, roots[4].id],
            [roots[1].id, roots[2].id],
            [roots[0].id],
          ]
    );
    expect(graph.call.mock.calls.length).toBe(3);
    expect(graph.http.get.mock.calls.length).toBe(9);
  });

  it.each([
    "forward",
    "backward",
  ] as const)("does not skip equal-timestamp roots when paging %s", async (direction) => {
    const { reader } = fixture();
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await reader.fetchChannelMessages(channelId, {
        direction,
        limit: 1,
        cursor,
      });
      ids.push(...result.messages.map((message) => message.id));
      expect(ids.length).toBeLessThanOrEqual(5);
      cursor = result.nextCursor;
    } while (cursor);
    expect(ids).toEqual(
      (direction === "forward" ? roots : [...roots].reverse()).map(
        (message) => message.id
      )
    );
  });

  it("accepts legacy creation-time boundaries", async () => {
    const { reader } = fixture();
    const cursor = roots[2].createdDateTime;
    const forward = await reader.fetchChannelMessages(channelId, {
      direction: "forward",
      cursor,
    });
    const backward = await reader.fetchChannelMessages(channelId, {
      direction: "backward",
      cursor,
    });
    expect(forward.messages.map((message) => message.id)).toEqual([
      roots[3].id,
      roots[4].id,
    ]);
    expect(backward.messages.map((message) => message.id)).toEqual([
      roots[0].id,
      roots[1].id,
    ]);
    expect(forward.nextCursor).toBeUndefined();
    expect(backward.nextCursor).toBeUndefined();
  });

  it("continues activity-ordered thread pages through empty Graph pages", async () => {
    const { reader, graph } = fixture();
    const first = await reader.listThreads(channelId, { limit: 2 });
    expect(first.threads.map((thread) => thread.rootMessage.id)).toEqual([
      roots[0].id,
      roots[3].id,
    ]);
    expect(first.nextCursor).toBe(`${collectionUrl}?$skiptoken=1`);
    const second = await reader.listThreads(channelId, {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.threads.map((thread) => thread.rootMessage.id)).toEqual([
      roots[2].id,
    ]);
    expect(second.nextCursor).toBe(`${collectionUrl}?$skiptoken=3`);
    const third = await reader.listThreads(channelId, {
      limit: 2,
      cursor: second.nextCursor,
    });
    expect(third.threads.map((thread) => thread.rootMessage.id)).toEqual([
      roots[4].id,
      roots[1].id,
    ]);
    expect(third.nextCursor).toBeUndefined();
    expect(graph.call).toHaveBeenCalledTimes(1);
    expect(graph.http.get.mock.calls.map(([url]) => url)).toEqual(
      [1, 2, 3].map((page) => `${collectionUrl}?$skiptoken=${page}`)
    );
  });

  describe.each([
    {
      type: "groupChat",
      conversationId: "19:group-chat@thread.v2",
      chatId: "19:group-chat@thread.v2",
      context: null,
    },
    {
      type: "personal",
      conversationId: "a:personal-chat",
      chatId: "19:user_test-app@unq.gbl.spaces",
      context: {
        type: "dm",
        graphChatId: "19:user_test-app@unq.gbl.spaces",
      },
    },
  ] as const)("$type threads", ({
    type,
    conversationId,
    chatId,
    context: chatContext,
  }) => {
    const id = encodeThreadId({
      conversationId,
      conversationType: type,
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    });
    // Graph leaves the chat ID unencoded in the links it documents for chats.
    const chatUrl = `https://graph.microsoft.com/v1.0/chats/${chatId}/messages`;

    function chatFixture() {
      const pages = [
        { value: [], "@odata.nextLink": `${chatUrl}?$skiptoken=1` },
        {
          value: [roots[3], roots[2]],
          "@odata.nextLink": `${chatUrl}?$skiptoken=2`,
        },
        {
          value: [{ body: { content: "Missing ID" } }],
          "@odata.nextLink": `${chatUrl}?$skiptoken=3`,
        },
        { value: [roots[1], roots[0]] },
      ];
      const graph = {
        call: vi.fn(async () => structuredClone(pages[0])),
        http: {
          get: vi.fn(async (url: string) => ({
            data: structuredClone(
              pages[Number(new URL(url).searchParams.get("$skiptoken"))]
            ),
          })),
        },
      };
      const reader = new TeamsGraphReader({
        attachmentFetchers: createAttachmentFetchers(),
        botId: "test-app",
        graph: graph as unknown as GraphClient,
        formatConverter: new TeamsFormatConverter(),
        getGraphContext: async () => chatContext,
        logger: new ConsoleLogger("error"),
      });
      return { reader, graph };
    }

    it("continues to the oldest message through empty Graph pages", async () => {
      const { reader, graph } = chatFixture();
      const first = await reader.listThreads(id, { limit: 2 });
      expect(first.threads.map((thread) => thread.rootMessage.id)).toEqual([
        roots[3].id,
        roots[2].id,
      ]);
      expect(first.nextCursor).toBe(`${chatUrl}?$skiptoken=2`);
      const second = await reader.listThreads(id, {
        limit: 2,
        cursor: first.nextCursor,
      });
      expect(second.threads.map((thread) => thread.id)).toEqual(
        [roots[1], roots[0]].map((message) =>
          encodeThreadId({
            conversationId: `${conversationId};messageid=${message.id}`,
            conversationType: type,
            serviceUrl: "https://smba.trafficmanager.net/teams/",
          })
        )
      );
      expect(second.nextCursor).toBeUndefined();
      expect(graph.call).toHaveBeenCalledExactlyOnceWith(chats.messages.list, {
        "chat-id": chatId,
        $top: 2,
        $orderby: ["createdDateTime desc"],
      });
      expect(graph.http.get.mock.calls.map(([url]) => url)).toEqual(
        [1, 2, 3].map((page) => `${chatUrl}?$skiptoken=${page}`)
      );
    });

    it("accepts a percent-encoded chat ID in the continuation", async () => {
      const { reader, graph } = chatFixture();
      const cursor = `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(chatId)}/messages?$skiptoken=3`;
      const result = await reader.listThreads(id, { cursor });
      expect(result.threads.map((thread) => thread.rootMessage.id)).toEqual([
        roots[1].id,
        roots[0].id,
      ]);
      expect(graph.http.get).toHaveBeenCalledExactlyOnceWith(cursor);
    });

    it.each([
      `https://example.com/v1.0/chats/${chatId}/messages?$skiptoken=3`,
      `http://graph.microsoft.com/v1.0/chats/${chatId}/messages?$skiptoken=3`,
      "https://graph.microsoft.com/v1.0/chats/19:another-chat@thread.v2/messages?$skiptoken=3",
      `${collectionUrl}?$skiptoken=3`,
      roots[1].createdDateTime,
    ])("rejects a continuation outside this chat: %s", async (cursor) => {
      const { reader, graph } = chatFixture();
      await expect(reader.listThreads(id, { cursor })).rejects.toThrow(
        ValidationError
      );
      expect(graph.call).not.toHaveBeenCalled();
      expect(graph.http.get).not.toHaveBeenCalled();
    });
  });

  it.each([
    "groupChat",
    "personal",
  ] as const)("preserves %s history routing and timestamp cursors", async (conversationType) => {
    const conversationId = `a:${conversationType}`;
    const graph = {
      call: vi.fn(async () => ({ value: [roots[1], roots[0]] })),
    };
    const reader = new TeamsGraphReader({
      attachmentFetchers: createAttachmentFetchers(),
      botId: "test-app",
      graph: graph as unknown as GraphClient,
      formatConverter: new TeamsFormatConverter(),
      getGraphContext: async () => ({
        type: "dm",
        graphChatId: "19:personal-graph-chat@unq.gbl.spaces",
      }),
      logger: new ConsoleLogger("error"),
    });
    const result = await reader.fetchChannelMessages(
      encodeThreadId({
        conversationId,
        conversationType,
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      }),
      { limit: 2, cursor: roots[2].createdDateTime }
    );
    expect(graph.call).toHaveBeenCalledExactlyOnceWith(chats.messages.list, {
      "chat-id":
        conversationType === "groupChat"
          ? conversationId
          : "19:personal-graph-chat@unq.gbl.spaces",
      $top: 2,
      $orderby: ["createdDateTime desc"],
      $filter: `createdDateTime lt ${roots[2].createdDateTime}`,
    });
    expect(result.messages.map((message) => message.id)).toEqual([
      roots[0].id,
      roots[1].id,
    ]);
    expect(result.nextCursor).toBe(roots[0].createdDateTime);
  });

  const histories = [
    { type: "channel", id: channelId, endpoint: teams.channels.messages.list },
    {
      type: "groupChat",
      endpoint: chats.messages.list,
      id: encodeThreadId({
        conversationId: "19:group-chat@thread.v2",
        conversationType: "groupChat",
        serviceUrl: "https://smba.trafficmanager.net/teams/",
      }),
    },
  ];

  it.each(
    histories
  )("distinguishes senders from mentions in $type history and thread roots", async ({
    id,
  }) => {
    const { reader, graph } = fixture("TEST-APP");
    const bot = { application: { id: "test-app" } };
    const prefixedBot = { application: { id: "28:Test-App" } };
    const botUser = { user: { id: "TEST-APP" } };
    const prefixedUser = { user: { id: "28:test-app" } };
    const otherBot = { application: { id: "28:other-app" } };
    const otherUser = { user: { id: "28:other-app" } };
    const user = { user: { id: "8:test-app" } };
    const empty = { user: { id: "" } };
    const reply = graphReplyMentions.value[2];
    const self = { isBot: true, isMe: true };
    const peerBot = { isBot: true, isMe: false };
    const nonBot = { isBot: false, isMe: false };
    const cases = [
      { from: bot, mentioned: otherBot, author: self, isMention: false },
      { from: prefixedBot, mentioned: user, author: self, isMention: false },
      { from: botUser, mentioned: empty, author: self, isMention: false },
      { from: prefixedUser, mentioned: user, author: self, isMention: false },
      { from: otherBot, mentioned: bot, author: peerBot, isMention: true },
      { from: otherUser, mentioned: user, author: peerBot, isMention: false },
      { from: user, mentioned: prefixedBot, author: nonBot, isMention: true },
      { from: empty, mentioned: botUser, author: nonBot, isMention: true },
      { from: user, mentioned: prefixedUser, author: nonBot, isMention: true },
    ];
    const value = cases.map(({ from, mentioned }, index) => ({
      ...root(index + 1, index + 1),
      body: reply.body,
      from,
      mentions: [{ ...reply.mentions[0], mentioned }],
    }));
    graph.call.mockResolvedValue({ value });
    const { messages } = await reader.fetchChannelMessages(id, {
      direction: "forward",
    });
    const { threads } = await reader.listThreads(id);
    const expected = cases.map(({ author, isMention }) => ({
      author,
      isMention,
    }));
    expect(messages).toMatchObject(expected);
    expect(threads.map((thread) => thread.rootMessage)).toMatchObject(expected);
  });

  it("recognizes bots without matching self when the bot ID is empty", async () => {
    const { reader, graph } = fixture("");
    const value = [
      { ...roots[0], from: { application: { id: "" } } },
      { ...roots[1], from: { user: { id: "28:other-app" } } },
    ];
    graph.call.mockResolvedValue({ value });
    const { messages } = await reader.fetchChannelMessages(channelId);
    expect(messages).toMatchObject([
      { author: { isBot: true, isMe: false } },
      { author: { isBot: true, isMe: false } },
    ]);
  });

  it.each(
    histories
  )("uses edit rather than modification timestamps in $type history and thread roots", async ({
    endpoint,
    id,
  }) => {
    const { reader, graph } = fixture();
    const modified = "2026-10-05T00:00:00Z";
    const edited = "2026-10-03T12:00:00Z";
    const value = [
      { ...roots[0], lastModifiedDateTime: modified, lastEditedDateTime: null },
      {
        ...roots[1],
        lastModifiedDateTime: modified,
        lastEditedDateTime: edited,
      },
    ];
    graph.call.mockResolvedValue({ value });
    const { messages } = await reader.fetchChannelMessages(id, {
      direction: "forward",
    });
    const { threads } = await reader.listThreads(id);
    expect(graph.call).toHaveBeenNthCalledWith(1, endpoint, expect.anything());
    expect(graph.call).toHaveBeenNthCalledWith(2, endpoint, expect.anything());
    const expected = [
      { dateSent: new Date(roots[0].createdDateTime), edited: false },
      {
        dateSent: new Date(roots[1].createdDateTime),
        edited: true,
        editedAt: new Date(edited),
      },
    ];
    expect(messages.map((message) => message.metadata)).toEqual(expected);
    expect(threads.map((thread) => thread.rootMessage.metadata)).toEqual(
      expected
    );
  });

  it.each([
    "https://example.com/v1.0/teams/team-id/channels/channel/messages",
    "http://graph.microsoft.com/v1.0/teams/team-id/channels/channel/messages",
    "https://graph.microsoft.com/v1.0/users",
    "https://graph.microsoft.com/v1.0/teams/another-team/channels/channel/messages",
    "not a url",
    "https://graph.microsoft.com/v1.0/teams/team-id/channels/%E0%A4%A/messages",
  ])("rejects a continuation outside this Graph collection: %s", async (cursor) => {
    const { reader, graph } = fixture();
    await expect(reader.listThreads(channelId, { cursor })).rejects.toThrow(
      ValidationError
    );
    expect(graph.call).not.toHaveBeenCalled();
    expect(graph.http.get).not.toHaveBeenCalled();
  });

  it("accepts the unencoded channel ID form Graph documents for continuations", async () => {
    const { reader, graph } = fixture();
    const cursor = `https://graph.microsoft.com/v1.0/teams/TEAM-ID/channels/${context.channelId}/messages?$skiptoken=3`;
    const result = await reader.listThreads(channelId, { cursor });
    expect(result.threads.map((thread) => thread.rootMessage.id)).toEqual([
      roots[4].id,
      roots[1].id,
    ]);
    expect(graph.http.get).toHaveBeenCalledExactlyOnceWith(cursor);
  });

  it("follows Graph-issued continuations without matching them to the collection path", async () => {
    const { reader, graph } = fixture();
    const otherForm = "https://graph.microsoft.com/beta/teams/x/messages";
    graph.call.mockResolvedValueOnce({
      value: [roots[0]],
      "@odata.nextLink": `${otherForm}?$skiptoken=3`,
    });
    const result = await reader.fetchChannelMessages(channelId);
    expect(result.messages.map((message) => message.id)).toEqual([
      roots[0].id,
      roots[1].id,
      roots[4].id,
    ]);
    expect(graph.http.get).toHaveBeenCalledExactlyOnceWith(
      `${otherForm}?$skiptoken=3`
    );
  });
});

describe("chat history pagination", () => {
  const chatId = "19:group-chat@thread.v2";
  const threadId = encodeThreadId({
    conversationId: chatId,
    conversationType: "groupChat",
    serviceUrl: "https://smba.trafficmanager.net/teams/",
  });
  const chatMessage = (number: number, minute = number) => {
    const createdDateTime = new Date(Date.UTC(2026, 0, 1, 0, minute));
    return {
      id: String(createdDateTime.getTime() + number),
      createdDateTime: createdDateTime.toISOString(),
      body: { content: `${number}`, contentType: "text" },
      from: { user: { id: `user-${number % 3}`, displayName: "User" } },
    };
  };
  const range = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, index) => first + index);
  const numbers = (messages: { text: string }[]) =>
    messages.map((message) => Number(message.text));

  /**
   * Serve chat messages, oldest first in `history`, under the query limits in
   * https://learn.microsoft.com/en-us/graph/api/chat-list-messages#optional-query-parameters
   */
  function fixture(
    history: ReturnType<typeof chatMessage>[],
    options: { nextLinks?: boolean; pageSizes?: number[] } = {}
  ) {
    const adapter = createTeamsAdapter({
      appId: "bot-id",
      appPassword: "test",
      logger: new ConsoleLogger("silent"),
    });
    const { graph } = (adapter as unknown as { app: TeamsApp }).app;
    const get = vi.spyOn(graph.http, "get").mockImplementation((async (
      path: string
    ) => {
      const url = new URL(
        path.startsWith("/") ? `https://graph.microsoft.com/v1.0${path}` : path
      );
      const query = url.searchParams;
      const top = Number(query.get("$top"));
      const before = CREATED_BEFORE_PATTERN.exec(query.get("$filter") ?? "");
      if (top > 50) {
        throw new Error("The limit of '50' for Top query has been exceeded");
      }
      if (query.get("$orderby") !== "createdDateTime desc") {
        throw new Error(`Unsupported $orderby: ${query.get("$orderby")}`);
      }
      if (query.has("$filter") && !before) {
        throw new Error(`Unsupported $filter: ${query.get("$filter")}`);
      }
      const start = Number(query.get("$skiptoken"));
      const end =
        start + (options.pageSizes?.[get.mock.calls.length - 1] ?? top);
      const matches = history
        .filter((msg) => !before || msg.createdDateTime < before[1])
        .reverse();
      url.searchParams.set("$skiptoken", String(end));
      return {
        data: {
          value: matches.slice(start, end),
          ...(options.nextLinks !== false &&
            end < matches.length && { "@odata.nextLink": url.href }),
        },
      };
    }) as never);
    return { adapter, get };
  }

  it.each([
    { name: "following next links", nextLinks: true },
    { name: "without next links", nextLinks: false },
  ])("reads a whole chat oldest first through the thread, $name", async ({
    nextLinks,
  }) => {
    const { adapter } = fixture(
      range(1, 120).map((number) => chatMessage(number)),
      { nextLinks }
    );
    const thread = new ThreadImpl({
      id: threadId,
      adapter,
      channelId: threadId,
      stateAdapter: createMockState(),
    });

    const messages: { text: string }[] = [];
    for await (const message of thread.allMessages) {
      messages.push(message);
    }
    const participants = await thread.getParticipants();

    expect(numbers(messages)).toEqual(range(1, 120));
    expect(participants.map((author) => author.userId)).toEqual([
      "user-1",
      "user-2",
      "user-0",
    ]);
  });

  it.each([
    "fetchMessages",
    "fetchChannelMessages",
  ] as const)("pages %s forward without skipping messages sent at the same time", async (method) => {
    const { adapter } = fixture([
      chatMessage(1),
      chatMessage(2),
      chatMessage(3, 2),
      chatMessage(4),
    ]);
    const pages: number[][] = [];
    let cursor: string | undefined;
    do {
      const result = await adapter[method](threadId, {
        direction: "forward",
        limit: 2,
        cursor,
      });
      pages.push(numbers(result.messages));
      cursor = result.nextCursor;
    } while (cursor && pages.length < 4);

    expect(pages).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it("reads forward from a creation time without fetching older pages", async () => {
    const history = range(1, 120).map((number) => chatMessage(number));
    const { adapter, get } = fixture(history);

    const result = await adapter.fetchMessages(threadId, {
      direction: "forward",
      cursor: history[116].createdDateTime,
    });

    expect(numbers(result.messages)).toEqual([118, 119, 120]);
    expect(result.nextCursor).toBeUndefined();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    "fetchMessages",
    "fetchChannelMessages",
  ] as const)("splits a %s limit above 50 into several requests", async (method) => {
    const { adapter } = fixture(
      range(1, 90).map((number) => chatMessage(number))
    );

    const newest = await adapter[method](threadId, { limit: 70 });
    const older = await adapter[method](threadId, {
      limit: 70,
      cursor: newest.nextCursor,
    });

    expect(numbers(newest.messages)).toEqual(range(21, 90));
    expect(numbers(older.messages)).toEqual(range(1, 20));
    expect(older.nextCursor).toBeUndefined();
  });

  it("caps a listThreads limit at 50 and leaves a cursor for the rest", async () => {
    const { adapter } = fixture(
      range(1, 90).map((number) => chatMessage(number))
    );

    const newest = await adapter.listThreads(threadId, { limit: 70 });
    const older = await adapter.listThreads(threadId, {
      limit: 70,
      cursor: newest.nextCursor,
    });

    expect(numbers(newest.threads.map((thread) => thread.rootMessage))).toEqual(
      range(41, 90).reverse()
    );
    expect(numbers(older.threads.map((thread) => thread.rootMessage))).toEqual(
      range(1, 40).reverse()
    );
    expect(older.nextCursor).toBeUndefined();
  });

  it("keeps reading past short and empty Graph pages", async () => {
    const { adapter } = fixture(
      range(1, 10).map((number) => chatMessage(number)),
      { pageSizes: [2, 0, 1] }
    );

    const result = await adapter.fetchMessages(threadId, { limit: 5 });

    expect(numbers(result.messages)).toEqual([6, 7, 8, 9, 10]);
    expect(result.nextCursor).toBe(chatMessage(6).createdDateTime);
  });

  it("sends one request for a bounded read and leaves a cursor for the rest", async () => {
    const { adapter, get } = fixture(
      range(1, 120).map((number) => chatMessage(number))
    );

    const result = await adapter.fetchMessages(threadId, {
      limit: 100,
      singleNativePage: true,
    });

    expect(numbers(result.messages)).toEqual(range(71, 120));
    expect(result.nextCursor).toBe(chatMessage(71).createdDateTime);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("starts forward history at the root of a group chat thread", async () => {
    const { adapter } = fixture(
      range(1, 120).map((number) => chatMessage(number))
    );

    const result = await adapter.fetchMessages(
      encodeThreadId({
        ...decodeThreadId(threadId),
        conversationId: `${chatId};messageid=${chatMessage(40).id}`,
      }),
      { direction: "forward", limit: 3 }
    );

    expect(numbers(result.messages)).toEqual([40, 41, 42]);
  });

  it("reports missing permissions on forward reads", async () => {
    const { adapter, get } = fixture([]);
    get.mockRejectedValue(new Error("Request failed with status code 403"));

    await expect(
      adapter.fetchMessages(threadId, { direction: "forward" })
    ).rejects.toThrow(NotImplementedError);
  });
});

describe("channel reply pagination", () => {
  const context = {
    type: "channel" as const,
    teamId: "team-id",
    channelId: "19:channel@thread.tacv2",
  };
  const root = (id: number, day: number) => ({
    id: `179100000000${id}`,
    createdDateTime: `2026-10-0${day}T00:00:00Z`,
    body: { content: `Message ${id}`, contentType: "text" },
  });
  const messages = [root(1, 1), root(2, 2), root(3, 3), root(4, 4), root(5, 4)];
  const threadId = encodeThreadId({
    conversationId: `${context.channelId};messageid=${messages[0].id}`,
    serviceUrl: "https://smba.trafficmanager.net/teams/",
  });

  function fixture() {
    const collection = `https://graph.microsoft.com/v1.0/teams/${context.teamId}/channels/${encodeURIComponent(context.channelId)}/messages/${messages[0].id}/replies`;
    const pages = [
      {
        value: [messages[4], messages[3]],
        "@odata.nextLink": `${collection}?$skiptoken=1`,
      },
      { value: [], "@odata.nextLink": `${collection}?$skiptoken=2` },
      { value: [messages[2], messages[1]] },
    ];
    const graph = {
      call: vi.fn(async (_endpoint: unknown, params: { $top?: number }) =>
        structuredClone(params.$top ? pages[0] : messages[0])
      ),
      http: {
        get: vi.fn(async (url: string) => ({
          data: structuredClone(
            pages[Number(new URL(url).searchParams.get("$skiptoken"))]
          ),
        })),
      },
    };
    const reader = new TeamsGraphReader({
      attachmentFetchers: createAttachmentFetchers(),
      botId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
      graph: graph as unknown as GraphClient,
      formatConverter: new TeamsFormatConverter(),
      getGraphContext: async () => context,
      logger: new ConsoleLogger("error"),
    });
    return { graph, reader };
  }

  it("omits a truncated reply page and its parent on bounded backward reads", async () => {
    const { graph, reader } = fixture();
    const result = await reader.fetchMessages(threadId, {
      limit: 8,
      singleNativePage: true,
    });
    expect(result.messages).toEqual([]);
    expect(result.nextCursor).toBeUndefined();
    expect(graph.call).toHaveBeenCalledTimes(2);
    expect(graph.http.get).not.toHaveBeenCalled();
  });

  it.each([
    { direction: "backward", singleNativePage: false },
    { direction: "forward", singleNativePage: true },
  ] as const)("follows reply pages for $direction with singleNativePage=$singleNativePage", async (options) => {
    const { graph, reader } = fixture();
    const result = await reader.fetchMessages(threadId, options);
    expect(result.messages.map((message) => message.id)).toEqual(
      messages.map((message) => message.id)
    );
    expect(graph.http.get).toHaveBeenCalledTimes(2);
  });

  it("recognizes the bot on a directly fetched channel parent", async () => {
    const { graph, reader } = fixture();
    const parent = {
      ...messages[0],
      from: { application: { id: "28:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" } },
    };
    graph.call.mockImplementation(async (_endpoint, params) =>
      params.$top ? { value: [] } : parent
    );
    const result = await reader.fetchMessages(threadId);
    expect(result.messages[0].author).toMatchObject({
      isBot: true,
      isMe: true,
    });
  });

  it("uses Graph mention IDs, not display names, on a complete reply page", async () => {
    const { graph, reader } = fixture();
    graph.call.mockImplementation(async (_endpoint, params) =>
      params.$top ? graphReplyMentions : messages[0]
    );
    const result = await reader.fetchMessages(threadId, {
      direction: "backward",
      singleNativePage: true,
    });
    expect(result.messages.map((message) => message.isMention)).toEqual([
      undefined,
      true,
      false,
      false,
    ]);
  });

  it.each([
    "forward",
    "backward",
  ] as const)("does not skip equal-timestamp replies when paging %s", async (direction) => {
    const { reader } = fixture();
    const actual: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await reader.fetchMessages(threadId, {
        direction,
        limit: 1,
        cursor,
      });
      actual.push(...result.messages.map((message) => message.id));
      expect(actual.length).toBeLessThanOrEqual(messages.length);
      cursor = result.nextCursor;
    } while (cursor);
    expect(actual).toEqual(
      (direction === "forward" ? messages : [...messages].reverse()).map(
        (message) => message.id
      )
    );
  });

  it.each([
    "2026-10-01T00:00:00Z",
    "2026-09-30T00:00:00Z",
  ])("exhausts backward history at or before the parent boundary %s", async (cursor) => {
    const { reader } = fixture();
    const result = await reader.fetchMessages(threadId, {
      direction: "backward",
      limit: 2,
      cursor,
    });
    expect(result.messages).toEqual([]);
    expect(result.nextCursor).toBeUndefined();
  });

  it("returns replies when the parent message cannot be fetched", async () => {
    const graph = {
      call: vi.fn(async (_endpoint: unknown, params: { $top?: number }) => {
        if (!params.$top) {
          throw new Error("Not found");
        }
        return { value: [messages[2], messages[1]] };
      }),
    };
    const logger = new ConsoleLogger("error");
    const warn = vi.spyOn(logger, "warn");
    const reader = new TeamsGraphReader({
      attachmentFetchers: createAttachmentFetchers(),
      botId: "test-app",
      graph: graph as unknown as GraphClient,
      formatConverter: new TeamsFormatConverter(),
      getGraphContext: async () => context,
      logger,
    });

    const result = await reader.fetchMessages(threadId);

    expect(result.messages.map((message) => message.id)).toEqual([
      messages[1].id,
      messages[2].id,
    ]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Failed to fetch parent message",
      expect.objectContaining({ threadMessageId: messages[0].id })
    );
  });
});

describe("pasted images", () => {
  const context = {
    type: "channel" as const,
    teamId: "team-id",
    channelId: "19:channel@thread.tacv2",
  };
  const channelId = encodeThreadId({
    conversationId: context.channelId,
    serviceUrl: "https://smba.trafficmanager.net/teams/",
  });
  const channelPath = `https://graph.microsoft.com/v1.0/teams/team-id/channels/${encodeURIComponent(context.channelId)}/messages`;
  const rootImage = `${channelPath}/1/hostedContents/a/$value`;
  const replyImage = `${channelPath}/1/replies/2/hostedContents/b/$value`;
  const parent = {
    id: "1",
    createdDateTime: "2026-10-01T00:00:00Z",
    body: {
      contentType: "html",
      content: `<p>İİ<img-placeholder src="${channelPath}/1/hostedContents/p/$value"></p> <img src="${rootImage}"><img src="https://graph.microsoft.com/v1.0/chats/19:other@thread.v2/messages/1/hostedContents/x/$value">`,
    },
  };
  const reply = {
    id: "2",
    replyToId: "1",
    createdDateTime: "2026-10-02T00:00:00Z",
    body: {
      contentType: "html",
      content: `<img data-src="${rootImage}" src='${replyImage}'><img src="${channelPath}/3/hostedContents/x/$value">`,
    },
  };
  const textReply = {
    id: "3",
    replyToId: "1",
    createdDateTime: "2026-10-03T00:00:00Z",
    body: {
      contentType: "text",
      content: `<img src="${channelPath}/1/replies/3/hostedContents/x/$value">`,
    },
  };

  function createReader(call: (...args: never[]) => unknown) {
    return new TeamsGraphReader({
      attachmentFetchers: createAttachmentFetchers(),
      botId: "test-app",
      graph: { call: vi.fn(call) } as unknown as GraphClient,
      formatConverter: new TeamsFormatConverter(),
      getGraphContext: async () => context,
      logger: new ConsoleLogger("error"),
    });
  }

  it("keeps only images stored on the HTML message they appear in", async () => {
    const reader = createReader(
      async (_endpoint: unknown, params: { $top?: number }) =>
        params.$top ? { value: [reply, textReply] } : parent
    );
    const threadId = encodeThreadId({
      conversationId: `${context.channelId};messageid=1`,
      serviceUrl: "https://smba.trafficmanager.net/teams/",
    });

    const { messages } = await reader.fetchMessages(threadId);

    expect(
      messages.map((message) => message.attachments.map((a) => a.url))
    ).toEqual([[rootImage], [replyImage], []]);
  });

  it("adds pasted images to channel thread roots", async () => {
    const reader = createReader(async () => ({ value: [parent] }));

    const { threads } = await reader.listThreads(channelId);

    expect(threads[0]?.rootMessage.attachments.map((a) => a.url)).toEqual([
      rootImage,
    ]);
  });

  it("ignores tag ends and src text inside quoted attributes", async () => {
    const secondImage = `${channelPath}/1/hostedContents/b/$value`;
    const thirdImage = `${channelPath}/1/hostedContents/c/$value`;
    const content = [
      "<p>screenshots</p>",
      `<img alt="2 > 1" src="${rootImage}">`,
      `<img alt='Example src=file.png' src="${secondImage}">`,
      `<img alt="See src='${secondImage}'" src='${thirdImage}'>`,
    ].join("");
    const reader = createReader(async () => ({
      value: [{ ...parent, body: { ...parent.body, content } }],
    }));

    const { messages } = await reader.fetchChannelMessages(channelId);

    expect(messages[0]?.text).toBe("screenshots");
    expect(messages[0]?.attachments.map((a) => a.url)).toEqual([
      rootImage,
      secondImage,
      thirdImage,
    ]);
  });

  it("ignores image tags inside other attributes and comments", async () => {
    const content = `<span title='<img src="${rootImage}">'>caption</span><!-- <img src="${rootImage}"> -->`;
    const reader = createReader(async () => ({
      value: [{ ...parent, body: { ...parent.body, content } }],
    }));

    const { messages } = await reader.fetchChannelMessages(channelId);

    expect(messages[0]?.attachments).toEqual([]);
    expect(messages[0]?.text).toBe("caption");
  });

  it.each([
    `<img src="${rootImage}`,
    `<img alt='2 > 1 src="${rootImage}">`,
    "<img src= >",
  ])("keeps incomplete image attributes out of captions: %s", async (tag) => {
    const content = `<p>caption</p>${tag}`;
    const reader = createReader(async () => ({
      value: [{ ...parent, body: { ...parent.body, content } }],
    }));

    const { messages } = await reader.fetchChannelMessages(channelId);

    expect(messages[0]?.text).toBe("caption");
    expect(messages[0]?.attachments).toEqual([]);
  });

  it.each([
    `<img alt=a"b src="${rootImage}">`,
    `<img alt=a'b title="2 > 1" src="${rootImage}">`,
    `<img src="${rootImage}" =broken>`,
  ])("skips malformed tags without losing the next caption: %s", async (tag) => {
    const content = `<p>caption</p>${tag} after<img src="${rootImage}">`;
    const reader = createReader(async () => ({
      value: [{ ...parent, body: { ...parent.body, content } }],
    }));

    const { messages } = await reader.fetchChannelMessages(channelId);

    expect(messages[0]?.text).toBe("caption after");
    expect(messages[0]?.formatted.children).toMatchObject([
      { children: [{ type: "text", value: "caption after" }] },
    ]);
    expect(messages[0]?.attachments.map((a) => a.url)).toEqual([rootImage]);
  });

  it("scans img tags in linear time", async () => {
    const reader = createReader(async () => ({
      value: [
        {
          ...parent,
          body: {
            contentType: "html",
            content: `İİİİ<img>${"<img ".repeat(50_000)}`,
          },
        },
      ],
    }));

    const { messages } = await reader.fetchChannelMessages(channelId);

    expect(messages[0]?.attachments).toEqual([]);
  });

  it.each([
    "https://graph.microsoft.com/v1.0/chats/19:c@thread.v2/messages/1/hostedContents/a/$value",
    "https://graph.microsoft.com/beta/teams/t/channels/19%3Ac%40thread.tacv2/messages/1/replies/2/hostedContents/a/$value",
  ])("accepts the Graph hosted content URL %s", (url) => {
    expect(isGraphHostedContentUrl(url)).toBe(true);
  });

  it.each([
    "https://graph.microsoft.com/v1.0/users/ceo@contoso.com/drive/root:/hostedContents/secret.docx:/content",
    "https://graph.microsoft.com/v1.0/chats/c/messages/m/hostedContents/..%2f..%2f..%2fusers/$value",
    "https://graph.microsoft.com/v1.0/chats/c/messages/m/hostedContents/a",
    "https://graph.microsoft.com/v1.0/chats/c/messages/m/hostedContents/a/$value?$select=id",
    "https://graph.microsoft.com/v1.0/chats/c/messages/m/hostedContents/a/$value#x",
    "https://graph.microsoft.com/v1.0/chats/c/replies/m/hostedContents/a/$value",
    "http://graph.microsoft.com/v1.0/chats/c/messages/m/hostedContents/a/$value",
    "https://example.com/v1.0/chats/c/messages/m/hostedContents/a/$value",
  ])("rejects %s", (url) => {
    expect(isGraphHostedContentUrl(url)).toBe(false);
  });
});

describe("inbound markdown budget", () => {
  const MARKDOWN = "**bold** with [a link](https://example.com)";
  const serviceUrl = "https://smba.trafficmanager.net/teams/";
  const channelContext = {
    teamId: "team-id",
    channelId: "19:channel@thread.tacv2",
  };

  async function createAdapter(content: string) {
    const state = createMockState();
    await state.set(
      `teams:channelContext:${channelContext.channelId}`,
      JSON.stringify(channelContext)
    );
    const adapter = createTeamsAdapter({
      appId: "bot-id",
      appPassword: "test",
      logger: new ConsoleLogger("error"),
    });
    const app = (adapter as unknown as { app: TeamsApp }).app;
    vi.spyOn(app, "initialize").mockResolvedValue(undefined);
    const call = vi.spyOn(app.graph, "call").mockResolvedValue({
      value: [
        {
          id: "1791000000001",
          createdDateTime: "2026-10-01T00:00:00Z",
          body: { content, contentType: "text" },
          from: { user: { id: "user-1", displayName: "Alice" } },
        },
      ],
    });
    await adapter.initialize(createMockChatInstance({ state }));
    return { adapter, call };
  }

  const groupChatId = encodeThreadId({
    conversationId: "a:group-chat-id",
    conversationType: "groupChat",
    serviceUrl,
  });

  const sources = [
    {
      source: "fetched chat history",
      endpoint: chats.messages.list,
      load: async (adapter: TeamsAdapter) =>
        (await adapter.fetchMessages(groupChatId)).messages[0],
    },
    {
      source: "chat thread roots",
      endpoint: chats.messages.list,
      load: async (adapter: TeamsAdapter) =>
        (await adapter.listThreads(groupChatId)).threads[0]?.rootMessage,
    },
    {
      source: "channel thread roots",
      endpoint: teams.channels.messages.list,
      load: async (adapter: TeamsAdapter) =>
        (
          await adapter.listThreads(
            encodeThreadId({
              conversationId: channelContext.channelId,
              serviceUrl,
            })
          )
        ).threads[0]?.rootMessage,
    },
  ];

  describe.each(sources)("$source", ({ endpoint, load }) => {
    it("parses markdown into formatting nodes", async () => {
      const { adapter, call } = await createAdapter(MARKDOWN);
      const message = await load(adapter);

      expect(call).toHaveBeenCalledWith(endpoint, expect.anything());
      expect(message?.text).toBe(MARKDOWN);
      expect(message?.formatted.children).toMatchObject([
        {
          type: "paragraph",
          children: [
            { type: "strong", children: [{ type: "text", value: "bold" }] },
            { type: "text", value: " with " },
            {
              type: "link",
              url: "https://example.com",
              children: [{ type: "text", value: "a link" }],
            },
          ],
        },
      ]);
    });

    it.each([
      markdownFallbackCases.emphasis,
      markdownFallbackCases.blockquotes,
    ])("keeps a message with %s verbatim", async (_case, value) => {
      const { adapter, call } = await createAdapter(value);
      const message = await load(adapter);

      expect(call).toHaveBeenCalledWith(endpoint, expect.anything());
      expect(message).toBeMarkdownFallback(value);
    });

    it("checks the budget after decoding entities", async () => {
      const value = `&gt;${"- ".repeat(8000)}a`;
      const decoded = `>${"- ".repeat(8000)}a`;
      const toAst = vi.spyOn(TeamsFormatConverter.prototype, "toAst");
      try {
        const { adapter } = await createAdapter(value);
        const message = await load(adapter);

        expect(message?.text).toBe(value);
        expect(message?.formatted).toEqual({
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: decoded }],
            },
          ],
        });
        expect(toAst).not.toHaveBeenCalled();
      } finally {
        toAst.mockRestore();
      }
    });

    it("still parses an encoded blockquote under the budget", async () => {
      const { adapter } = await createAdapter("&gt; quoted");
      const message = await load(adapter);

      expect(message?.formatted.children).toMatchObject([
        {
          type: "blockquote",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: "quoted" }],
            },
          ],
        },
      ]);
    });

    it("renders a skipped message as plain text", async () => {
      const brackets = "[x]".repeat(513);
      const { adapter } = await createAdapter(
        `<at>Bot</at> Tom &amp; Jerry &lt;3 ${brackets}`
      );
      const message = await load(adapter);

      expect(message?.formatted).toEqual({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: `@Bot Tom & Jerry <3 ${brackets}` },
            ],
          },
        ],
      });
    });
  });
});
