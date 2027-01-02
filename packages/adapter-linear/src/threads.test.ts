import { createHmac } from "node:crypto";
import { createMockState } from "@chat-adapter/tests";
import { Card, CardText, Chat, type ListThreadsOptions } from "chat";
import { createChatTools } from "chat/ai";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createLinearAdapter, type LinearAdapterConfig } from "./index";

const KEY = "ENG-123";
const ISSUE = "2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9";
const OTHER_ISSUE = "9b1f4a52-0d6c-4f0e-8a3e-5a7c1f2b3d4e";
const CHANNEL = `linear:${ISSUE}`;
const ANY_TEXT = /./;
const OPERATION = /(?:query|mutation) (\w+)/;
const BY_CREATION = /orderBy: createdAt/;
const FEED = "LinearAdapterIssueThreads";
const at = (time: string) => `2026-01-01T${time}:00.000Z`;
const thread = (root: string, issue = ISSUE) => `linear:${issue}:c:${root}`;
const roots = (page: { threads: { rootMessage: { id: string } }[] }) =>
  page.threads.map(({ rootMessage }) => rootMessage.id);

interface StoredComment {
  body: string;
  createdAt: string;
  editedAt?: string;
  id: string;
  issueId: string;
  parentId?: string;
  updatedAt: string;
  userId?: string;
}

interface Variables {
  after?: string;
  comments?: { createdAt: { lte: string } };
  filter: {
    id?: { in: string[] };
    or?: [{ id: { eq: string } }, unknown];
  };
  first: number;
  id: string;
  input: { body: string; issueId: string; parentId?: string };
  issueId: string;
}

const graphqlError = (message: string) =>
  Response.json({ errors: [{ message }] });

/** One Linear workspace, reached with its own token. */
class Workspace {
  before: Record<string, () => Response | undefined> = {};
  comments: StoredComment[] = [];
  readonly issues: Record<string, string>;
  readonly name: string;
  requests: { name: string; variables: Variables }[] = [];

  constructor(name = "new", issue = ISSUE) {
    this.name = name;
    this.issues = { [KEY]: issue, [issue]: issue };
  }

  add(id: string, createdAt: string, parentId?: string, issueId = ISSUE) {
    const comment: StoredComment = {
      body: `Body of ${id}`,
      createdAt,
      id,
      issueId,
      parentId,
      updatedAt: createdAt,
      userId: "human",
    };
    this.comments.push(comment);
    return comment;
  }

  named(name: string) {
    return this.requests
      .filter((request) => request.name === name)
      .map(({ variables }) => variables);
  }

  remove(id: string) {
    this.comments = this.comments.filter(
      (comment) => comment.id !== id && comment.parentId !== id
    );
  }

  respond(query: string, variables: Variables): Response {
    const name = OPERATION.exec(query)?.[1] ?? "";
    this.requests.push({ name, variables });
    const override = this.before[name]?.();
    if (override) {
      return override;
    }
    const data = this.resolve(name, query, variables);
    return typeof data === "string"
      ? graphqlError(data)
      : Response.json({ data });
  }

