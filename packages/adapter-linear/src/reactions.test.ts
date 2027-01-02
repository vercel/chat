import { createHmac } from "node:crypto";
import { createMockLogger, createMockState } from "@chat-adapter/tests";
import { Chat, emoji, type ReactionEvent, type WebhookOptions } from "chat";
import { createChatTools } from "chat/ai";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import reactionCreate from "../fixtures/reaction-create.json";
import reactionRemove from "../fixtures/reaction-remove.json";
import { createLinearAdapter, type LinearAdapterConfig } from "./index";

const SECRET = "webhook-secret";
const ISSUE = "linear:issue-1";
const THREAD = `${ISSUE}:c:root`;
const SESSION = `${ISSUE}:s:session-1`;
const OPERATION_PATTERN = /(?:query|mutation) (\w+)/;
const DATE = "2026-04-01T12:00:00.000Z";

interface Variables {
  id: string;
  input: Record<string, string>;
}
interface StoredComment {
  agentSession?: { id: string };
  body: string;
  createdAt: string;
  id: string;
  issueId?: string;
  parentId?: string;
  reactions: { emoji: string; id: string; user: { id: string } }[];
  updatedAt: string;
  user: { id: string };
}
type Reply = (run: () => unknown) => unknown;

class GraphQLFailure extends Error {
  readonly type: string;
  constructor(message: string, type = "invalid input") {
    super(message);
    this.type = type;
  }
}

/** Linear's API, backed by a few comments and agent sessions. */
function createLinear() {
  const comments = new Map<string, StoredComment>();
  const comment = (id: string, fields: Partial<StoredComment> = {}) => {
    comments.set(id, {
      id,
      body: `Text of ${id}`,
      issueId: "issue-1",
      user: { id: "bob" },
      reactions: [],
      createdAt: DATE,
      updatedAt: DATE,
      ...fields,
    });
  };
  comment("root");
  comment("reply", { parentId: "root" });
  comment("session-root", { agentSession: { id: "session-1" } });
  comment("session-reply", { parentId: "session-root" });
  comment("other-root", { agentSession: { id: "session-2" } });
  comment("other-reply", { parentId: "other-root" });
  comment("linked", { agentSession: { id: "session-activities" } });
  comment("hidden-root", { agentSession: { id: "session-hidden" } });
  comment("project-comment", { issueId: undefined });

  const session = (id: string, appUserId: string, commentId?: string) => ({
    id,
    appUser: { id: appUserId },
    comment: commentId ? { id: commentId } : null,
    issue: { id: "issue-1" },
    externalLinks: [],
  });
  const sessions = [
    session("session-1", "bot", "session-root"),
    session("session-2", "other-bot", "other-root"),
    session("session-activities", "bot"),
  ];
  const viewers: Record<string, string> = {
    "api-key": "bot",
    "Bearer token-1": "bot-1",
    "Bearer token-2": "bot-2",
  };
  const requests: string[] = [];
  const writes: [operation: string, variables: unknown, viewer: string][] = [];
  const replies: [operation: string, reply: Reply][] = [];
  let created = 0;
  const newId = () => {
    created += 1;
    return `new-${created}`;
  };

  const found = <T>(value: T | undefined, type: string): T => {
    if (!value) {
      throw new GraphQLFailure(`Entity not found: ${type}`);
    }
    return value;
  };
  const resolve = (name: string, { id, input }: Variables, viewer: string) => {
    switch (name) {
      case "LinearAdapterViewerOrganization":
        return {
          viewer: {
            id: viewer,
            displayName: viewer,
            organization: { id: "org-1" },
          },
        };
      case "comment":
        return { comment: found(comments.get(id), "Comment") };
      case "agentSession":
        return {
          agentSession: found(
            sessions.find((item) => item.id === id),
            "AgentSession"
          ),
        };
      case "user":
        return { user: { id, name: id, displayName: id } };
      case "createComment": {
        const commentId = newId();
        comment(commentId, { ...input, user: { id: viewer } });
        return { commentCreate: { success: true, comment: { id: commentId } } };
      }
      case "createReaction": {
        const { reactions } = found(comments.get(input.commentId), "Comment");
        const existing = reactions.find(
          (item) => item.user.id === viewer && item.emoji === input.emoji
        );
        if (existing) {
          throw new GraphQLFailure(
            `Entity Reaction with id ${existing.id} already exists.`
          );
        }
        const reaction = {
          id: newId(),
          emoji: input.emoji,
          user: { id: viewer },
        };
        reactions.push(reaction);
        return { reactionCreate: { success: true, reaction } };
      }
      case "deleteReaction": {
        for (const { reactions } of comments.values()) {
          const index = reactions.findIndex((item) => item.id === id);
          if (index >= 0) {
            reactions.splice(index, 1);
            return { reactionDelete: { success: true } };
          }
        }
        throw new GraphQLFailure("Could not find referenced Reaction.");
      }
      default:
        throw new Error(`Unexpected GraphQL operation: ${name}`);
    }
  };

  const fetch = async (_url: unknown, init?: RequestInit) => {
    const { query, variables = {} } = JSON.parse(String(init?.body));
    const name = OPERATION_PATTERN.exec(query)?.[1] ?? "";
    const viewer =
      viewers[new Headers(init?.headers).get("authorization") ?? ""];
    if (!viewer) {
      throw new Error("Unexpected credentials");
    }
    requests.push(name);
    if (query.trimStart().startsWith("mutation")) {
      writes.push([name, variables.input ?? variables.id, viewer]);
    }
    const run = () => resolve(name, variables, viewer);
    const index = replies.findIndex(([operation]) => operation === name);
    const [reply] = index < 0 ? [] : replies.splice(index, 1);
    try {
      return Response.json({ data: reply ? reply[1](run) : run() });
    } catch (error) {
      if (!(error instanceof GraphQLFailure)) {
        throw error;
      }
      const { message, type } = error;
      return Response.json({
        data: null,
        errors: [{ message, extensions: { type, userError: true } }],
      });
    }
  };
  return {
    comment,
    comments,
    fetch,
    reactions: (id: string) =>
      comments.get(id)?.reactions.map((item) => [item.user.id, item.emoji]),
    /** Answer the next request for an operation differently. */
    replyOnce: (operation: string, reply: Reply) => {
      replies.push([operation, reply]);
    },
    requests,
    writes,
  };
}

