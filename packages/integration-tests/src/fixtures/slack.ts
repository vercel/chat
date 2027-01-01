import type { Message, Thread } from "chat";
import {
  createSignedSlackRequest,
  createSlackTestContext,
} from "../replay-test-utils";

export const BOT_USER_ID = "U00FAKEBOT01";

interface HandlerCall {
  message: {
    author: { userId: string };
    id: string;
    isMention: boolean;
    text: string;
  };
  name: "onNewMention" | "onNewMessage" | "onSubscribedMessage";
  threadId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function deliverSlack(
  input: { body: unknown; contentType: string },
  given?: { subscribedThreadId: string }
) {
  const { body, contentType } = input;
  const form =
    typeof body === "string" &&
    contentType === "application/x-www-form-urlencoded";
  if (
    !form &&
    (contentType.split(";")[0].trim().toLowerCase() !== "application/json" ||
      !isRecord(body) ||
      body.type !== "event_callback" ||
      !isRecord(body.event) ||
      (body.event.type !== "app_mention" && body.event.type !== "message"))
  ) {
    throw new Error("Expected a Slack app_mention or message event callback");
  }

  const handlers: (
    | HandlerCall
    | { name: "onAction"; actionId: string; value: string | undefined }
  )[] = [];
  function capture(name: HandlerCall["name"]) {
    return (thread: Thread, message: Message) => {
      const { author, id, isMention, text } = message;
      if (isMention === undefined) {
        throw new Error(`${name} received a message without isMention`);
      }
      handlers.push({
        name,
        threadId: thread.id,
        message: { author: { userId: author.userId }, id, isMention, text },
      });
    };
  }

  const { chat, state, tracker } = createSlackTestContext(
    { botName: "Chat SDK ExampleBot", botUserId: BOT_USER_ID },
    {
      onAction: ({ actionId, value }) => {
        handlers.push({ name: "onAction", actionId, value });
      },
      onMention: capture("onNewMention"),
      onSubscribed: capture("onSubscribedMessage"),
    }
  );
  chat.onNewMessage(capture("onNewMessage"));

  try {
    await chat.initialize();
    if (given) {
      await state.subscribe(given.subscribedThreadId);
    }
    const request = createSignedSlackRequest(
      form ? body : JSON.stringify(body),
      contentType
    );
    const { status } = await chat.webhooks.slack(request, {
      propagateHandlerErrors: true,
      waitUntil: tracker.waitUntil,
    });
    await tracker.waitForAll();
    return { response: { status }, handlers };
  } finally {
    await chat.shutdown();
  }
}
