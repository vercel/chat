import { defineSchedule } from "eve/schedules";
import slack, { bot, slackUserAuth } from "../channels/slack";

const channelIdPattern = /^[CG][A-Z0-9]+$/;
const userIdPattern = /^[UW][A-Z0-9]+$/;

export default defineSchedule({
  cron: "0 9 * * 1",
  timezone: "UTC",
  run({ to, waitUntil }) {
    const channel = process.env.SLACK_DIGEST_CHANNEL_ID?.trim() ?? "";
    const userId = process.env.SLACK_DIGEST_USER_ID?.trim() ?? "";
    if (!(channel || userId)) {
      return;
    }
    if (!(channelIdPattern.test(channel) && userIdPattern.test(userId))) {
      throw new Error(
        "Set SLACK_DIGEST_CHANNEL_ID and SLACK_DIGEST_USER_ID to valid Slack IDs."
      );
    }

    // An empty thread timestamp makes this a top-level channel post.
    const threadId = bot
      .getAdapter("slack")
      .encodeThreadId({ channel, threadTs: "" });
    waitUntil(
      to(slack, { adapterName: "slack", threadId }).send(
        "Fetch my open Linear issues now (assignee: me, excluding completed and canceled issues). " +
          "Call post-weekly-issues once with up to 25 issues, highest priority first. " +
          "Use only the identifier, title, status and priority. Send no other text. " +
          "Pass an empty list only if the lookup succeeded and found no issues.",
        {
          auth: {
            ...slackUserAuth(userId),
            attributes: { weeklyIssuesThread: threadId },
          },
        }
      )
    );
  },
});