let linear: ReturnType<typeof createLinear>;
beforeEach(() => {
  linear = createLinear();
  vi.stubGlobal("fetch", linear.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function createBot(
  config: Partial<LinearAdapterConfig> = {},
  state = createMockState()
) {
  const logger = createMockLogger();
  const adapter = createLinearAdapter({
    ...("clientId" in config ? {} : { apiKey: "api-key" }),
    webhookSecret: SECRET,
    apiUrl: "https://api.linear.test/graphql",
    logger,
    mode: "comments",
    ...config,
  } as LinearAdapterConfig);
  const chat = new Chat({
    adapters: { linear: adapter },
    logger,
    state,
    userName: "bot",
  });
  await chat.initialize();
  onTestFinished(() => chat.shutdown());
  linear.requests.length = 0;
  const handler = vi.fn<(event: ReactionEvent) => Promise<void> | void>();
  const send = async (payload: object, options?: WebhookOptions) => {
    const body = JSON.stringify({ ...payload, webhookTimestamp: Date.now() });
    const headers = new Headers();
    if (!("webhookVerifier" in config)) {
      const signature = createHmac("sha256", SECRET).update(body).digest("hex");
      headers.set("linear-signature", signature);
    }
    const { status } = await chat.webhooks.linear(
      new Request("https://example.com/webhook", {
        method: "POST",
        headers,
        body,
      }),
      options
    );
    return status;
  };
  return { adapter, chat, handler, logger, send };
}

/** A bot whose `handler` receives every reaction. */
async function createListener(...args: Parameters<typeof createBot>) {
  const bot = await createBot(...args);
  bot.chat.onReaction(bot.handler);
  return bot;
}

const reaction = (data: Record<string, unknown>) => ({
  ...reactionCreate,
  data: { ...reactionCreate.data, ...data },
});

describe("the bot's reactions", () => {
  it("removes only its own matching reaction after a restart", async () => {
    linear.comments
      .get("reply")
      ?.reactions.push(
        { id: "r-alice", emoji: "+1", user: { id: "alice" } },
        { id: "r-carol", emoji: "+1", user: { id: "carol" } }
      );
    const first = await createBot();
    await first.adapter.addReaction(THREAD, "reply", "fire");
    await first.adapter.addReaction(THREAD, "reply", "thumbs_up");
    const id = linear.comments.get("reply")?.reactions.at(-1)?.id;
    linear.writes.length = 0;

    const { adapter } = await createBot();
    await adapter.removeReaction(THREAD, "reply", emoji.thumbs_up);
    await adapter.removeReaction(THREAD, "reply", emoji.thumbs_up);

    expect(linear.writes).toEqual([["deleteReaction", id, "bot"]]);
    expect(linear.reactions("reply")).toEqual([
      ["alice", "+1"],
      ["carol", "+1"],
      ["bot", "fire"],
    ]);
  });

  it("succeeds when the reaction is already there", async () => {
    const { adapter } = await createBot();
    await adapter.addReaction(THREAD, "reply", "👍");
    await adapter.addReaction(THREAD, "reply", "thumbs_up");
    const write = [
      "createReaction",
      { commentId: "reply", emoji: "+1" },
      "bot",
    ];
    expect(linear.writes).toEqual([write, write]);
    expect(linear.reactions("reply")).toEqual([["bot", "+1"]]);
  });

  it("accepts a repeated add that Linear stores under an unknown name", async () => {
    const { adapter } = await createBot();
    linear.replyOnce("createReaction", () => {
      throw new GraphQLFailure("Entity Reaction with id r already exists.");
    });
    await adapter.addReaction(THREAD, "reply", "🦩");
    expect(linear.writes).toEqual([
      ["createReaction", { commentId: "reply", emoji: "🦩" }, "bot"],
    ]);
  });

  it("succeeds when two workers remove the same reaction", async () => {
    const { adapter } = await createBot();
    await adapter.addReaction(THREAD, "reply", "fire");
    linear.replyOnce("deleteReaction", (run) => {
      run();
      return run();
    });
    await adapter.removeReaction(THREAD, "reply", "fire");
    expect(linear.reactions("reply")).toEqual([]);
  });

  it.each([
    ["🦩", "flamingo"],
    ["poop", "hankey"],
    [":poop:", "hankey"],
  ])("won't report %s as removed when Linear stores it as %s", async (input, stored) => {
    const { adapter } = await createBot();
    await adapter.addReaction(THREAD, "reply", stored);
    await expect(
      adapter.removeReaction(THREAD, "reply", input)
    ).rejects.toThrow("to one of the bot's reactions");
    expect(linear.reactions("reply")).toEqual([["bot", stored]]);

    await adapter.removeReaction(THREAD, "reply", `:${stored}:`);
    await adapter.removeReaction(THREAD, "reply", input);
    expect(linear.reactions("reply")).toEqual([]);
  });

  it("refreshes an expired token before every operation", async () => {
    let tokens = 0;
    vi.stubGlobal("fetch", (url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith("/oauth/token")) {
        return linear.fetch(url, init);
      }
      tokens += 1;
      return Response.json({ access_token: "token-1", expires_in: -1 });
    });
    const { adapter, send } = await createListener({
      apiKey: undefined,
      clientCredentials: { clientId: "client", clientSecret: "secret" },
    } as Partial<LinearAdapterConfig>);
    for (const run of [
      () => adapter.addReaction(THREAD, "reply", "fire"),
      () => adapter.removeReaction(THREAD, "reply", "fire"),
      () => send(reactionCreate),
    ]) {
      const before = tokens;
      await run();
      expect(tokens).toBe(before + 1);
    }
  });
});

describe.each([
  {
    operation: "addReaction",
    mutation: "createReaction",
    input: (commentId: string) => ({ commentId, emoji: "+1" }),
    refused: {
      reactionCreate: { success: false, reaction: { id: "r", emoji: "+1" } },
    },
    before: [],
    after: [["bot", "+1"]],
  },
  {
    operation: "removeReaction",
    mutation: "deleteReaction",
    input: () => "r-bot",
    refused: { reactionDelete: { success: false } },
    before: [["bot", "+1"]],
    after: [],
  },
] as const)("$operation", ({
  operation,
  mutation,
  input,
  refused,
  before,
  after,
}) => {
  const seed = (id: string) => {
    if (operation === "removeReaction") {
      linear.comments
        .get(id)
        ?.reactions.push({ id: "r-bot", emoji: "+1", user: { id: "bot" } });
    }
  };
  const timeout = () => {
    throw new Error("Timed out");
  };

  it.each<[string, Reply, string]>([
    ["reports no success", () => refused, "Linear reaction"],
    [
      "denies permission",
      () => {
        throw new GraphQLFailure("Missing scope", "forbidden");
      },
      "Missing scope",
    ],
    [
      "rejects the input",
      () => {
        throw new GraphQLFailure("Invalid emoji");
      },
      "Invalid emoji",
    ],
    ["times out", timeout, "Timed out"],
  ])("rejects, also through the AI tool, when Linear %s", async (_, reply, message) => {
    seed("reply");
    const { adapter, chat } = await createBot();
    const tools = createChatTools({ chat, requireApproval: false });
    linear.replyOnce(mutation, reply);
    await expect(
      adapter[operation](THREAD, "reply", "thumbs_up")
    ).rejects.toThrow(message);
    linear.replyOnce(mutation, reply);
    await expect(
      tools[operation]?.execute?.(
        { threadId: THREAD, messageId: "reply", emoji: "thumbs_up" },
        { toolCallId: "call", messages: [], context: {} }
      )
    ).rejects.toThrow(message);
    expect(linear.writes).toHaveLength(2);
    expect(linear.reactions("reply")).toEqual(before);
  });

  it("succeeds on retry after a timed-out write took effect", async () => {
    seed("reply");
    const { adapter } = await createBot();
    linear.replyOnce(mutation, (run) => {
      run();
      return timeout();
    });
    await expect(
      adapter[operation](THREAD, "reply", "thumbs_up")
    ).rejects.toThrow("Timed out");
    await adapter[operation](THREAD, "reply", "thumbs_up");
    expect(linear.reactions("reply")).toEqual(after);
  });

  it.each([
    ["another issue", "linear:issue-2", "reply"],
    ["a sibling thread", `${ISSUE}:c:other-root`, "reply"],
    ["another session", SESSION, "other-reply"],
    ["no session", SESSION, "reply"],
    [
      "no session, when this one has no comment",
      `${ISSUE}:s:session-activities`,
      "reply",
    ],
    ["an activity", SESSION, "activity-1"],
  ])("rejects a message from %s before writing", async (_, threadId, id) => {
    seed(id);
    const { adapter } = await createBot();
    await expect(adapter[operation](threadId, id, "thumbs_up")).rejects.toThrow(
      "Comment does not belong to this"
    );
    expect(linear.writes).toEqual([]);
  });

  it.each([
    [SESSION, "session-root"],
    [SESSION, "session-reply"],
    [`${ISSUE}:c:session-root:s:session-1`, "session-root"],
    [`${ISSUE}:c:session-root:s:session-1`, "session-reply"],
    [`${ISSUE}:s:session-activities`, "linked"],
  ])("works in %s on %s", async (threadId, id) => {
    seed(id);
    const { adapter } = await createBot({ mode: "agent-sessions" });
    await adapter[operation](threadId, id, "thumbs_up");
    expect(linear.writes).toEqual([[mutation, input(id), "bot"]]);
    expect(linear.reactions(id)).toEqual(after);
  });
});

describe("reaction events", () => {
  it.each<[string, Partial<LinearAdapterConfig>]>([
    ["signed", {}],
    ["custom-verified", { webhookVerifier: () => true }],
  ])("delivers add, remove and re-add from %s webhooks", async (_, config) => {
    const { adapter, handler, send } = await createListener(config);
    handler.mockImplementationOnce(async ({ thread }) => {
      await thread.post("Thanks");
    });
    const payloads = [
      reactionCreate,
      reactionRemove,
      reaction({ id: "reaction-2" }),
    ];
    const tasks: Promise<unknown>[] = [];
    for (const payload of payloads) {
      const waitUntil = (task: Promise<unknown>) => tasks.push(task);
      expect(await send(payload, { waitUntil })).toBe(200);
      expect(tasks).toHaveLength(payloads.indexOf(payload) + 1);
      await tasks.at(-1);
    }

    const events = handler.mock.calls.map(([event]) => event);
    expect(events.map(({ added }) => added)).toEqual([true, false, true]);
    for (const [index, event] of events.entries()) {
      expect(event).toMatchObject({
        messageId: "reply",
        threadId: THREAD,
        rawEmoji: "+1",
        user: {
          userId: "alice",
          userName: "alice",
          fullName: "Alice Example",
          email: "alice@example.com",
          isBot: false,
          isMe: false,
        },
        message: {
          id: "reply",
          text: "Text of reply",
          threadId: THREAD,
          author: { userId: "bob" },
        },
        raw: payloads[index],
      });
      expect(event.emoji).toBe(emoji.thumbs_up);
      expect(event.adapter).toBe(adapter);
    }
    expect(linear.writes).toEqual([
      [
        "createComment",
        { issueId: "issue-1", parentId: "root", body: "Thanks" },
        "bot",
      ],
    ]);
  });

  it.each([
    ["+1", ["all", "value", "name", "raw"]],
    ["👍", ["all", "value", "name"]],
    ["blush", ["all", "smile"]],
  ])("runs the matching filters for %s", async (name, expected) => {
    const { chat, send } = await createBot();
    const ran: string[] = [];
    chat.onReaction(() => {
      ran.push("all");
    });
    for (const [label, filter] of [
      ["value", emoji.thumbs_up],
      ["name", "thumbs_up"],
      ["raw", "+1"],
      ["smile", emoji.smile],
    ] as const) {
      chat.onReaction([filter], () => {
        ran.push(label);
      });
    }
    await send(reaction({ emoji: name }));
    expect(ran).toEqual(expected);
  });

  it("ignores the bot's reaction but not a person's on the bot's comment", async () => {
    linear.comment("bot-comment", { user: { id: "bot" } });
    const { handler, send } = await createListener();
    const commentId = "bot-comment";
    await send(reaction({ id: "own", commentId, userId: "bot" }));
    expect(handler).not.toHaveBeenCalled();
    expect(linear.requests).toEqual([]);

    await send(reaction({ commentId }));
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        messageId: "bot-comment",
        threadId: `${ISSUE}:c:bot-comment`,
        message: expect.objectContaining({
          author: expect.objectContaining({ userId: "bot", isMe: true }),
        }),
        user: expect.objectContaining({ userId: "alice", isMe: false }),
      })
    );
  });

  it.each([
    [{}, 1],
    [{ deduplicate: false }, 3],
  ])("with options %j runs the handler %i time(s) for three deliveries", async (options, calls) => {
    const state = createMockState();
    const first = await createBot({}, state);
    const second = await createBot({}, state);
    const handler = vi.fn();
    first.chat.onReaction(handler);
    second.chat.onReaction(handler);
    await Promise.all([
      first.send(reactionCreate, options),
      second.send(reactionCreate, options),
    ]);
    await first.send(reactionCreate, options);
    expect(handler).toHaveBeenCalledTimes(calls);
  });

  it.each([
    "comment",
    "agentSession",
  ])("returns 500 when the %s lookup fails, then accepts the retry", async (operation) => {
    const { handler, send } = await createListener({ mode: "agent-sessions" });
    const payload = reaction({ commentId: "session-root" });
    linear.replyOnce(operation, () => {
      throw new GraphQLFailure("Rate limit exceeded", "ratelimited");
    });
    expect(await send(payload)).toBe(500);
    expect(handler).not.toHaveBeenCalled();
    expect(await send(payload)).toBe(200);
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: "session-root", threadId: SESSION })
    );
  });

  it.each([
    ["a deleted comment", { commentId: "deleted" }],
    ["a comment outside an issue", { commentId: "project-comment" }],
    [
      "an issue",
      { commentId: undefined, comment: undefined, issueId: "issue-1" },
    ],
  ])("accepts but ignores a reaction on %s", async (_, target) => {
    const { handler, send } = await createListener();
    expect(await send(reaction(target))).toBe(200);
    expect(handler).not.toHaveBeenCalled();
    expect(await send(reactionCreate)).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([
    ["agent-sessions", "session-root", SESSION],
    ["agent-sessions", "session-reply", SESSION],
    ["agent-sessions", "reply", THREAD],
    ["agent-sessions", "other-reply", `${ISSUE}:c:other-root`],
    ["agent-sessions", "hidden-root", `${ISSUE}:c:hidden-root`],
    ["comments", "session-reply", `${ISSUE}:c:session-root`],
  ] as const)("in %s mode routes %s to %s", async (mode, commentId, threadId) => {
    const { handler, send } = await createListener({ mode });
    await send(reaction({ commentId }));
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0]).toMatchObject({
      messageId: commentId,
      threadId,
      message: { id: commentId, threadId },
    });
  });

  it.each([
    ["before", "with", true],
    ["after", "without", false],
  ])("responds %s the handler finishes %s waitUntil", async (_, __, background) => {
    const { handler, send } = await createListener();
    let finish!: () => void;
    handler.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const order: string[] = [];
    const tasks: Promise<unknown>[] = [];
    const response = send(
      reactionCreate,
      background ? { waitUntil: (task) => tasks.push(task) } : undefined
    ).then((status) => order.push(`responded ${status}`));
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 10));
    order.push("finished");
    finish();
    await Promise.all([response, ...tasks]);
    expect(tasks).toHaveLength(background ? 1 : 0);
    expect(order).toEqual(
      background ? ["responded 200", "finished"] : ["finished", "responded 200"]
    );
  });

  it.each([
    ["isSubscribed", true],
    ["isSubscribed", false],
    ["setIfNotExists", true],
    ["setIfNotExists", false],
  ] as const)("returns 500 when state.%s fails, then accepts the retry (waitUntil: %s)", async (method, background) => {
    const state = createMockState();
    const { handler, send } = await createListener({}, state);
    const tasks: Promise<unknown>[] = [];
    const options: WebhookOptions | undefined = background
      ? { waitUntil: (task) => tasks.push(task) }
      : undefined;
    vi.spyOn(state, method).mockRejectedValueOnce(new Error("State is down"));
    expect(await send(reactionCreate, options)).toBe(500);
    expect(handler).not.toHaveBeenCalled();
    expect(await send(reactionCreate, options)).toBe(200);
    expect(await send(reactionCreate, options)).toBe(200);
    await Promise.all(tasks);
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([
    ["with", true],
    ["without", false],
  ])("logs a handler error %s waitUntil and ignores a redelivery", async (_, background) => {
    const { handler, logger, send } = await createListener();
    const error = new Error("Handler failed");
    handler.mockRejectedValue(error);
    const tasks: Promise<unknown>[] = [];
    const options: WebhookOptions | undefined = background
      ? { waitUntil: (task) => tasks.push(task) }
      : undefined;
    expect(await send(reactionCreate, options)).toBe(200);
    expect(await send(reactionCreate, options)).toBe(200);
    await Promise.all(tasks);
    expect(tasks).toHaveLength(background ? 2 : 0);
    expect(handler).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "Reaction processing error",
      { error, emoji: emoji.thumbs_up, messageId: "reply" }
    );
  });

  it("ignores an unsupported action", async () => {
    const { handler, send } = await createListener();
    expect(await send({ ...reactionCreate, action: "update" })).toBe(200);
    expect(handler).not.toHaveBeenCalled();
  });

  it("delivers the event without a message when its author can't be read", async () => {
    const { handler, send } = await createListener();
    linear.replyOnce("user", () => {
      throw new GraphQLFailure("Missing scope", "forbidden");
    });
    await send(reactionCreate);
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: undefined,
        messageId: "reply",
        threadId: THREAD,
      })
    );
  });

  it.each([
    ["no user object", { user: undefined }, "alice"],
    [
      "only an external user",
      { user: undefined, userId: undefined, externalUserId: "external-1" },
      "external-1",
    ],
  ])("identifies the person with %s", async (_, data, id) => {
    const { handler, send } = await createListener();
    await send(reaction(data));
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].user).toEqual({
      userId: id,
      userName: id,
      fullName: id,
      email: undefined,
      isBot: false,
      isMe: false,
    });
  });

  it("keeps the bots of two installations apart", async () => {
    const { adapter, handler, send } = await createListener({
      clientId: "client",
      clientSecret: "client-secret",
    });
    const organizations = ["1", "2"];
    for (const id of organizations) {
      await adapter.setInstallation(`org-${id}`, {
        accessToken: `token-${id}`,
        botUserId: `bot-${id}`,
        expiresAt: null,
        organizationId: `org-${id}`,
      });
    }
    handler.mockImplementation(async ({ messageId, rawEmoji, threadId }) => {
      await adapter.addReaction(threadId, messageId, `:${rawEmoji}:`);
    });
    await Promise.all(
      organizations.flatMap((organization) =>
        organizations.map((bot) =>
          send({
            ...reaction({
              id: `${organization}-${bot}`,
              emoji: "cry",
              userId: `bot-${bot}`,
            }),
            organizationId: `org-${organization}`,
          })
        )
      )
    );
    expect(
      handler.mock.calls
        .map(([{ raw, user }]) => [
          (raw as { organizationId: string }).organizationId,
          user.userId,
        ])
        .sort()
    ).toEqual([
      ["org-1", "bot-2"],
      ["org-2", "bot-1"],
    ]);
    expect(linear.reactions("reply")?.sort()).toEqual([
      ["bot-1", "cry"],
      ["bot-2", "cry"],
    ]);
  });
});
