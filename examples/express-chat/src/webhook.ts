import { pipeline } from "node:stream/promises";
import type { WebhookHandler } from "chat";
import type { RequestHandler } from "express";

export function webhook(handle: WebhookHandler): RequestHandler {
  return async (req, res) => {
    const headers = new Headers();
    for (const [name, values] of Object.entries(req.headersDistinct)) {
      for (const value of values ?? []) {
        headers.append(name, value);
      }
    }

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) {
        controller.abort();
      }
    });

    const request = new Request(new URL(req.originalUrl, "http://localhost"), {
      method: req.method,
      headers,
      body: req.body,
      signal: controller.signal,
    });
    const response = await handle(request);
    res.status(response.status);
    res.setHeaders(response.headers);
    if (response.body) {
      // Forward server-sent events as they arrive instead of buffering the reply.
      try {
        await pipeline(response.body, res, { signal: controller.signal });
      } catch (error) {
        // A client disconnect can race the pipeline's abort signal.
        if (
          controller.signal.aborted &&
          error instanceof Error &&
          "code" in error &&
          (error.code === "ERR_STREAM_PREMATURE_CLOSE" ||
            error.code === "ABORT_ERR")
        ) {
          return;
        }
        throw error;
      }
    } else {
      res.end();
    }
  };
}
