import { listTeamsChatMessages } from "@chat-adapter/teams/graph";
import {
  type ActionEvent,
  Actions,
  Button,
  Card,
  type ReactionEvent,
} from "chat";
import { expect, test, userOid } from "./fixture";

const userId = `29:${userOid}`;

test("openDM follows up in the original DM", async ({ teams }) => {
  const received: string[] = [];
  teams.chat.onDirectMessage(async (thread, message) => {
    received.push(thread.id);
    await thread.post(`Echo: ${message.text}`);
  });

  const dm = await teams.simulate("message", { text: "hello" });
  const thread = await teams.chat.openDM(userId);
  expect(thread.isDM).toBe(true);
  expect(received).toEqual([thread.id]);
  const followUp = await thread.post("Still here");
  const { items } = await listTeamsChatMessages({
    ...teams.graph,
    chatId: dm.conversation_id,
  });
  expect(items).toHaveLength(3);
  expect(items).toContainEqual(
    expect.objectContaining({
      id: dm.message_id,
      text: "hello",
      from: expect.objectContaining({ id: userOid }),
    })
  );
  expect(items).toContainEqual(
    expect.objectContaining({ text: "Echo: hello" })
  );
  expect(items).toContainEqual(
    expect.objectContaining({ id: followUp.id, text: "Still here" })
  );
});

test("an adaptiveCard/action invoke dispatches the saved button data", async ({
  teams,
}) => {
  const actions: ActionEvent[] = [];
  teams.chat.onAction("approve", (event) => {
    actions.push(event);
  });
  teams.chat.onDirectMessage(async (thread) => {
    const button = Button({ id: "approve", label: "Approve", value: "pr-42" });
    await thread.post(Card({ title: "Review", children: [Actions([button])] }));
  });

  const dm = await teams.simulate("message", { text: "review" });
  const { items } = await listTeamsChatMessages({
    ...teams.graph,
    chatId: dm.conversation_id,
  });
  const card = items.find((item) => item.id !== dm.message_id);
  if (!card) {
    throw new Error("Expected a card in the DM");
  }
  expect(card.raw.attachments).toMatchObject([
    {
      contentType: "application/vnd.microsoft.card.adaptive",
      content: { type: "AdaptiveCard" },
    },
  ]);
  const [attachment] = card.raw.attachments as {
    content: { actions: unknown[] };
  }[];
  const [action] = attachment.content.actions;
  expect(action).toMatchObject({ type: "Action.Submit", title: "Approve" });
  const { delivery } = await teams.simulate("invoke", {
    message_id: card.id,
    value: { action, trigger: "manual" },
  });
  expect(delivery.response_body).toEqual({
    statusCode: 200,
    type: "application/vnd.microsoft.activity.message",
    value: "OK",
  });
  expect(actions).toMatchObject([
    {
      actionId: "approve",
      messageId: card.id,
      thread: { isDM: true },
      user: { userId },
      value: "pr-42",
    },
  ]);
});

test("a user likes and unlikes the bot's DM reply", async ({ teams }) => {
  const events: ReactionEvent[] = [];
  teams.chat.onReaction((event) => {
    events.push(event);
  });
  teams.chat.onDirectMessage(async (thread) => {
    await thread.post("React here");
  });

  const dm = await teams.simulate("message", { text: "hello" });
  const messages = () =>
    listTeamsChatMessages({ ...teams.graph, chatId: dm.conversation_id });
  const reply = (await messages()).items.find(
    (item) => item.text === "React here"
  );
  if (!reply) {
    throw new Error("Expected a bot reply in the DM");
  }
  expect(reply.raw.from).toMatchObject({ application: { id: "release-bot" } });
  const reaction = { message_id: reply.id, reaction_type: "like" };
  const reactions = async () => {
    const { items } = await messages();
    return items.find((item) => item.id === reply.id)?.raw.reactions;
  };
  await teams.simulate("reaction", { ...reaction, action: "add" });
  expect(await reactions()).toMatchObject([
    { reactionType: "like", user: { user: { id: userOid } } },
  ]);
  await teams.simulate("reaction", { ...reaction, action: "remove" });
  expect(await reactions()).toEqual([]);
  const target = {
    emoji: { name: "thumbs_up" },
    messageId: reply.id,
    thread: { isDM: true },
    user: { userId },
  };
  expect(events).toMatchObject([
    { ...target, added: true },
    { ...target, added: false },
  ]);
});