  private resolve(
    name: string,
    query: string,
    { after, comments, filter, first, id, input, issueId }: Variables
  ): Record<string, unknown> | string {
    switch (name) {
      case "LinearAdapterViewerOrganization":
        return {
          viewer: {
            id: "bot",
            displayName: "bot",
            organization: { id: "org" },
          },
        };
      case "externalUser":
        return {
          externalUser: {
            id,
            name: "Sam Lee",
            displayName: "sam",
            email: id === "slack-bot" ? null : "sam@example.com",
            avatarUrl: "https://example.com/sam.png",
          },
        };
      case "user":
        return { user: { id, name: "Human", displayName: "human" } };
      case "issue":
        return {
          issue: {
            id: this.issues[id],
            reactions: [],
            sharedAccess: { sharedWithUsers: [], disallowedIssueFields: [] },
          },
        };
      case "fileUpload":
        return {
          fileUpload: {
            success: true,
            uploadFile: {
              assetUrl: "https://uploads.linear.app/org/report",
              uploadUrl: "https://storage.test/report",
              headers: [],
            },
          },
        };
      case "createComment": {
        const issue = this.issues[input.issueId];
        const parent = this.comments.find(({ id }) => id === input.parentId);
        if (
          !issue ||
          (input.parentId &&
            (!parent || parent.parentId || parent.issueId !== issue))
        ) {
          return "Entity not found";
        }
        const created = this.add(
          `${this.name}-${this.comments.length + 1}`,
          new Date(Date.UTC(2026, 0, 2, 0, this.comments.length)).toISOString(),
          input.parentId,
          issue
        );
        Object.assign(created, { body: input.body, userId: undefined });
        return {
          commentCreate: { success: true, comment: { id: created.id } },
        };
      }
      case "updateComment": {
        const comment = this.comments.find((entry) => entry.id === id);
        if (!comment) {
          return "Entity not found: Comment";
        }
        comment.body = input.body;
        comment.editedAt = comment.updatedAt = "2026-01-03T00:00:00.000Z";
        return { commentUpdate: { success: true, comment: { id } } };
      }
      case "comment": {
        const comment = this.comments.find((entry) => entry.id === id);
        return comment
          ? { comment: this.node(comment) }
          : "Entity not found: Comment";
      }
      case "comments": {
        const root = filter.or?.[0].id.eq;
        const { nodes, pageInfo } = this.page(
          this.comments.filter((comment) =>
            root
              ? comment.id === root || comment.parentId === root
              : filter.id?.in.includes(comment.id)
          ),
          first,
          after
        );
        return {
          comments: {
            nodes: nodes.map((comment) => this.node(comment)),
            pageInfo,
          },
        };
      }
      case FEED: {
        const issue = this.issues[issueId];
        if (!issue) {
          return "Entity not found: Issue";
        }
        if (!BY_CREATION.test(query)) {
          throw new Error("Unexpected comment order");
        }
        if (after && !this.comments.some((comment) => comment.id === after)) {
          return "Entity not found: Comment";
        }
        const { nodes, pageInfo } = this.page(
          this.comments.filter(
            ({ createdAt, issueId: on }) =>
              on === issue && (!comments || createdAt <= comments.createdAt.lte)
          ),
          first,
          after
        );
        return {
          issue: {
            id: issue,
            comments: {
              nodes: nodes.map((comment) => ({
                id: comment.id,
                createdAt: comment.createdAt,
                parent: comment.parentId ? { id: comment.parentId } : null,
              })),
              pageInfo,
            },
          },
        };
      }
      default:
        throw new Error(`Unexpected Linear operation: ${name}`);
    }
  }

  private page(comments: StoredComment[], first: number, after?: string) {
    const sorted = [...comments].sort((a, b) =>
      `${a.createdAt}${a.id}` < `${b.createdAt}${b.id}` ? 1 : -1
    );
    const start = after ? sorted.findIndex(({ id }) => id === after) + 1 : 0;
    const nodes = sorted.slice(start, start + first);
    return {
      nodes,
      pageInfo: {
        endCursor: nodes.at(-1)?.id,
        hasNextPage: start + first < sorted.length,
        hasPreviousPage: start > 0,
      },
    };
  }

  private node({ userId, ...comment }: StoredComment) {
    return {
      ...comment,
      reactionData: [],
      reactions: [],
      url: `https://linear.app/comment/${comment.id}`,
      user: userId ? { id: userId } : null,
      botActor: userId ? null : { id: "bot", name: "bot", type: "app" },
    };
  }
}

let linear: Workspace;
let workspaces: Record<string, Workspace>;
let uploads: string[];

