import { createSlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, ConsoleLogger } from "chat";
import { after } from "next/server";

const bot = new Chat({
  userName: "testbot",
  adapters: {
    slack: createSlackAdapter({ logger: new ConsoleLogger("error") }),
  },
  state: createMemoryState(),
});

// The test releases the first reply only after reading Slack's HTTP ACK.
const release = Promise.withResolvers();
const completed = Promise.withResolvers();

bot.onNewMention(async (thread) => {
  await release.promise;
  await thread.subscribe();
  await thread.post("Listening");
});

bot.onSubscribedMessage(async (thread, message) => {
  await thread.post(`Heard: ${message.text}`);
});

export function POST(request) {
  return bot.webhooks.slack(request, {
    waitUntil(task) {
      after(async () => {
        await task;
        completed.resolve();
      });
    },
  });
}

export async function PUT() {
  release.resolve();
  await completed.promise;
  return new Response(null, { status: 204 });
}
