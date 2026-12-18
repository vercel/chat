import {
  getTeamsChannelMessage,
  listTeamsChannelMessages,
  listTeamsMessageReplies,
  paginateTeamsGraph,
} from "@chat-adapter/teams/graph";
import type { SentMessage } from "chat";
import { channelId, expect, teamId, test } from "./fixture";

test("a mention creates a threaded reply that can be edited and deleted without changing the parent", async ({
  teams,
}) => {
  const { chat, adapter, simulate, baseUrl, graph } = teams;
  const sent: SentMessage[] = [];
  chat.onNewMention(async (thread, message) => {
    sent.push(await thread.post(`Hello ${message.author.userName}`));
  });
  const parent = await simulate("message", {
    channel: channelId,
    text: "<at>ReleaseBot</at> status",
  });
  const query = { ...graph, teamId, channelId, messageId: parent.message_id };
  expect(sent).toHaveLength(1);
  const [reply] = sent;
  expect(adapter.decodeThreadId(reply.threadId)).toEqual({
    conversationId: `${channelId};messageid=${parent.message_id}`,
    serviceUrl: baseUrl,
  });
  const replies = async () => (await listTeamsMessageReplies(query)).items;
  expect(await replies()).toMatchObject([
    {
      id: reply.id,
      replyToId: parent.message_id,
      text: "Hello Sam",
      raw: { from: { application: { id: "release-bot" } } },
    },
  ]);
  await reply.edit("Deployed");
  expect(await replies()).toMatchObject([
    {
      id: reply.id,
      text: "Deployed",
      raw: { lastEditedDateTime: expect.any(String) },
    },
  ]);
  await reply.delete();
  expect(await replies()).toMatchObject([
    { id: reply.id, text: "", raw: { deletedDateTime: expect.any(String) } },
  ]);
  expect(await getTeamsChannelMessage(query)).toMatchObject({
    id: parent.message_id,
    text: "@ReleaseBot status",
    raw: { deletedDateTime: null },
  });
});

test("only replies in the subscribed thread reach the follow-up handler", async ({
  teams,
}) => {
  const { chat, simulate, graph } = teams;
  const mentions: string[] = [];
  const followUps: string[] = [];
  chat.onNewMention(async (thread, message) => {
    mentions.push(message.id);
    await thread.subscribe();
  });
  chat.onSubscribedMessage(async (thread, message) => {
    followUps.push(message.id);
    await thread.post(`Received ${message.text}`);
  });
  const root = await simulate("message", {
    channel: channelId,
    text: "start",
    mention_bot: true,
  });
  const other = await simulate("message", {
    channel: channelId,
    text: "unrelated",
  });
  const followUp = await simulate("message", {
    channel: channelId,
    reply_to_id: root.message_id,
    text: "follow-up",
  });
  expect(mentions).toEqual([root.message_id]);
  expect(followUps).toEqual([followUp.message_id]);
  const query = { ...graph, teamId, channelId };
  const replies = await listTeamsMessageReplies({
    ...query,
    messageId: root.message_id,
  });
  expect(replies.items).toMatchObject([
    { text: "Received follow-up", replyToId: root.message_id },
    { id: followUp.message_id, replyToId: root.message_id },
  ]);
  expect(
    (await listTeamsMessageReplies({ ...query, messageId: other.message_id }))
      .items
  ).toEqual([]);
});

test("Graph paginates channel roots without including their replies", async ({
  teams,
}) => {
  const { chat, adapter, graph, baseUrl } = teams;
  const channel = chat.channel(
    adapter.encodeThreadId({ conversationId: channelId, serviceUrl: baseUrl })
  );
  const first = await channel.post("First");
  await chat.thread(first.threadId).post("Nested");
  const second = await channel.post("Second");
  const page = await listTeamsChannelMessages({
    ...graph,
    teamId,
    channelId,
    limit: 1,
  });
  expect(page.items).toMatchObject([{ id: second.id, text: "Second" }]);
  expect.assert(page.cursor);
  const next = new URL(page.cursor);
  expect(next.origin).toBe(baseUrl);
  // The Graph client only follows URLs on Microsoft hosts.
  const last = await paginateTeamsGraph<Record<string, unknown>>(
    `https://graph.microsoft.com${next.pathname}${next.search}`,
    graph
  );
  expect(last).toMatchObject({
    value: [{ id: first.id, body: { content: "First" } }],
  });
  expect(last["@odata.nextLink"]).toBeUndefined();
  const replies = await listTeamsMessageReplies({
    ...graph,
    teamId,
    channelId,
    messageId: first.id,
  });
  expect(replies.items).toMatchObject([
    { text: "Nested", replyToId: first.id },
  ]);
});