beforeEach(() => {
  linear = new Workspace();
  workspaces = { key: linear };
  uploads = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    if (init.method === "PUT") {
      uploads.push(String(input));
      return new Response();
    }
    const token = new Headers(init.headers).get("authorization") ?? "";
    const { query, variables = {} } = JSON.parse(String(init.body));
    return workspaces[token].respond(query, variables);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function start(
  options: {
    config?: Partial<LinearAdapterConfig>;
    placeholder?: string | null;
  } = {}
) {
  const adapter = createLinearAdapter({
    mode: "comments",
    webhookSecret: "secret",
    ...(options.config ?? { apiKey: "key" }),
  } as LinearAdapterConfig);
  const chat = new Chat({
    userName: "bot",
    adapters: { linear: adapter },
    state: createMockState(),
    logger: "silent",
    streamingUpdateIntervalMs: 1,
    fallbackStreamingPlaceholderText: options.placeholder,
  });
  await chat.initialize();
  onTestFinished(() => chat.shutdown());
  for (const workspace of Object.values(workspaces)) {
    workspace.requests = [];
  }
  return { adapter, chat };
}

/** Each page is read by a new adapter, as after a restart. */
async function list(options?: ListThreadsOptions) {
  const { chat } = await start();
  return await chat.history.channel.listThreads(CHANNEL, options);
}

async function walk(limit?: number, cursor?: string) {
  const pages: string[][] = [];
  let next = cursor;
  do {
    const page = await list({ limit, cursor: next });
    pages.push(roots(page));
    next = page.nextCursor;
    if (pages.length > 50) {
      throw new Error("Listing never ended");
    }
  } while (next);
  return pages;
}

function seedChronology() {
  linear.add("p", at("09:00"));
  linear.add("q", at("09:10"));
  linear.add("q1", at("09:20"), "q");
  linear.add("r", at("09:30"));
  linear.add("p1", at("09:40"), "p");
  linear.add("p2", at("09:50"), "p");
}

async function* words() {
  yield "One";
  yield " two";
  await vi.waitUntil(() => linear.named("updateComment").length > 0);
  yield " three";
}

it.each([
  ["channel.post() by UUID", "channel", ISSUE],
  ["channel.post() by key", "channel", KEY],
  ["thread.post() by UUID", "thread", ISSUE],
  ["thread.post() by key", "thread", KEY],
] as const)("%s starts a thread", async (_, kind, issueId) => {
  const { chat } = await start();
  const target = chat[kind](`linear:${issueId}`);
  const sent = await target.post("Ship it?");

  expect([sent.id, sent.threadId]).toEqual(["new-1", `linear:${issueId}`]);
  expect(linear.named("createComment")).toEqual([
    { input: { issueId, body: "Ship it?" } },
  ]);

  const reply = await chat.thread(thread(sent.id)).post("Yes");
  expect([reply.id, reply.threadId]).toEqual(["new-2", thread("new-1")]);
  expect(linear.named("createComment").slice(1)).toEqual([
    { input: { issueId: ISSUE, parentId: "new-1", body: "Yes" } },
  ]);

  await sent.edit("Shipped");
  expect(
    linear.comments.map(({ body, id, parentId }) => [id, parentId, body])
  ).toEqual([
    ["new-1", undefined, "Shipped"],
    ["new-2", "new-1", "Yes"],
  ]);
});

it.each([
  ["a card", Card({ title: "Plan", children: [CardText("Ready")] }), "Ready"],
  [
    "files",
    {
      markdown: "Results",
      files: [{ data: Buffer.from("pdf"), filename: "report.pdf" }],
    },
    "Results\n\n[report.pdf](https://uploads.linear.app/org/report)",
  ],
  [
    "an accumulated stream",
    (async function* () {
      yield "One";
      yield " two";
    })(),
    "One two",
  ],
])("starts one thread with %s", async (_, message, body) => {
  const { chat } = await start();
  const sent = await chat.channel(`linear:${KEY}`).post(message);
  expect(sent.threadId).toBe(`linear:${KEY}`);
  expect(linear.named("createComment")).toEqual([
    { input: { issueId: KEY, body: expect.stringContaining(body) } },
  ]);
});

it.each([
  ["a placeholder", undefined, "..."],
  ["no placeholder", null, "One"],
])("streams to an issue with %s", async (_, placeholder, first) => {
  const { chat } = await start({ placeholder });
  const sent = await chat.thread(`linear:${KEY}`).post(words());

  expect([sent.id, sent.threadId]).toEqual(["new-1", `linear:${KEY}`]);
  expect(linear.named("createComment")).toEqual([
    { input: { issueId: KEY, body: first } },
  ]);
  const edited = linear.named("updateComment").map(({ id }) => id);
  expect(new Set(edited)).toEqual(new Set(["new-1"]));
  expect(linear.comments.map(({ body }) => body)).toEqual(["One two three"]);

  await chat.thread(thread(sent.id)).post("Done");
  expect(linear.comments[1].parentId).toBe("new-1");
});

it("receives replies to a started thread until it unsubscribes", async () => {
  const { chat } = await start();
  const subscribed: string[][] = [];
  const unsubscribed: string[][] = [];
  chat.onSubscribedMessage(async (target, message) => {
    subscribed.push([target.id, message.id]);
    await target.post("Answer");
  });
  chat.onNewMessage(ANY_TEXT, async (target, message) => {
    unsubscribed.push([target.id, message.id]);
  });
  const reply = async (id: string, parentId: string) => {
    const { userId, ...data } = linear.add(id, at("12:00"), parentId);
    const body = JSON.stringify({
      type: "Comment",
      action: "create",
      organizationId: "org",
      webhookTimestamp: Date.now(),
      data: { ...data, userId, user: { id: userId, name: "Human" } },
    });
    const tasks: Promise<unknown>[] = [];
    const response = await chat.webhooks.linear(
      new Request("https://example.com/webhook", {
        method: "POST",
        body,
        headers: {
          "linear-signature": createHmac("sha256", "secret")
            .update(body)
            .digest("hex"),
        },
      }),
      { waitUntil: (task) => tasks.push(task) }
    );
    await Promise.all(tasks);
    expect(response.status).toBe(200);
  };

  const channel = chat.channel(`linear:${KEY}`);
  const sent = await channel.post("Ship it?");
  const other = await channel.post("Unrelated");
  await chat.thread(thread(sent.id)).subscribe();
  linear.requests = [];

  await reply("under-sent", sent.id);
  await reply("under-other", other.id);
  expect(subscribed).toEqual([[thread(sent.id), "under-sent"]]);
  expect(unsubscribed).toEqual([[thread(other.id), "under-other"]]);
  expect(linear.named("createComment")).toEqual([
    { input: { issueId: ISSUE, parentId: sent.id, body: "Answer" } },
  ]);

  await chat.thread(thread(sent.id)).unsubscribe();
  await reply("after-unsubscribe", sent.id);
  expect(subscribed).toHaveLength(1);
  expect(unsubscribed[1]).toEqual([thread(sent.id), "after-unsubscribe"]);
});

it.each([
  [1, [["p"], ["r"], ["q"], []]],
  [2, [["p", "r"], ["q"]]],
  [undefined, [["p", "r", "q"]]],
])("lists by latest activity with limit %s", async (limit, pages) => {
  seedChronology();
  expect(await walk(limit)).toEqual(pages);

  const { adapter, chat } = await start();
  vi.spyOn(adapter, "listThreads").mockImplementation((_, options) =>
    list({ ...options, limit })
  );
  const summaries = await Array.fromAsync(chat.channel(CHANNEL).threads());
  expect(
    summaries.map(({ id, lastReplyAt, rootMessage }) => [
      id,
      rootMessage.threadId,
      rootMessage.text,
      lastReplyAt?.toISOString(),
    ])
  ).toEqual([
    [thread("p"), thread("p"), "Body of p", at("09:50")],
    [thread("r"), thread("r"), "Body of r", undefined],
    [thread("q"), thread("q"), "Body of q", at("09:20")],
  ]);
});

it("lists the same thread IDs by key", async () => {
  seedChronology();
  const { chat } = await start();
  const page = await chat.history.channel.listThreads(`linear:${KEY}`);
  expect(page.threads.map(({ id }) => id)).toEqual(
    ["p", "r", "q"].map((id) => thread(id))
  );
});

it("lists each root once when every timestamp is the same", async () => {
  seedChronology();
  for (const comment of linear.comments) {
    comment.createdAt = at("09:00");
  }
  expect((await walk(1)).flat()).toEqual(["r", "q", "p"]);
});

it.each([
  ["p", ["p", "r", "q"]],
  ["r", ["r", "p", "q"]],
  ["q", ["q", "p", "r"]],
])("keeps a walk stable when %s gets a reply", async (parent, fresh) => {
  seedChronology();
  const first = await list({ limit: 1 });
  linear.add("late", at("10:00"), parent);

  const rest = await walk(1, first.nextCursor);
  expect([...roots(first), ...rest.flat()]).toEqual(["p", "r", "q"]);
  expect(await walk()).toEqual([fresh]);
});

it("does not count an edit as activity", async () => {
  seedChronology();
  const { chat } = await start();
  await chat.getAdapter("linear").editMessage(thread("q"), "q", "Edited");
  const page = await list();
  expect(roots(page)).toEqual(["p", "r", "q"]);
  expect(page.threads[2].rootMessage.text).toBe("Edited");
  expect(page.threads[2].lastReplyAt?.toISOString()).toBe(at("09:20"));
});

it("returns no threads for an issue without comments", async () => {
  expect(await list()).toEqual({ threads: [], nextCursor: undefined });
  expect(linear.requests.map(({ name }) => name)).toEqual([FEED]);
});

it("skips a root deleted while its page is loading", async () => {
  seedChronology();
  linear.before.comments = () => {
    linear.remove("p");
    return;
  };
  expect(roots(await list())).toEqual(["r", "q"]);
});

it("bounds each call and still reaches a root behind a long thread", async () => {
  linear.add("old", at("08:00"));
  linear.add("busy", at("08:01"));
  const replyTime = (index: number) =>
    new Date(Date.UTC(2026, 0, 1, 9, index)).toISOString();
  for (let index = 1; index <= 299; index++) {
    linear.add(`reply-${index}`, replyTime(index), "busy");
  }

  const pages: [string[], number, boolean][] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ limit: 1, cursor });
    cursor = page.nextCursor;
    pages.push([roots(page), linear.named(FEED).length, Boolean(cursor)]);
    if (pages.length === 2) {
      const until = (index: number) => ({
        createdAt: { lte: replyTime(index) },
      });
      expect(linear.named(FEED)).toEqual(
        [299, 250, 201, 152, 103].map((index) => ({
          issueId: ISSUE,
          first: 50,
          after: undefined,
          comments: until(index),
        }))
      );
    }
  } while (cursor);
  expect(pages).toEqual([
    [["busy"], 1, true],
    [[], 5, true],
    [["old"], 2, false],
  ]);

  const { chat } = await start();
  const listed = await Array.fromAsync(chat.channel(CHANNEL).threads());
  expect(listed.map(({ id }) => id)).toEqual([thread("busy"), thread("old")]);
  expect(linear.named(FEED)).toHaveLength(7);
});

