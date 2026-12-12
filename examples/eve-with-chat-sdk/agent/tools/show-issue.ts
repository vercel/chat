import { escapeSlackText } from "@chat-adapter/slack/format";
import { Actions, Card, Field, Fields, LinkButton } from "chat";
import { isChannel } from "eve/channels";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import slack, { bot } from "../channels/slack";

const showIssue = defineTool({
  description:
    "Show one issue from Linear as a card in the current Slack DM. Use the issue's original URL.",
  endsTurn: true,
  inputSchema: z.object({
    identifier: z.string().trim().min(1),
    title: z.string().trim().min(1),
    status: z.string().trim().min(1),
    assignee: z.string().trim().min(1).nullable(),
    url: z
      .url()
      .max(3000)
      .refine((url) => url.startsWith("https://linear.app/")),
  }),
  async execute(issue, { channel }) {
    const threadId =
      isChannel(channel, slack) &&
      channel.metadata.isDM &&
      channel.metadata.threadId;
    if (!threadId) {
      throw new Error("Issue cards are only available in Slack DMs.");
    }

    await bot.initialize();
    const thread = bot.thread(threadId);
    const message = await thread.post(
      Card({
        title: `${issue.identifier}: ${issue.title}`,
        children: [
          Fields([
            Field({ label: "Status", value: escapeSlackText(issue.status) }),
            Field({
              label: "Assignee",
              value: escapeSlackText(issue.assignee ?? "Unassigned"),
            }),
          ]),
          Actions([LinkButton({ label: "Open in Linear", url: issue.url })]),
        ],
      })
    );
    return { messageId: message.id };
  },
});

export default defineDynamic(({ channel }) =>
  isChannel(channel, slack) && channel.metadata.isDM ? showIssue : null
);
