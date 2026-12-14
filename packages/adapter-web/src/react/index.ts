"use client";

import { type UseChatHelpers, useChat as useChatRaw } from "@ai-sdk/react";
import { type ChatInit, DefaultChatTransport, type UIMessage } from "ai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  /** Custom throttle wait in ms for chat messages and data updates. */
  experimental_throttle?: number;
  /** Whether to resume an ongoing chat generation stream. */
  resume?: boolean;
  /**
   * chat-sdk thread id — becomes useChat's conversation `id` and surfaces
   * in the request body so the server can derive the chat-sdk thread id.
   * Strongly recommended; falls back to `id` from `ChatInit`.
   */
  threadId?: string;
}

export type WebUseChatHelpers<UI_MESSAGE extends UIMessage = UIMessage> =
  UseChatHelpers<UI_MESSAGE> & {
    /** True while a `sendAction` request is in flight. */
    readonly isActionPending: boolean;
    /**
     * Send a card interaction (`Button` click or `Select` / `RadioSelect`
     * change) to the Web adapter endpoint and apply streamed card edits and
     * replies onto `messages`. Rejects if a message or another action is
     * already streaming.
     */
    sendAction: (
      action: WebActionInput,
      options?: WebSendActionOptions
    ) => Promise<void>;
  };

/**
 * `useChat` preconfigured for `@chat-adapter/web`.
 *
 * Wraps `@ai-sdk/react`'s `useChat` with a `DefaultChatTransport` pointed at
 * `/api/chat` (or whatever you pass as `api`), and adds `sendAction` for
 * interactive `data-card` parts. Everything else passes through unchanged —
 * `messages`, `sendMessage`, `status`, `stop`, `regenerate`, etc.
 *
 * For advanced configuration (custom transport, response interceptors, etc.)
 * use `@ai-sdk/react`'s `useChat` directly.
 */
export function useChat<UI_MESSAGE extends UIMessage = UIMessage>(
  opts: WebUseChatOptions<UI_MESSAGE> = {}
): WebUseChatHelpers<UI_MESSAGE> {
  const { api = "/api/chat", threadId, ...rest } = opts;
  const transport = useMemo(
    () => new DefaultChatTransport<UI_MESSAGE>({ api }),
    [api]
  );
  // Only pass `id` when explicitly provided. Passing `id: undefined` makes
  // @ai-sdk/react's useChat recreate its internal Chat instance on every
  // render (because `"id" in options` becomes true with a value that never
  // matches the auto-generated id), which silently wipes message state.
  const id = threadId ?? rest.id;
  const chat = useChatRaw<UI_MESSAGE>({
    ...rest,
    transport,
    ...(id !== undefined ? { id } : {}),
  });

  const activeChatIdRef = useRef(chat.id);
  activeChatIdRef.current = chat.id;
  const messagesRef = useRef(chat.messages);
  messagesRef.current = chat.messages;
  const statusRef = useRef(chat.status);
  statusRef.current = chat.status;
  const actionControllerRef = useRef<AbortController | null>(null);
  const [isActionPending, setIsActionPending] = useState(false);

  // Abort any in-flight action when switching conversations or unmounting so
  // its response cannot write into the newly active chat.
  useEffect(() => {
    activeChatIdRef.current = chat.id;
    return () => {
      actionControllerRef.current?.abort();
      actionControllerRef.current = null;
      setIsActionPending(false);
    };
  }, [chat.id]);

  const sendAction = useCallback(
    async (action: WebActionInput, options?: WebSendActionOptions) => {
      if (
        statusRef.current === "submitted" ||
        statusRef.current === "streaming" ||
        actionControllerRef.current !== null
      ) {
        throw new Error(
          "Cannot send a card action while a response or action is already in progress"
        );
      }
      const controller = new AbortController();
      const externalSignal = options?.signal;
      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
        } else {
          externalSignal.addEventListener("abort", onExternalAbort, {
            once: true,
          });
        }
      }
      const originChatId = chat.id;
      actionControllerRef.current = controller;
      setIsActionPending(true);
      try {
        await sendWebAction<UI_MESSAGE>({
          api,
          conversationId: originChatId,
          action,
          isActive: () => activeChatIdRef.current === originChatId,
          options: { ...options, signal: controller.signal },
          updateMessages: chat.setMessages,
        });
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort);
        if (actionControllerRef.current === controller) {
          actionControllerRef.current = null;
          setIsActionPending(false);
        }
      }
    },
    [api, chat.id, chat.setMessages]
  );

  const sendMessage = useCallback(
    ((...args: Parameters<UseChatHelpers<UI_MESSAGE>["sendMessage"]>) => {
      if (actionControllerRef.current !== null) {
        return Promise.reject(
          new Error("Cannot send a message while a card action is in progress")
        );
      }
      return chat.sendMessage(...args);
    }) as UseChatHelpers<UI_MESSAGE>["sendMessage"],
    [chat.sendMessage]
  );

  const regenerate = useCallback(
    ((...args: Parameters<UseChatHelpers<UI_MESSAGE>["regenerate"]>) => {
      if (actionControllerRef.current !== null) {
        return Promise.reject(
          new Error("Cannot regenerate while a card action is in progress")
        );
      }
      const nextOpts = resolveRegenerateOptions(messagesRef.current, args[0]);
      return chat.regenerate(nextOpts);
    }) as UseChatHelpers<UI_MESSAGE>["regenerate"],
    [chat.regenerate]
  );

  return { ...chat, isActionPending, regenerate, sendAction, sendMessage };
}

export type { UseChatHelpers } from "@ai-sdk/react";
export type { UIMessage } from "ai";
export {
  type SendWebActionParams,
  sendWebAction,
  type WebSendActionOptions,
} from "../client-action";
export type { WebActionInput } from "../types";
export type { WebUIMessage } from "../ui-message";