it("lists threads with each root once among its messages", async () => {
  seedChronology();
  const { chat } = await start();
  const page = await chat.history.channel.listThreadsWithMessages(CHANNEL);
  expect(
    page.threads.map(({ messages, threadId }) => [
      threadId,
      messages.map(({ id }) => id),
    ])
  ).toEqual([
    [thread("p"), ["p", "p1", "p2"]],
    [thread("r"), ["r"]],
    [thread("q"), ["q", "q1"]],
  ]);
});

it.each([
  ["comment thread", thread("p")],
  ["agent session", `${CHANNEL}:s:session`],
])("lists the issue's threads from a channel with a %s ID", async (_, id) => {
  seedChronology();
  const { chat } = await start();
  const listed = await Array.fromAsync(chat.channel(id).threads());
  expect(listed.map((entry) => entry.id)).toEqual(
    ["p", "r", "q"].map((root) => thread(root))
  );
});

it("replies when given a comment thread ID as a channel", async () => {
  linear.add("p", at("09:00"));
  const { chat } = await start();
  const sent = await chat.channel(thread("p")).post("Hi");
  expect(sent.threadId).toBe(thread("p"));
  expect(linear.named("createComment")).toMatchObject([
    { input: { issueId: ISSUE, parentId: "p" } },
  ]);
});

