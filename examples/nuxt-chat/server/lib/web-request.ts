import { type H3Event, toWebRequest } from "h3";

export function toChatRequest(event: H3Event): Request {
  const request = toWebRequest(event);
  if (event.web?.request) {
    return request;
  }

  // h3 v1 creates a Request without a disconnect signal on Node. Listen to
  // the response, since the request body has already arrived when we stream.
  const response = event.node.res;
  const controller = new AbortController();
  if (response.destroyed) {
    controller.abort();
  } else {
    response.once("close", () => {
      if (!response.writableFinished) {
        controller.abort();
      }
    });
  }
  return new Request(request, { signal: controller.signal });
}
