import { ValidationError } from "@chat-adapter/shared";
import type { App } from "@microsoft/teams.apps";
import type { Client as GraphClient } from "@microsoft/teams.graph";
import { chats, shares, teams } from "@microsoft/teams.graph-endpoints";
import type {
  Attachment,
  ChannelInfo,
  FetchOptions,
  FetchResult,
  ListThreadsOptions,
  ListThreadsResult,
  Logger,
  ThreadInfo,
  ThreadSummary,
} from "chat";
import { Message, NotImplementedError } from "chat";
import {
  createTeamsGraphAttachment,
  createTeamsGraphInlineImage,
  type TeamsAttachmentFetchers,
} from "./attachments";
import type { TeamsFormatConverter } from "./markdown";
import { decodeThreadId, encodeThreadId, isDM } from "./thread-id";
import type {
  TeamsChannelContext,
  TeamsGraphContext,
  TeamsThreadId,
} from "./types";

const MESSAGEID_STRIP_PATTERN = /;messageid=\d+/;
const SEMICOLON_MESSAGEID_CAPTURE_PATTERN = /;messageid=(\d+)/;
const IMG_TAG_PATTERN = /<img(?=[\s/>])/gi;
// Match one separator, tag end, or complete attribute at the current offset.
const IMG_TOKEN_PATTERN =
  /[\s/]+|>|([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/y;
const HOSTED_CONTENT_OWNER_PATTERN =
  /^(?:chats\/[^/]+\/messages\/[^/]+|teams\/[^/]+\/channels\/[^/]+\/messages\/[^/]+(?:\/replies\/[^/]+)?)$/;

/**
 * Graph API chat message — uses the shape returned by @microsoft/teams.graph-endpoints.
 * Nullable fields are accessed via `??` / `||` at usage sites.
 */
/** Infer the chat message type from the graph-endpoints list response */
type ChatMessageListResponse = Awaited<
  ReturnType<typeof App.prototype.graph.call<typeof chats.messages.list>>
>;
type GraphMessage = NonNullable<ChatMessageListResponse["value"]>[number];

interface GraphMessagePage {
  "@odata.nextLink"?: string | null;
  value?: GraphMessage[] | null;
}

const TRUSTED_GRAPH_HOSTS = new Set([
  "dod-graph.microsoft.us",
  "graph.microsoft.com",
  "graph.microsoft.de",
  "graph.microsoft.us",
  "microsoftgraph.chinacloudapi.cn",
]);

type GraphConversation = { chatId: string } | TeamsChannelContext;

/** The lowercased message path a hosted content URL belongs to, e.g. `chats/{id}/messages/{id}`. */
function graphHostedContentOwner(value: string): string | undefined {
  let url: URL;
  let segments: string[];
  try {
    url = new URL(value);
    segments = url.pathname.split("/").slice(1).map(decodeURIComponent);
  } catch {
    return;
  }
  if (
    url.protocol !== "https:" ||
    !TRUSTED_GRAPH_HOSTS.has(url.hostname.toLowerCase()) ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("/") ||
        segment.includes("\\")
    )
  ) {
    return;
  }
  const [version, ...path] = segments.map((segment) => segment.toLowerCase());
  const owner = path.slice(0, -3).join("/");
  if (
    (version === "v1.0" || version === "beta") &&
    path.at(-3) === "hostedcontents" &&
    path.at(-1) === "$value" &&
    HOSTED_CONTENT_OWNER_PATTERN.test(owner)
  ) {
    return owner;
  }
}

export function isGraphHostedContentUrl(value: string): boolean {
  return graphHostedContentOwner(value) !== undefined;
}

/** The `src` of each `<img>` tag, scanned in linear time. */
function extractImgSrcs(html: string): string[] {
  const tags = new RegExp(IMG_TAG_PATTERN);
  const tokens = new RegExp(IMG_TOKEN_PATTERN);
  const srcs: string[] = [];
  while (tags.exec(html)) {
    tokens.lastIndex = tags.lastIndex;
    let src: string | undefined;
    let token = tokens.exec(html);
    while (token && token[0] !== ">") {
      if (token[1]?.toLowerCase() === "src") {
        src ??= token[2] ?? token[3] ?? token[4];
      }
      tags.lastIndex = tokens.lastIndex;
      token = tokens.exec(html);
    }
    if (token && src) {
      srcs.push(src);
    }
  }
  return srcs;
}

export interface TeamsGraphReaderDeps {
  /** Fetchers used by attachments on messages read through Graph. */
  attachmentFetchers: TeamsAttachmentFetchers;
  botId: string;
  formatConverter: TeamsFormatConverter;
  getGraphContext: (
    baseConversationId: string
  ) => Promise<TeamsGraphContext | null>;
  graph: GraphClient;
  logger: Logger;
}

export class TeamsGraphReader {
  private readonly deps: TeamsGraphReaderDeps;

  constructor(deps: TeamsGraphReaderDeps) {
    this.deps = deps;
  }

  /**
   * Resolve the Graph API chat ID for a non-channel conversation.
   * Uses the DM context's graphChatId if available, otherwise falls back to
   * the raw conversation ID (works for group chats).
   */
  private chatIdFromContext(
    context: TeamsGraphContext | null,
    baseConversationId: string
  ): string {
    if (context?.type === "dm") {
      return context.graphChatId;
    }
    return baseConversationId;
  }

  private async getGraphContext(
    baseConversationId: string,
    conversationType: TeamsThreadId["conversationType"]
  ): Promise<TeamsGraphContext | null> {
    if (conversationType === "groupChat") {
      return null;
    }
    return this.deps.getGraphContext(baseConversationId);
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<unknown>> {
    const { conversationId, conversationType } = decodeThreadId(threadId);
    const limit = options.limit || 50;
    const cursor = options.cursor;
    const direction = options.direction ?? "backward";

    const messageIdMatch = conversationId.match(
      SEMICOLON_MESSAGEID_CAPTURE_PATTERN
    );
    const threadMessageId = messageIdMatch?.[1];
    const baseConversationId = conversationId.replace(
      MESSAGEID_STRIP_PATTERN,
      ""
    );

    const graphContext = await this.getGraphContext(
      baseConversationId,
      conversationType
    );

    try {
      this.deps.logger.debug("Teams Graph API: fetching messages", {
        conversationId: baseConversationId,
        threadMessageId,
        contextType: graphContext?.type ?? "none",
        limit,
        cursor,
        direction,
      });

      if (graphContext && graphContext.type !== "dm" && threadMessageId) {
        return this.fetchChannelThreadMessages(
          graphContext,
          threadMessageId,
          threadId,
          options
        );
      }

      const chatId = this.chatIdFromContext(graphContext, baseConversationId);
      let graphMessages: GraphMessage[];
      let hasMoreMessages = false;

      if (direction === "forward") {
        const response = await this.deps.graph.call(chats.messages.list, {
          "chat-id": chatId,
          $top: limit,
          $orderby: ["createdDateTime asc"],
          $filter: cursor ? `createdDateTime gt ${cursor}` : undefined,
        });
        graphMessages = (response.value || []) as GraphMessage[];
        hasMoreMessages = graphMessages.length >= limit;
      } else {
        const response = await this.deps.graph.call(chats.messages.list, {
          "chat-id": chatId,
          $top: limit,
          $orderby: ["createdDateTime desc"],
          $filter: cursor ? `createdDateTime lt ${cursor}` : undefined,
        });
        graphMessages = (response.value || []) as GraphMessage[];
        graphMessages.reverse();
        hasMoreMessages = graphMessages.length >= limit;
      }

      if (threadMessageId && !graphContext) {
        graphMessages = graphMessages.filter((msg) => {
          return msg.id && msg.id >= threadMessageId;
        });
        this.deps.logger.debug("Filtered group chat messages to thread", {
          threadMessageId,
          filteredCount: graphMessages.length,
        });
      }

      this.deps.logger.debug("Teams Graph API: fetched messages", {
        count: graphMessages.length,
        direction,
        hasMoreMessages,
      });

      const messages = this.mapGraphMessages(graphMessages, threadId, {
        chatId,
      });

      let nextCursor: string | undefined;
      if (hasMoreMessages && graphMessages.length > 0) {
        if (direction === "forward") {
          const lastMsg = graphMessages.at(-1);
          if (lastMsg?.createdDateTime) {
            nextCursor = lastMsg.createdDateTime;
          }
        } else {
          const oldestMsg = graphMessages[0];
          if (oldestMsg?.createdDateTime) {
            nextCursor = oldestMsg.createdDateTime;
          }
        }
      }

      return { messages, nextCursor };
    } catch (error) {
      this.deps.logger.error("Teams Graph API: fetchMessages error", {
        error,
      });

      if (error instanceof Error && error.message?.includes("403")) {
        throw new NotImplementedError(
          "Teams fetchMessages requires one of these Azure AD app permissions: ChatMessage.Read.Chat, Chat.Read.All, or Chat.Read.WhereInstalled",
          "fetchMessages"
        );
      }

      throw error;
    }
  }

  async fetchChannelMessages(
    channelId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<unknown>> {
    const { conversationId, conversationType } = decodeThreadId(channelId);
    const baseConversationId = conversationId.replace(
      MESSAGEID_STRIP_PATTERN,
      ""
    );
    const limit = options.limit || 50;
    const direction = options.direction ?? "backward";

    try {
      const graphContext = await this.getGraphContext(
        baseConversationId,
        conversationType
      );

      this.deps.logger.debug("Teams Graph API: fetchChannelMessages", {
        conversationId: baseConversationId,
        contextType: graphContext?.type ?? "none",
        limit,
        direction,
      });

      let graphMessages: GraphMessage[];
      let hasMoreMessages = false;

      if (graphContext && graphContext.type !== "dm") {
        const allMessages = await this.fetchAllChannelRoots(graphContext);
        return this.pageChannelMessages(
          allMessages,
          channelId,
          options,
          graphContext
        );
      }
      const chatId = this.chatIdFromContext(graphContext, baseConversationId);
      if (direction === "forward") {
        const response = await this.deps.graph.call(chats.messages.list, {
          "chat-id": chatId,
          $top: limit,
          $orderby: ["createdDateTime asc"],
          $filter: options.cursor
            ? `createdDateTime gt ${options.cursor}`
            : undefined,
        });
        graphMessages = (response.value || []) as GraphMessage[];
        hasMoreMessages = graphMessages.length >= limit;
      } else {
        const response = await this.deps.graph.call(chats.messages.list, {
          "chat-id": chatId,
          $top: limit,
          $orderby: ["createdDateTime desc"],
          $filter: options.cursor
            ? `createdDateTime lt ${options.cursor}`
            : undefined,
        });
        graphMessages = (response.value || []) as GraphMessage[];
        graphMessages.reverse();
        hasMoreMessages = graphMessages.length >= limit;
      }

      const messages = this.mapGraphMessages(graphMessages, channelId, {
        chatId,
      });

      let nextCursor: string | undefined;
      if (hasMoreMessages && graphMessages.length > 0) {
        if (direction === "forward") {
          const lastMsg = graphMessages.at(-1);
          if (lastMsg?.createdDateTime) {
            nextCursor = lastMsg.createdDateTime;
          }
        } else {
          const oldestMsg = graphMessages[0];
          if (oldestMsg?.createdDateTime) {
            nextCursor = oldestMsg.createdDateTime;
          }
        }
      }

      return { messages, nextCursor };
    } catch (error) {
      this.deps.logger.error("Teams Graph API: fetchChannelMessages error", {
        error,
      });
      throw error;
    }
  }

  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const { conversationId, conversationType } = decodeThreadId(channelId);
    const baseConversationId = conversationId.replace(
      MESSAGEID_STRIP_PATTERN,
      ""
    );

    const graphContext = await this.getGraphContext(
      baseConversationId,
      conversationType
    );

    if (graphContext && graphContext.type !== "dm") {
      try {
        this.deps.logger.debug("Teams Graph API: GET channel info", {
          teamId: graphContext.teamId,
          channelId: graphContext.channelId,
        });

        const response = await this.deps.graph.call(teams.channels.get, {
          "team-id": graphContext.teamId,
          "channel-id": graphContext.channelId,
        });

        return {
          id: channelId,
          name: response.displayName,
          isDM: false,
          memberCount: (response as { memberCount?: number }).memberCount,
          metadata: {
            membershipType: response.membershipType,
            description: response.description,
            raw: response,
          },
        };
      } catch (error) {
        this.deps.logger.warn("Teams Graph API: channel info failed", {
          error,
        });
      }
    }

    return {
      id: channelId,
      isDM: isDM(channelId),
      metadata: {
        conversationId: baseConversationId,
      },
    };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { conversationId } = decodeThreadId(threadId);

    return {
      id: threadId,
      channelId: conversationId,
      metadata: {},
    };
  }

  async listThreads(
    channelId: string,
    options: ListThreadsOptions = {}
  ): Promise<ListThreadsResult<unknown>> {
    const { conversationId, conversationType, serviceUrl } =
      decodeThreadId(channelId);
    const baseConversationId = conversationId.replace(
      MESSAGEID_STRIP_PATTERN,
      ""
    );
    const limit = options.limit || 50;

    try {
      const graphContext = await this.getGraphContext(
        baseConversationId,
        conversationType
      );

      this.deps.logger.debug("Teams Graph API: listThreads", {
        conversationId: baseConversationId,
        contextType: graphContext?.type ?? "none",
        limit,
      });

      const threads: ThreadSummary[] = [];
      let nextCursor: string | undefined;

      if (graphContext && graphContext.type !== "dm") {
        let response: GraphMessagePage = options.cursor
          ? await this.fetchChannelRootContinuation(
              options.cursor,
              graphContext
            )
          : await this.deps.graph.call(teams.channels.messages.list, {
              "team-id": graphContext.teamId,
              "channel-id": graphContext.channelId,
              $top: Math.min(limit, 50),
            });
        while (
          !(response.value ?? []).some((msg) => !!msg.id) &&
          response["@odata.nextLink"]
        ) {
          response = await this.graphGetNextLink<GraphMessagePage>(
            response["@odata.nextLink"]
          );
        }
        nextCursor = response["@odata.nextLink"] ?? undefined;
        const messages = response.value || [];

        for (const msg of messages) {
          if (!msg.id) {
            continue;
          }
          const threadId = encodeThreadId({
            conversationId: `${baseConversationId};messageid=${msg.id}`,
            conversationType: "channel",
            serviceUrl,
          });

          const isFromBot =
            msg.from?.application?.id === this.deps.botId ||
            msg.from?.user?.id === this.deps.botId;

          threads.push({
            id: threadId,
            rootMessage: new Message({
              id: msg.id as string,
              threadId,
              isMention: this.mentionsBot(msg),
              text: this.extractTextFromGraphMessage(msg),
              formatted: this.deps.formatConverter.parseIncoming(
                this.extractTextFromGraphMessage(msg)
              ).formatted,
              raw: msg,
              author: {
                userId:
                  msg.from?.user?.id || msg.from?.application?.id || "unknown",
                userName:
                  msg.from?.user?.displayName ||
                  msg.from?.application?.displayName ||
                  "unknown",
                fullName:
                  msg.from?.user?.displayName ||
                  msg.from?.application?.displayName ||
                  "unknown",
                isBot: !!msg.from?.application,
                isMe: isFromBot,
              },
              metadata: {
                dateSent: msg.createdDateTime
                  ? new Date(msg.createdDateTime)
                  : new Date(),
                edited: !!msg.lastEditedDateTime,
              },
              attachments: this.extractAttachmentsFromGraphMessage(
                msg,
                graphContext
              ),
            }),
            lastReplyAt: msg.lastModifiedDateTime
              ? new Date(msg.lastModifiedDateTime)
              : undefined,
          });
        }
      } else {
        const chatId = this.chatIdFromContext(graphContext, baseConversationId);
        const response = await this.deps.graph.call(chats.messages.list, {
          "chat-id": chatId,
          $top: limit,
          $orderby: ["createdDateTime desc"],
        });
        const messages = response.value || [];
        const threadConversationType =
          conversationType ??
          (graphContext?.type === "dm" ? "personal" : undefined);

        for (const msg of messages) {
          if (!msg.id) {
            continue;
          }
          const threadId = encodeThreadId({
            conversationId: `${baseConversationId};messageid=${msg.id}`,
            conversationType: threadConversationType,
            serviceUrl,
          });

          const isFromBot =
            msg.from?.application?.id === this.deps.botId ||
            msg.from?.user?.id === this.deps.botId;

          threads.push({
            id: threadId,
            rootMessage: new Message({
              id: msg.id as string,
              threadId,
              isMention: this.mentionsBot(msg),
              text: this.extractTextFromGraphMessage(msg),
              formatted: this.deps.formatConverter.parseIncoming(
                this.extractTextFromGraphMessage(msg)
              ).formatted,
              raw: msg,
              author: {
                userId:
                  msg.from?.user?.id || msg.from?.application?.id || "unknown",
                userName:
                  msg.from?.user?.displayName ||
                  msg.from?.application?.displayName ||
                  "unknown",
                fullName:
                  msg.from?.user?.displayName ||
                  msg.from?.application?.displayName ||
                  "unknown",
                isBot: !!msg.from?.application,
                isMe: isFromBot,
              },
              metadata: {
                dateSent: msg.createdDateTime
                  ? new Date(msg.createdDateTime)
                  : new Date(),
                edited: !!msg.lastEditedDateTime,
              },
              attachments: this.extractAttachmentsFromGraphMessage(msg, {
                chatId,
              }),
            }),
          });
        }
      }

      this.deps.logger.debug("Teams Graph API: listThreads result", {
        threadCount: threads.length,
      });

      return { threads, nextCursor };
    } catch (error) {
      this.deps.logger.error("Teams Graph API: listThreads error", { error });
      throw error;
    }
  }

  private async fetchChannelThreadMessages(
    context: TeamsChannelContext,
    threadMessageId: string,
    threadId: string,
    options: FetchOptions
  ): Promise<FetchResult<unknown>> {
    const limit = options.limit || 50;
    const cursor = options.cursor;
    const direction = options.direction ?? "backward";

    this.deps.logger.debug(
      "Teams Graph API: fetching channel thread messages",
      {
        teamId: context.teamId,
        channelId: context.channelId,
        threadMessageId,
        limit,
        cursor,
        direction,
      }
    );

    const channelMsgParams = {
      "team-id": context.teamId,
      "channel-id": context.channelId,
      "chatMessage-id": threadMessageId,
    };

    const [parentMessage, allReplies] = await Promise.all([
      this.deps.graph
        .call(teams.channels.messages.get, channelMsgParams)
        .catch((err: unknown): GraphMessage | null => {
          this.deps.logger.warn("Failed to fetch parent message", {
            threadMessageId,
            err,
          });
          return null;
        }),
      this.fetchChannelReplies(
        channelMsgParams,
        direction === "backward" && options.singleNativePage
      ),
    ]);
    if (allReplies === null) {
      return { messages: [] };
    }
    const allMessages = parentMessage
      ? [parentMessage, ...allReplies]
      : allReplies;
    return this.pageChannelMessages(allMessages, threadId, options, context);
  }

  private channelMessagePosition(msg: GraphMessage): {
    timestamp: number;
    id: string;
  } {
    return {
      timestamp: Date.parse(msg.createdDateTime ?? "") || 0,
      id: msg.id ?? "",
    };
  }

  private compareChannelMessagePositions(
    left: { timestamp: number; id: string },
    right: { timestamp: number; id?: string }
  ): number {
    const timestampDifference = left.timestamp - right.timestamp;
    if (timestampDifference || right.id === undefined) {
      return timestampDifference;
    }
    if (left.id === right.id) {
      return 0;
    }
    return left.id < right.id ? -1 : 1;
  }

  private parseChannelHistoryCursor(cursor: string): {
    timestamp: number;
    id?: string;
  } {
    if (!cursor.startsWith("teams-channel-history:")) {
      const timestamp = Date.parse(cursor);
      if (Number.isFinite(timestamp)) {
        return { timestamp };
      }
      throw new ValidationError("teams", "Invalid channel history cursor");
    }
    try {
      const value: unknown = JSON.parse(
        Buffer.from(
          cursor.slice("teams-channel-history:".length),
          "base64url"
        ).toString("utf8")
      );
      if (
        typeof value === "object" &&
        value !== null &&
        "timestamp" in value &&
        typeof value.timestamp === "number" &&
        Number.isFinite(value.timestamp) &&
        "id" in value &&
        typeof value.id === "string" &&
        value.id.length > 0
      ) {
        return { timestamp: value.timestamp, id: value.id };
      }
    } catch {
      // Fall through to the adapter's cursor error.
    }
    throw new ValidationError("teams", "Invalid channel history cursor");
  }

  private pageChannelMessages(
    graphMessages: GraphMessage[],
    channelId: string,
    options: FetchOptions,
    context: TeamsChannelContext
  ): FetchResult<unknown> {
    const direction = options.direction ?? "backward";
    const limit = options.limit || 50;
    const boundary = options.cursor
      ? this.parseChannelHistoryCursor(options.cursor)
      : undefined;
    const sorted = graphMessages
      .filter((msg) => !!msg.id)
      .map((msg) => ({ msg, position: this.channelMessagePosition(msg) }))
      .sort((left, right) =>
        this.compareChannelMessagePositions(left.position, right.position)
      );
    const remaining = boundary
      ? sorted.filter(({ position }) => {
          const comparison = this.compareChannelMessagePositions(
            position,
            boundary
          );
          return direction === "forward" ? comparison > 0 : comparison < 0;
        })
      : sorted;
    const page =
      direction === "forward"
        ? remaining.slice(0, limit)
        : remaining.slice(-limit);
    const edge = direction === "forward" ? page.at(-1) : page[0];
    const nextCursor =
      remaining.length > limit && edge
        ? `teams-channel-history:${Buffer.from(JSON.stringify(edge.position)).toString("base64url")}`
        : undefined;
    return {
      messages: this.mapGraphMessages(
        page.map(({ msg }) => msg),
        channelId,
        context
      ),
      nextCursor,
    };
  }

  private async fetchAllChannelRoots(
    context: TeamsChannelContext
  ): Promise<GraphMessage[]> {
    let page: GraphMessagePage = await this.deps.graph.call(
      teams.channels.messages.list,
      {
        "team-id": context.teamId,
        "channel-id": context.channelId,
        $top: 50,
      }
    );
    const messages = [...(page.value ?? [])];
    while (page["@odata.nextLink"]) {
      page = await this.graphGetNextLink<GraphMessagePage>(
        page["@odata.nextLink"]
      );
      messages.push(...(page.value ?? []));
    }
    return messages;
  }

  private async fetchChannelRootContinuation(
    cursor: string,
    context: TeamsChannelContext
  ): Promise<GraphMessagePage> {
    let url: URL;
    let pathname: string;
    try {
      url = new URL(cursor);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new ValidationError(
        "teams",
        "Invalid channel thread continuation cursor"
      );
    }
    const expectedPath = `/v1.0/teams/${context.teamId}/channels/${context.channelId}/messages`;
    if (
      url.protocol !== "https:" ||
      !TRUSTED_GRAPH_HOSTS.has(url.hostname.toLowerCase()) ||
      url.username ||
      url.password ||
      url.port ||
      pathname.toLowerCase() !== expectedPath.toLowerCase()
    ) {
      throw new ValidationError(
        "teams",
        "Invalid channel thread continuation cursor"
      );
    }
    return this.graphGetNextLink<GraphMessagePage>(cursor);
  }

  private async fetchChannelReplies(
    params: {
      "team-id": string;
      "channel-id": string;
      "chatMessage-id": string;
    },
    singleNativePage = false
  ): Promise<GraphMessage[] | null> {
    const firstPage = await this.deps.graph.call(
      teams.channels.messages.replies.list,
      { ...params, $top: 50 }
    );
    // A partial reply list can't establish creation order across pages. Omit
    // the entire thread, including its parent, rather than report stale history.
    if (singleNativePage && firstPage["@odata.nextLink"]) {
      return null;
    }
    const allReplies = [...(firstPage.value ?? [])];

    let nextLink = firstPage["@odata.nextLink"] ?? undefined;
    while (nextLink) {
      const page = await this.graphGetNextLink<typeof firstPage>(nextLink);
      allReplies.push(...(page.value || []));
      nextLink = page["@odata.nextLink"] ?? undefined;
    }

    return allReplies;
  }

  /**
   * Follow a Graph API @odata.nextLink URL for pagination.
   * Uses the graph client's HTTP client directly to avoid URL re-encoding issues.
   */
  private async graphGetNextLink<T>(nextLinkUrl: string): Promise<T> {
    const res = await this.deps.graph.http.get<T>(nextLinkUrl);
    return res.data;
  }

  /**
   * Resolve a SharePoint or OneDrive file URL from a Graph `reference`
   * attachment to a short-lived, pre-authenticated download URL.
   */
  async resolveFileDownloadUrl(fileUrl: string): Promise<string> {
    const shareId = `u!${Buffer.from(fileUrl).toString("base64url")}`;
    const item = (await this.deps.graph.call(shares.driveItem.get, {
      "sharedDriveItem-id": shareId,
    })) as Record<string, unknown>;
    const downloadUrl = item["@microsoft.graph.downloadUrl"];
    if (typeof downloadUrl !== "string" || !downloadUrl) {
      throw new Error(
        "Microsoft Graph did not return a download URL for the shared file"
      );
    }
    return downloadUrl;
  }

  extractTextFromGraphMessage(msg: GraphMessage): string {
    if (msg.body?.contentType === "text") {
      return msg.body.content || "";
    }

    let text = "";
    if (msg.body?.content) {
      let stripped = "";
      let inTag = false;
      for (const ch of msg.body.content) {
        if (ch === "<") {
          inTag = true;
        } else if (ch === ">") {
          inTag = false;
        } else if (!inTag) {
          stripped += ch;
        }
      }
      text = stripped.trim();
    }

    if (!text && msg.attachments?.length) {
      for (const att of msg.attachments) {
        if (att.contentType === "application/vnd.microsoft.card.adaptive") {
          try {
            const card = JSON.parse(att.content || "{}");
            const title = this.extractCardTitle(card);
            if (title) {
              return title;
            }
            return "[Card]";
          } catch {
            return "[Card]";
          }
        }
      }
    }

    return text;
  }

  extractCardTitle(card: unknown): string | null {
    if (!card || typeof card !== "object") {
      return null;
    }

    const cardObj = card as Record<string, unknown>;

    if (Array.isArray(cardObj.body)) {
      for (const element of cardObj.body) {
        if (
          element &&
          typeof element === "object" &&
          (element as Record<string, unknown>).type === "TextBlock"
        ) {
          const textBlock = element as Record<string, unknown>;
          if (
            textBlock.weight === "bolder" ||
            textBlock.size === "large" ||
            textBlock.size === "extraLarge"
          ) {
            const text = textBlock.text;
            if (typeof text === "string") {
              return text;
            }
          }
        }
      }
      for (const element of cardObj.body) {
        if (
          element &&
          typeof element === "object" &&
          (element as Record<string, unknown>).type === "TextBlock"
        ) {
          const text = (element as Record<string, unknown>).text;
          if (typeof text === "string") {
            return text;
          }
        }
      }
    }

    return null;
  }

  private extractAttachmentsFromGraphMessage(
    msg: GraphMessage,
    conversation: GraphConversation
  ): Attachment[] {
    const attachments = (msg.attachments ?? []).map(
      (att: {
        contentType?: string | null;
        contentUrl?: string | null;
        name?: string | null;
      }) => createTeamsGraphAttachment(att, this.deps.attachmentFetchers)
    );
    if (msg.body?.contentType !== "html" || !msg.body.content) {
      return attachments;
    }
    // An <img> may point at any conversation; the token must only read this message's images.
    const owner = (
      "chatId" in conversation
        ? `chats/${conversation.chatId}/messages/${msg.id}`
        : `teams/${conversation.teamId}/channels/${conversation.channelId}/messages/${msg.replyToId ? `${msg.replyToId}/replies/` : ""}${msg.id}`
    ).toLowerCase();
    const images = extractImgSrcs(msg.body.content)
      .filter((src) => graphHostedContentOwner(src) === owner)
      .map((url) =>
        createTeamsGraphInlineImage(url, this.deps.attachmentFetchers)
      );
    return [...attachments, ...images];
  }

  private mentionsBot({ mentions }: GraphMessage): boolean | undefined {
    const botId = this.deps.botId.toLowerCase();
    if (!botId && mentions?.length) {
      return;
    }
    // A missing collection is unknown. An empty collection rules out a mention.
    return mentions?.some(({ mentioned }) => {
      const id = (
        mentioned?.application?.id ?? mentioned?.user?.id
      )?.toLowerCase();
      return id === botId || id === `28:${botId}`;
    });
  }

  private mapGraphMessages(
    graphMessages: GraphMessage[],
    threadId: string,
    conversation: GraphConversation
  ): Message<unknown>[] {
    return graphMessages
      .filter((msg) => msg.id)
      .map((msg) => {
        const isFromBot =
          msg.from?.application?.id === this.deps.botId ||
          msg.from?.user?.id === this.deps.botId;

        return new Message({
          id: msg.id as string,
          threadId,
          isMention: this.mentionsBot(msg),
          text: this.extractTextFromGraphMessage(msg),
          formatted: this.deps.formatConverter.parseIncoming(
            this.extractTextFromGraphMessage(msg)
          ).formatted,
          raw: msg,
          author: {
            userId:
              msg.from?.user?.id || msg.from?.application?.id || "unknown",
            userName:
              msg.from?.user?.displayName ||
              msg.from?.application?.displayName ||
              "unknown",
            fullName:
              msg.from?.user?.displayName ||
              msg.from?.application?.displayName ||
              "unknown",
            isBot: !!msg.from?.application,
            isMe: isFromBot,
          },
          metadata: {
            dateSent: msg.createdDateTime
              ? new Date(msg.createdDateTime)
              : new Date(),
            edited: !!msg.lastEditedDateTime,
          },
          attachments: this.extractAttachmentsFromGraphMessage(
            msg,
            conversation
          ),
        });
      });
  }
}