it("rejects a malformed cursor before any request", async () => {
  await expect(list({ cursor: "p2" })).rejects.toThrow(
    "Invalid Linear thread list cursor"
  );
  expect(linear.requests).toEqual([]);
});

it("keeps paging after the last comment read is deleted", async () => {
  seedChronology();
  const { nextCursor } = await list({ limit: 1 });
  linear.remove("p");
  expect(await walk(1, nextCursor)).toEqual([["r"], ["q"], []]);
});

it("lists a thread once when its newest reply is deleted between pages", async () => {
  seedChronology();
  const { nextCursor, ...first } = await list({ limit: 1 });
  linear.remove("p2");
  const rest = await walk(1, nextCursor);
  expect([...roots(first), ...rest.flat()]).toEqual(["p", "r", "q"]);
});

it("keeps listing when a comment is deleted between requests", async () => {
  linear.add("old", at("08:00"));
  linear.add("busy", at("08:01"));
  for (let minute = 10; minute < 60; minute++) {
    linear.add(`reply-${minute}`, at(`09:${minute}`), "busy");
  }
  linear.before[FEED] = () => {
    if (linear.named(FEED).length === 2) {
      linear.remove("reply-10");
    }
    return;
  };
  expect(roots(await list())).toEqual(["busy", "old"]);
});

