import { AsyncLocalStorage } from "node:async_hooks";
import type { Message } from "chat";
import type { WebStreamEvent } from "./protocol";

/**
 * Per-request context for a Web adapter HTTP invocation.
 *
 * Stashed in AsyncLocalStorage during `handleWebhook` so that `postMessage`,
 * `editMessage`, `stream`, etc. — which are called by chat-sdk's user handler
 * synchronously inside the request — can write to the current
 * SSE response body without explicit threading through every method.
 */
export interface WebRequestContext {
  /** Set to true once the handler finishes and the SSE response begins closing. */
  closed: boolean;
  /** Closes the current text or reasoning part before another part starts. */
  closeOpenPart?: () => void;
  /** The client's conversation id (`id` or `threadId` in the request body). */
  conversationId: string;
  /**
   * Keys (`{type}:{id}`) of the data parts already written to this response.
   * Clients merge every stream of a response into one message, so a part
   * sent by an earlier `stream()` call is still replaced in place.
   */
  dataParts: Set<string>;
  /** Only the message dispatched by this request inherits its cancellation. */
  incomingMessage?: Message;
  /** Id of the assistant message this response builds on the client. */
  messageId: string;
  /** Abort signal of the inbound HTTP request — used to short-circuit streaming. */
  signal: AbortSignal;
  /** Resolved Chat SDK thread id for this request (`web:{userId}:{conversationId}`). */
  threadId: string;
  /** The user id resolved by `WebAdapterConfig.getUser`. */
  userId: string;
  /** Write a stream event to the current response in the configured protocol. */
  write: (event: WebStreamEvent) => void;
}

export const webRequestContext = new AsyncLocalStorage<WebRequestContext>();

/**
 * Read the current per-request context. Throws if called outside an active
 * `handleWebhook` request, after the request has closed, or for a different
 * thread than the one currently being handled.
 */
export function requireWebRequestContext(
  expectedThreadId?: string
): WebRequestContext {
  const ctx = webRequestContext.getStore();
  if (!ctx || ctx.closed) {
    throw new Error(
      "Web adapter operation invoked outside of an active request — " +
        "ensure your handler is called via Chat.processMessage during handleWebhook."
    );
  }
  if (expectedThreadId !== undefined && ctx.threadId !== expectedThreadId) {
    throw new Error(
      `Web adapter cannot write to thread "${expectedThreadId}" while handling a request for thread "${ctx.threadId}".`
    );
  }
  return ctx;
}
