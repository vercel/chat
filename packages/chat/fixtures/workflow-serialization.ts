import { Card, type CardElement, CardText, Message } from "chat";
import { buildApprovalCard } from "chat/workflow";

async function createMessageStep(value: string): Promise<Message> {
  "use step";

  return new Message({
    id: "message",
    threadId: "slack:C123:123.456",
    text: value,
    formatted: {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [{ type: "text", value }],
        },
      ],
    },
    raw: {},
    author: {
      userId: "U123",
      userName: "user",
      fullName: "User",
      isBot: false,
      isMe: false,
    },
    metadata: {
      dateSent: new Date(),
      edited: false,
    },
    attachments: [],
  });
}

async function createApprovalCardStep(title: string): Promise<CardElement> {
  "use step";

  return Card({
    title,
    children: [CardText("Approve this workflow step?")],
  });
}

export async function testWorkflow(value: string): Promise<string> {
  "use workflow";

  const message = await createMessageStep(value);
  const card = await createApprovalCardStep(message.text);
  const wired = buildApprovalCard({ card }, "https://example.com/webhook");
  return wired.title ?? message.text;
}