it("lists a comment whose external author can't be read", async () => {
  Object.assign(linear.add("synced", at("09:00")), {
    userId: undefined,
    externalUser: { id: "hidden" },
  });
  linear.before.externalUser = () => graphqlError("Denied");
  const { threads } = await list();
  expect(threads[0].rootMessage.author).toMatchObject({
    userId: "hidden",
    userName: "hidden",
    isBot: true,
  });
});

it("still lists a thread that gets a backdated reply between pages", async () => {
  seedChronology();
  const { nextCursor } = await list({ limit: 1 });
  linear.add("imported", at("09:45"), "q");
  expect((await walk(1, nextCursor)).flat()).toEqual(["q", "r"]);
});

it("tells roots apart by the end of their IDs", async () => {
  const ids = ["1", "2"].map(
    (end) => `2174add1-f7c8-44e3-bbf3-2d60b5ea8bc${end}`
  );
  for (const id of ids) {
    linear.add(id, at("09:00"));
  }
  expect((await walk(1)).flat().sort()).toEqual(ids);
});

it("keeps threads that share a timestamp with a deleted one", async () => {
  for (const id of ["a", "b", "c", "d"]) {
    linear.add(id, at("09:00"));
  }
  const first = await list({ limit: 2 });
  for (const id of roots(first)) {
    linear.remove(id);
  }
  const rest = await walk(1, first.nextCursor);
  expect([...roots(first), ...rest.flat()].sort()).toEqual([
    "a",
    "b",
    "c",
    "d",
  ]);
});

it("lists each root once when many share a timestamp", async () => {
  const ids = Array.from({ length: 300 }, (_, index) => `tied-${index}`);
  for (const id of ids) {
    linear.add(id, at("09:00"));
  }
  const { chat } = await start();
  const listed: string[] = [];
  for await (const { id } of chat.channel(CHANNEL).threads()) {
    listed.push(id);
    if (listed.length > ids.length) {
      break;
    }
  }
  expect(listed.sort()).toEqual(ids.map((id) => thread(id)).sort());
});

it("lists a comment from an external user", async () => {
  Object.assign(linear.add("synced", at("09:00")), {
    userId: undefined,
    externalUser: { id: "external" },
  });
  const { threads } = await list();
  expect(threads[0].rootMessage.author).toMatchObject({
    userId: "external",
    userName: "sam",
    fullName: "Sam Lee",
    email: "sam@example.com",
    isBot: false,
  });
  expect(threads[0].rootMessage.raw).toMatchObject({
    comment: { user: { avatarUrl: "https://example.com/sam.png" } },
  });
});

it("refreshes an expired token before listing", async () => {
  let tokens = 0;
  const api = globalThis.fetch;
  workspaces["Bearer token"] = linear;
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    if (!String(input).endsWith("/oauth/token")) {
      return await api(input, init);
    }
    tokens += 1;
    return Response.json({ access_token: "token", expires_in: -1 });
  });
  const { adapter } = await start({
    config: { clientCredentials: { clientId: "id", clientSecret: "secret" } },
  });
  const before = tokens;
  await adapter.listThreads(CHANNEL);
  expect(tokens).toBe(before + 1);
});

it("lists a Slack bot's comment as from a bot", async () => {
  Object.assign(linear.add("synced", at("09:00")), {
    userId: undefined,
    externalUser: { id: "slack-bot" },
  });
  const { threads } = await list();
  expect(threads[0].rootMessage.author).toMatchObject({
    userId: "slack-bot",
    isBot: true,
  });
});

it.each(
  [FEED, "comments"].flatMap((name) => [
    { name, reason: "a GraphQL error", status: 200 },
    { name, reason: "a permission error", status: 403 },
  ])
)("rejects when $name returns $reason", async ({ name, status }) => {
  seedChronology();
  linear.before[name] = () =>
    Response.json({ errors: [{ message: "Denied" }] }, { status });
  await expect(list()).rejects.toThrow("Denied");
});

it.each([
  ["Linear rejects it", "createComment", () => graphqlError("Failed")],
  [
    "the connection drops",
    "createComment",
    () => {
      throw new Error("Failed");
    },
  ],
  ["the new comment can't be read", "comment", () => graphqlError("Failed")],
])("creates once when %s", async (_, name, respond) => {
  const { chat } = await start();
  linear.before[name] = respond;
  await expect(chat.channel(CHANNEL).post("Hi")).rejects.toThrow("Failed");
  expect(linear.named("createComment")).toHaveLength(1);
});

