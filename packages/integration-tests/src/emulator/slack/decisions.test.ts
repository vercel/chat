import { Experimental_DecisionMockModelV4 as DecisionModel } from "ai/test";
import { decide } from "chat/ai";
import { expect, it, vi } from "vitest";
import {
  createEmulatorChatHarness,
  createSlackEmulator,
  postAsHuman,
} from "./utils";

// Only the model is scripted. Slack delivers the events, serves conversation
// history, and stores replies from the real adapter.
function decisions(...probabilities: number[]) {
  const doDecide = vi.fn<DecisionModel["doDecide"]>();
  for (const probability of probabilities) {
    doDecide.mockResolvedValueOnce({
      answers: { match: { type: "boolean", probability } },
      warnings: [],
    });
  }
  return { model: new DecisionModel({ doDecide }), doDecide };
}

it("subscribes, skips a side conversation, replies, and stops following a Slack thread", async () => {
  const slack = await createSlackEmulator();
  const { chat, adapter, tracker, teardown } = await createEmulatorChatHarness(
    slack,
    { withForwarder: true }
  );
  try {
    const onError = vi.fn<(error: unknown) => void>();
    const historyReads = vi.spyOn(adapter, "fetchMessages");
    const follow = decisions(1);
    const reply = decisions(0, 1, 0);
    const leave = decisions(0, 0, 1);
    chat.onNewMention(
      { filter: decide.shouldSubscribe({ model: follow.model, onError }) },
      async (thread) => {
        await thread.subscribe();
        await thread.post("Listening");
      }
    );
    chat.onSubscribedMessage(
      { filter: decide.shouldRespond({ model: reply.model, onError }) },
      async (thread) => {
        await thread.post("Deploy the preview first");
      }
    );
    chat.onSubscribedMessage(
      { filter: decide.shouldUnsubscribe({ model: leave.model, onError }) },
      async (thread) => {
        await thread.unsubscribe();
      }
    );

    async function send(text: string, threadTs?: string) {
      const { ts } = await postAsHuman(slack, { text, threadTs });
      // An earlier delivery (including our own reply) must not satisfy this wait.
      await expect
        .poll(() => slack.webhooks.getDeliveries())
        .toContainEqual(
          expect.objectContaining({
            success: true,
            payload: expect.objectContaining({
              event: expect.objectContaining({ ts, user: slack.humanUserId }),
            }),
          })
        );
      await tracker.waitForAll();
      expect(onError).not.toHaveBeenCalled();
      return ts;
    }
    const threadTs = await send(`<@${slack.botUserId}> follow this deployment`);
    const threadId = adapter.encodeThreadId({
      channel: slack.channelId,
      threadTs,
    });
    const replies = () =>
      slack.slackStore.messages
        .all()
        .filter(
          (m) =>
            m.channel_id === slack.channelId &&
            m.user === slack.botUserId &&
            m.thread_ts === threadTs
        )
        .map((m) => m.text);
    expect(await chat.thread(threadId).isSubscribed()).toBe(true);
    expect(replies()).toEqual(["Listening"]);

    await send("Sam, see you at lunch", threadTs);
    expect(replies()).toEqual(["Listening"]);
    expect(await chat.thread(threadId).isSubscribed()).toBe(true);

    await send("What should I deploy first?", threadTs);
    expect(replies()).toEqual(["Listening", "Deploy the preview first"]);
    expect(reply.doDecide.mock.calls[1][0].state).toMatchObject([
      {
        type: "json",
        value: {
          current: { text: "What should I deploy first?" },
          history: expect.arrayContaining([
            expect.objectContaining({
              speaker: "assistant",
              text: "Listening",
            }),
            expect.objectContaining({ text: "Sam, see you at lunch" }),
          ]),
        },
      },
    ]);

    expect(await chat.thread(threadId).isSubscribed()).toBe(true);
    await send("Please stop following this thread", threadTs);
    expect(await chat.thread(threadId).isSubscribed()).toBe(false);
    expect(reply.doDecide).toHaveBeenCalledTimes(3);
    expect(leave.doDecide).toHaveBeenCalledTimes(3);
    // Four turns, not one read per decision. The unsubscribe check didn't
    // pick up the reply posted by the preceding handler in the same turn.
    expect(historyReads).toHaveBeenCalledTimes(4);
    expect(leave.doDecide.mock.calls[1][0].state).toEqual(
      reply.doDecide.mock.calls[1][0].state
    );
    await send("Another update", threadTs);
    expect(follow.doDecide).toHaveBeenCalledTimes(1);
    expect(reply.doDecide).toHaveBeenCalledTimes(3);
    expect(leave.doDecide).toHaveBeenCalledTimes(3);
    expect(replies()).toEqual(["Listening", "Deploy the preview first"]);
  } finally {
    await teardown();
    await slack.close();
  }
});
