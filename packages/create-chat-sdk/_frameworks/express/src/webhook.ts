import { pipeline } from "node:stream/promises";
import type { RequestHandler } from "express";

// Use a configured origin, not an untrusted Host or X-Forwarded-Host header.
function webhookOrigin(): string {
  const {
    PUBLIC_URL,
    VERCEL_ENV,
    VERCEL_PROJECT_PRODUCTION_URL,
    VERCEL_URL,
    PORT,
  } = process.env;
  if (PUBLIC_URL) {
    return new URL(PUBLIC_URL).origin;
  }
  const host =
    VERCEL_ENV === "production"
      ? VERCEL_PROJECT_PRODUCTION_URL || VERCEL_URL
      : VERCEL_URL;
  return host ? `https://${host}` : `http://localhost:${PORT || 3000}`;
}

export function webhook(
  methods: string[],
  handle: (request: Request, platform: string) => Promise<Response>
): RequestHandler {
  return async (req, res) => {
    if (!methods.includes(req.method)) {
      res
        .status(405)
        .set("Allow", methods.join(", "))
        .send("Method not allowed");
      return;
    }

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

    const request = new Request(webhookOrigin() + req.originalUrl, {
      method: req.method,
      headers,
      body: req.method === "POST" ? req.body : undefined,
      signal: controller.signal,
    });
    const { platform } = req.params;
    const response = await handle(
      request,
      typeof platform === "string" ? platform : ""
    );
    res.status(response.status);
    res.setHeaders(response.headers);
    if (!response.body) {
      res.end();
      return;
    }
    // Stream server-sent events as the bot responds. A client can leave mid-stream.
    try {
      await pipeline(response.body, res, { signal: controller.signal });
    } catch (error) {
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
  };
}
