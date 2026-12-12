import { Card, Table } from "chat";
import { isChannel } from "eve/channels";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import slack, { bot } from "../channels/slack";

const postWeeklyIssues = defineTool({
  description:
    "Post the weekly Linear issue table to the configured Slack channel.",
  endsTurn: true,
  inputSchema: z.object({
    issues: z
      .array(
        z.object({
          identifier: z.string().trim().min(1).max(32),
          title: z.string().trim().min(1),
          status: z.string().trim().min(1).max(64),
          priority: z.string().trim().min(1).max(32),
        })
      )
      .max(25),
  }),
  async execute({ issues }, { channel, session }) {
    const threadId = isChannel(channel, slack) && channel.metadata.threadId;
    if (
      !threadId ||
      threadId !== session.auth.current?.attributes.weeklyIssuesThread
    ) {
      throw new Error("Only the weekly schedule can post this digest.");
    }

    await bot.initialize();
    const message = await bot.thread(threadId).post(
      issues.length === 0
        ? "Weekly Linear digest: no open issues assigned."
        : Card({
            title: "Weekly Linear digest",
            children: [
              Table({
                caption: "Open issues by priority",
                headers: ["Issue", "Title", "Status", "Priority"],
                rows: issues.map(({ identifier, title, status, priority }) => [
                  identifier,
                  // Keep 25 rows within Slack's 10,000-character table limit.
                  title.length > 250 ? `${title.slice(0, 249)}…` : title,
                  status,
                  priority,
                ]),
                pageSize: 10,
              }),
            ],
          })
    );
    return { messageId: message.id };
  },
});

export default defineDynamic(({ session }) =>
  session.schedule?.definition === "weekly-issues" ? postWeeklyIssues : null
);
