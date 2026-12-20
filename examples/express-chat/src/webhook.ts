import { pipeline } from "node:stream/promises";
import type { RequestHandler } from "express";

export function webhook(
  handle: (request: Request) => Promise<Response>
): RequestHandler {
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
      await pipeline(response.body, res);
    } else {
      res.end();
    }
  };
}
