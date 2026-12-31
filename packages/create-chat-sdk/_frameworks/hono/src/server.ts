import { serve } from "@hono/node-server";
import app from "./index.ts";

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port }, (info) => {
  console.info(`Chat SDK listening on port ${info.port}`);
});
