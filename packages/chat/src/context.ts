import { AsyncLocalStorage } from "node:async_hooks";

/**
 * `null` marks a handler dispatch with no conversation, which tools treat
 * differently from code running outside any handler (no store at all).
 */
const conversationStorage = new AsyncLocalStorage<string | null>();

/**
 * Run `fn` with `threadId` marked as the conversation currently being handled.
 * Chat wraps handler dispatch in this so tools invoked inside a handler can
 * tell which conversation they are serving.
 *
 * An `undefined` id runs `fn` as a handler with no active conversation, even
 * when called from inside another handler. This lets dispatch paths whose
 * conversation id is optional (e.g. a modal with no related thread or
 * channel) call this unconditionally.
 */
export function runInConversation<T>(
  threadId: string | undefined,
  fn: () => T
): T {
  return conversationStorage.run(threadId ?? null, fn);
}

/**
 * Run an adapter callback that has no conversation, even if the caller has one.
 * Thread and channel tools in the callback need an explicit scope.
 */
export function runInHandlerWithoutConversation<T>(fn: () => T): T {
  return runInConversation(undefined, fn);
}

/**
 * The conversation being handled on this async call stack, if any.
 * Returns `undefined` outside a handler, such as in a cron job or a script,
 * and inside a handler that has no conversation.
 */
export function activeConversation(): string | undefined {
  return conversationStorage.getStore() ?? undefined;
}

/**
 * Whether this async call stack is inside a Chat handler dispatch, with or
 * without a conversation.
 */
export function inHandler(): boolean {
  return conversationStorage.getStore() !== undefined;
}

/**
 * What the concurrency strategy did with one incoming message, for the span
 * that covers that delivery. `dropped` marks a drop that resolves, and
 * `rejection` is the error of a drop that rejects.
 */
export interface Delivery {
  dropped: boolean;
  rejection?: unknown;
}

const deliveryStorage = new AsyncLocalStorage<
  { claimed: boolean; delivery: Delivery; owner: object } | undefined
>();

/**
 * Run `fn` as a message delivery whose caller has already opened the
 * delivery's span. `owner` is the Chat instance that opened it.
 */
export function runInTracedDelivery<T>(
  owner: object,
  delivery: Delivery,
  fn: () => T
): T {
  return deliveryStorage.run({ claimed: false, delivery, owner }, fn);
}

/**
 * Run `fn` as a delivery that opens its own span, so nothing it dispatches
 * can claim a span an outer delivery left open.
 */
export function runAsOwnDelivery<T>(fn: () => T): T {
  return deliveryStorage.run(undefined, fn);
}

/**
 * The delivery this async call stack belongs to, if `owner` already opened
 * its span and nothing has claimed it yet. Only the first call per delivery
 * gets it, so a message dispatched again from inside a handler still gets its
 * own span.
 */
export function claimTracedDelivery(owner: object): Delivery | undefined {
  const traced = deliveryStorage.getStore();
  if (!traced || traced.claimed || traced.owner !== owner) {
    return undefined;
  }
  traced.claimed = true;
  return traced.delivery;
}
