import { createHmac } from "node:crypto";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createTikTokAdapter } from "@chat-adapter/tiktok";
import { Chat, type Message, type Thread } from "chat";
import { createWaitUntilTracker } from "../test-scenarios";
import type { Fixture } from "./contract";

const APP_SECRET = "test-tiktok-app-secret";

const ROOT_COMMENT = {
  comment_id: "7235861947622916867",
  video_id: "7203946942097902851",
  create_time: "1687394416",
  unique_identifier: "+Test/Viewer",
  text: "What camera did you use?",
  status: "PUBLIC",
};

function signedRequest(input: Fixture["input"]) {
  const body = JSON.stringify(input.body);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", APP_SECRET)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return new Request("https://example.com/webhook/tiktok", {
    method: "POST",
    headers: {
      "Content-Type": input.contentType,
      "TikTok-Signature": `t=${timestamp},s=${signature}`,
    },
    body,
  });
}

export async function deliverTikTok(
  input: Fixture["input"],
  given?: { subscribedThreadId: string }
) {
  const tiktok = createTikTokAdapter({
    accessToken: "test-tiktok-access-token",
    appSecret: APP_SECRET,
    businessId: "test-business",
    uniqueIdentifier: "+Test/Bot",
    userName: "testbot",
  });
  const state = createMemoryState();
  const chat = new Chat({
    adapters: { tiktok },
    state,
    userName: "testbot",
    logger: "error",
  });
  const handlers: {
    name: string;
    channelId: string;
    threadId: string;
    message: Message;
  }[] = [];
  function capture(name: string) {
    return (thread: Thread, message: Message) => {
      handlers.push({
        name,
        channelId: thread.channelId,
        threadId: thread.id,
        message,
      });
    };
  }
  chat.onNewMessage(capture("onNewMessage"));
  chat.onNewMention(capture("onNewMention"));
  chat.onSubscribedMessage(capture("onSubscribedMessage"));

  const tracker = createWaitUntilTracker();
  const content = typeof input.body === "string" ? null : input.body.content;
  const isReply =
    typeof content === "string" && JSON.parse(content).comment_type === "reply";
  const commentIds = JSON.stringify([ROOT_COMMENT.comment_id]);
  const requests: Request[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (resource, init) => {
    const request = new Request(resource, init);
    requests.push(request);
    const { searchParams } = new URL(request.url);
    const comments =
      searchParams.get("comment_ids") === commentIds ? [ROOT_COMMENT] : [];
    return Response.json({ code: 0, data: { comments, has_more: false } });
  };
  try {
    await chat.initialize();
    if (given) {
      await state.subscribe(given.subscribedThreadId);
    }
    const { status } = await chat.webhooks.tiktok(signedRequest(input), {
      waitUntil: tracker.waitUntil,
      propagateHandlerErrors: true,
    });
    await tracker.waitForAll();
    if (requests.length !== (isReply ? 1 : 0)) {
      throw new Error(
        `Unexpected TikTok comment lookup count: ${requests.length}`
      );
    }
    for (const request of requests) {
      const url = new URL(request.url);
      const params = url.searchParams;
      if (
        request.method !== "GET" ||
        url.origin + url.pathname !==
          "https://business-api.tiktok.com/open_api/v1.3/business/comment/list/" ||
        params.size !== 4 ||
        params.get("business_id") !== "test-business" ||
        params.get("video_id") !== ROOT_COMMENT.video_id ||
        params.get("comment_ids") !== commentIds ||
        params.get("status") !== "PUBLIC"
      ) {
        throw new Error(`Unexpected TikTok lookup: ${request.method} ${url}`);
      }
    }
    return { response: { status }, handlers };
  } finally {
    globalThis.fetch = originalFetch;
    await chat.shutdown();
  }
}
