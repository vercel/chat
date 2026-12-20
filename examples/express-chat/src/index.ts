import { createSlackAdapter } from "@chat-adapter/slack";
import { createApp } from "./app.js";

const { SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET, PORT } = process.env;
if (Boolean(SLACK_BOT_TOKEN) !== Boolean(SLACK_SIGNING_SECRET)) {
  throw new Error(
    "Set both SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET or neither."
  );
}
const slack = SLACK_BOT_TOKEN ? createSlackAdapter() : undefined;
const port = Number(PORT ?? 3000);
createApp(slack).listen(port, "127.0.0.1", (error) => {
  if (error) {
    throw error;
  }
  console.info(`Chat SDK listening at http://127.0.0.1:${port}/api/chat`);
});