it("does not start a new thread when the root was deleted", async () => {
  const { chat } = await start();
  await expect(chat.thread(thread("gone")).post("Hi")).rejects.toThrow(
    "Entity not found"
  );
  expect(linear.named("createComment")).toEqual([
    { input: { issueId: ISSUE, parentId: "gone", body: "Hi" } },
  ]);
  expect(linear.comments).toEqual([]);
});

it("keeps two installations with the same issue key apart", async () => {
  const installations = [
    { org: "org-a", issue: ISSUE },
    { org: "org-b", issue: OTHER_ISSUE },
  ];
  workspaces = Object.fromEntries(
    installations.map(({ issue, org }) => [
      `Bearer token-${org}`,
      new Workspace(org, issue),
    ])
  );
  const { adapter, chat } = await start({
    config: { clientId: "id", clientSecret: "secret" },
  });
  for (const { org } of installations) {
    await adapter.setInstallation(org, {
      accessToken: `token-${org}`,
      botUserId: "bot",
      expiresAt: null,
      organizationId: org,
    });
  }

  const listed = await Promise.all(
    installations.map(({ issue, org }) =>
      adapter.withInstallation(org, async () => {
        const channel = chat.channel(`linear:${KEY}`);
        const sent = await channel.post(`From ${org}`);
        await chat.thread(thread(sent.id, issue)).post("Follow-up");
        const page = await chat.history.channel.listThreads(channel.id);
        return page.threads.map(({ id }) => id);
      })
    )
  );

  expect(listed).toEqual([
    [thread("org-a-1", ISSUE)],
    [thread("org-b-1", OTHER_ISSUE)],
  ]);
  for (const { issue, org } of installations) {
    const workspace = workspaces[`Bearer token-${org}`];
    expect(workspace.named("createComment")).toEqual([
      { input: { issueId: KEY, body: `From ${org}` } },
      { input: { issueId: issue, parentId: `${org}-1`, body: "Follow-up" } },
    ]);
    expect(workspace.named(FEED)).toEqual([{ issueId: KEY, first: 50 }]);
    expect(workspace.named("comments")).toEqual([
      { filter: { id: { in: [`${org}-1`] } }, first: 1 },
    ]);
  }
});

const call = { toolCallId: "call", messages: [] };

it.each([
  ["UUID", CHANNEL],
  ["key", `linear:${KEY}`],
])("applies a strict %s scope to AI tools", async (kind, channelId) => {
  const { chat } = await start();
  const tools = createChatTools({
    chat,
    requireApproval: false,
    scope: channelId,
    strictScope: true,
  });
  const sent = await tools.postChannelMessage?.execute?.(
    { channelId, message: "Ship it?" },
    call
  );
  expect(sent).toEqual({ messageId: "new-1", threadId: channelId });
  linear.add("reply", "2026-01-02T12:00:00.000Z", "new-1");
  const page = await tools.listThreads?.execute?.(
    { channelId, limit: 20 },
    call
  );
  expect(page).toMatchObject({
    threads: [
      {
        id: thread("new-1"),
        lastReplyAt: "2026-01-02T12:00:00.000Z",
        rootMessage: { text: "Ship it?", threadId: thread("new-1") },
      },
    ],
  });

  const followUp = tools.postMessage?.execute?.(
    { threadId: thread("new-1"), message: "Shipping" },
    call
  );
  if (kind === "UUID") {
    expect(await followUp).toEqual({
      messageId: "new-3",
      threadId: thread("new-1"),
    });
    expect(linear.comments[2].parentId).toBe("new-1");
  } else {
    await expect(followUp).rejects.toThrow("Tool call blocked");
    expect(linear.comments).toHaveLength(2);
  }

  linear.requests = [];
  const sibling = `linear:${OTHER_ISSUE}`;
  await expect(
    tools.postChannelMessage?.execute?.(
      { channelId: sibling, message: "Hi" },
      call
    )
  ).rejects.toThrow("Tool call blocked");
  await expect(
    tools.listThreads?.execute?.({ channelId: sibling, limit: 20 }, call)
  ).rejects.toThrow("Tool call blocked");
  expect(linear.requests).toEqual([]);
});
