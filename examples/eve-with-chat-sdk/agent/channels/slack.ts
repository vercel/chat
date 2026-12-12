import { createSlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { connectSlackAdapter } from "@vercel/connect/chat";
import { chatSdkChannel } from "eve/channels/chat-sdk";

const { bot, channel, send } = chatSdkChannel({
  userName: "eve",
  adapters: {
    slack: createSlackAdapter({
      ...connectSlackAdapter("slack/eve"),
      agentView: true,
    }),
  },
  state: createMemoryState(),
  concurrency: "concurrent",
  // Wait for the final reply so pre-tool narration doesn't become a Slack post.
  streaming: false,
  resolveInputAuth: ({ user }) =>
    user?.userId && user.userId !== "unknown"
      ? slackUserAuth(user.userId)
      : null,
});

// Use the same Linear sign-in for a member's DMs and their weekly digest.
export function slackUserAuth(userId: string) {
  return {
    authenticator: "slack",
    principalType: "user",
    principalId: userId,
    attributes: {},
  };
}

bot.onDirectMessage(async (thread, message) => {
  const { isBot, isSystem, userId } = message.author;
  if (isBot || isSystem || userId === "unknown" || !message.text.trim()) {
    return;
  }

  await send(message.text, {
    thread,
    idempotencyKey: message.id || undefined,
    auth: slackUserAuth(userId),
  });
});

export { bot };
export default channel;
