import { createEvlog } from "evlog/next";

export const { createError, withEvlog, useLogger } = createEvlog({
  service: "nextjs-chat",
  redact: { paths: ["error", "path", "requestId"] },
});
