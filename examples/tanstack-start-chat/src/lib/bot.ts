import { createSlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createRedisState } from "@chat-adapter/state-redis";
import { createWebAdapter } from "@chat-adapter/web";
import { chat } from "@tanstack/ai";
import { vercelGatewayText } from "@tanstack/ai-vercel-gateway";
import { Chat, type Message, type Thread } from "chat";
import { toTanStackMessages } from "chat/ai/tanstack";
import { getCurrentTime } from "./tools";

const state = process.env.REDIS_URL
  ? createRedisState({
      url: process.env.REDIS_URL,
      keyPrefix: "chat-sdk-tanstack-start",
    })
  : createMemoryState();

const userName = process.env.BOT_USERNAME || "mybot";

export const bot = new Chat({
  userName,
  adapters: {
    // Reads SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET from the environment
    ...(process.env.SLACK_SIGNING_SECRET
      ? { slack: createSlackAdapter() }
      : {}),
    // Speaks AG-UI so TanStack AI's useChat can connect at /api/webhooks/web.
    // The demo uses a fixed user; replace getUser with your real auth.
    web: createWebAdapter({
      userName,
      protocol: "ag-ui",
      getUser: () => ({ id: "demo", name: "Demo User" }),
    }),
  },
  state,
  logger: "info",
});

async function respond(thread: Thread, message: Message): Promise<void> {
  const { messages } = await bot.history.thread.list(thread.id, { limit: 20 });
  const history = await toTanStackMessages(
    messages.length ? messages : [message],
    {
      includeNames: true,
    }
  );
  const { signal } = thread;
  if (signal.aborted) {
    return;
  }

  const abortController = new AbortController();
  const stop = () => abortController.abort(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const stream = chat({
      abortController,
      adapter: vercelGatewayText("anthropic/claude-sonnet-5"),
      systemPrompts: [
        "You are a friendly assistant built with Chat SDK and TanStack AI. Keep replies short.",
      ],
      messages: history,
      tools: [getCurrentTime],
    });
    await thread.post(stream);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

bot.onNewMention(async (thread, message) => {
  await thread.subscribe();
  await respond(thread, message);
});

bot.onSubscribedMessage(respond);
bot.onDirectMessage(respond);
