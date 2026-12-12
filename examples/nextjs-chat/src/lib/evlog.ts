import { createEvlog } from "evlog/next";

export const { withEvlog, useLogger } = createEvlog({
  service: "nextjs-chat",
  redact: { paths: ["error", "path", "requestId"] },
});
