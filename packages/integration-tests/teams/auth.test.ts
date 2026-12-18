import { getTeamsChannelMessage } from "@chat-adapter/teams/graph";
import { channelId, expect, teamId, test } from "./fixture";

test("the webhook accepts a signed DM but rejects missing or invalid authorization", async ({
  teams,
}) => {
  const seen: string[] = [];
  let activity: unknown;
  teams.chat.onDirectMessage((_thread, message) => {
    seen.push(message.id);
    activity = message.raw;
  });
  const signed = await teams.simulate("message", { text: "hello" });
  expect(seen).toEqual([signed.message_id]);
  for (const authorization of [undefined, "Bearer invalid"]) {
    const headers = new Headers({ "content-type": "application/json" });
    if (authorization) {
      headers.set("authorization", authorization);
    }
    const response = await fetch(`${teams.baseUrl}/callback`, {
      method: "POST",
      headers,
      // Use distinct IDs so Chat's deduplication can't hide a second dispatch.
      body: JSON.stringify({
        ...(activity as object),
        id: authorization ? "invalid" : "unsigned",
      }),
    });
    expect(response.status).toBe(401);
  }
  expect(seen).toEqual([signed.message_id]);
});

test("Graph surfaces a scope error for a Connector token and accepts Graph credentials", async ({
  teams,
}) => {
  const parent = await teams.simulate("message", {
    channel: channelId,
    text: "status",
  });
  const query = {
    ...teams.graph,
    teamId,
    channelId,
    messageId: parent.message_id,
  };
  await expect(
    getTeamsChannelMessage({
      ...query,
      credentials: { accessToken: teams.botToken },
    })
  ).rejects.toMatchObject({
    name: "TeamsApiError",
    status: 403,
    body: { error: { code: "Authorization_RequestDenied" } },
  });
  expect(await getTeamsChannelMessage(query)).toMatchObject({
    id: parent.message_id,
    text: "status",
    from: { displayName: "Sam" },
  });
});
