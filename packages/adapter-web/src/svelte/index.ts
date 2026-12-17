import { Chat } from "@ai-sdk/svelte";
import { type ChatInit, DefaultChatTransport, type UIMessage } from "ai";
import { createSubscriber } from "svelte/reactivity";
import {
  resolveRegenerateOptions,
  sendWebAction,
  type WebSendActionOptions,
} from "../client-action";
import type { WebActionInput } from "../types";

export interface WebUseChatOptions<UI_MESSAGE extends UIMessage = UIMessage>
  extends Omit<ChatInit<UI_MESSAGE>, "transport"> {
  /** API endpoint for the Web adapter route. Defaults to "/api/chat". */
  api?: string;
  /**
   * chat-sdk thread id — becomes the Chat's conversation `id` and surfaces
   * in the request body so the server can derive the chat-sdk thread id.
   * Strongly recommended; falls back to `id` from `ChatInit`.
   */
  threadId?: string;
}

export type WebChat<UI_MESSAGE extends UIMessage = UIMessage> =
  Chat<UI_MESSAGE> & {
    /** True while a `sendAction` request is in flight. */
    readonly isActionPending: boolean;
    /**
     * Send a card interaction (`Button` click or `Select` / `RadioSelect`
     * change) to the Web adapter endpoint and apply streamed card edits and
     * replies onto `chat.messages`. Rejects if a message or another action is
     * already streaming.
     */
    sendAction: (
      action: WebActionInput,
      options?: WebSendActionOptions
    ) => Promise<void>;
  };

/**
 * Creates a `Chat` instance preconfigured for `@chat-adapter/web`.
 *
 * Wraps `@ai-sdk/svelte`'s `Chat` class with a `DefaultChatTransport` pointed
 * at `/api/chat` (or whatever you pass as `api`), and attaches `sendAction`
 * for interactive `data-card` parts. The returned instance has Svelte-reactive
 * `messages`, `status`, and `error` properties — access them directly in your
 * template.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 *   import { useChat } from "@chat-adapter/web/svelte";
 *   const chat = useChat({ api: "/api/chat", threadId: "support-1" });
 * </script>
 *
 * {#each chat.messages as msg (msg.id)}
 *   {#each msg.parts as part, index (`${msg.id}-${part.type}-${index}`)}
 *     {#if part.type === "text"}<p>{part.text}</p>{/if}
 *   {/each}
 * {/each}
 * ```
 *
 * For advanced configuration (custom transport, response interceptors, etc.)
 * use `@ai-sdk/svelte`'s `Chat` class directly.
 */
export function useChat<UI_MESSAGE extends UIMessage = UIMessage>(
  opts: WebUseChatOptions<UI_MESSAGE> = {}
): WebChat<UI_MESSAGE> {
  const { api = "/api/chat", threadId, ...rest } = opts;
  const id = threadId ?? rest.id;
  const init = {
    ...rest,
    transport: new DefaultChatTransport<UI_MESSAGE>({ api }),
    ...(id !== undefined ? { id } : {}),
  };
  // Cast resolves a pnpm multi-version type incompatibility between @ai-sdk/provider-utils
  // patch versions in monorepo dev environments. At runtime the types are identical.
  // biome-ignore lint/suspicious/noExplicitAny: pnpm peer resolution version mismatch
  const chat = new Chat<UI_MESSAGE>(init as any);
  let actionInFlight = false;
  let notifyActionPending: (() => void) | undefined;
  const subscribeActionPending = createSubscriber((update) => {
    notifyActionPending = update;
    return () => {
      notifyActionPending = undefined;
    };
  });
  const setActionInFlight = (value: boolean) => {
    actionInFlight = value;
    notifyActionPending?.();
  };
  const rawSendMessage = chat.sendMessage.bind(chat);
  const sendMessage = ((
    ...args: Parameters<Chat<UI_MESSAGE>["sendMessage"]>
  ) => {
    if (actionInFlight) {
      return Promise.reject(
        new Error("Cannot send a message while a card action is in progress")
      );
    }
    return rawSendMessage(...args);
  }) as Chat<UI_MESSAGE>["sendMessage"];

  const rawRegenerate = chat.regenerate.bind(chat);
  const regenerate = ((...args: Parameters<Chat<UI_MESSAGE>["regenerate"]>) => {
    if (actionInFlight) {
      return Promise.reject(
        new Error("Cannot regenerate while a card action is in progress")
      );
    }
    const nextOpts = resolveRegenerateOptions(chat.messages, args[0]);
    return rawRegenerate(nextOpts);
  }) as Chat<UI_MESSAGE>["regenerate"];

  const sendAction = async (
    action: WebActionInput,
    options?: WebSendActionOptions
  ) => {
    if (
      chat.status === "submitted" ||
      chat.status === "streaming" ||
      actionInFlight
    ) {
      throw new Error(
        "Cannot send a card action while a response or action is already in progress"
      );
    }
    setActionInFlight(true);
    try {
      await sendWebAction<UI_MESSAGE>({
        api,
        conversationId: chat.id,
        action,
        options,
        updateMessages: (updater) => {
          chat.messages = updater(chat.messages);
        },
      });
    } finally {
      setActionInFlight(false);
    }
  };
  Object.defineProperty(chat, "isActionPending", {
    enumerable: true,
    get: () => {
      subscribeActionPending();
      return actionInFlight;
    },
  });
  return Object.assign(chat, {
    regenerate,
    sendAction,
    sendMessage,
  }) as WebChat<UI_MESSAGE>;
}

export type { Chat } from "@ai-sdk/svelte";
export type { UIMessage } from "ai";
export {
  type SendWebActionParams,
  sendWebAction,
  type WebSendActionOptions,
} from "../client-action";
export type { WebActionInput } from "../types";
export type { WebUIMessage } from "../ui-message";
