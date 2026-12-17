import { activeConversation } from "../context";
import { textMentionsBot } from "../mention";
import type { Message } from "../message";
import type { ThreadImpl } from "../thread";
import type { MessageContext, Thread } from "../types";
import { sortByDateSent } from "./message-content";

const MAX_HISTORY = 7;
const MAX_TEXT_LENGTH = 2000;
// Leave room to find the trigger even if newer deliveries have arrived.
const BUDGET = { maxPages: 2, pageSize: MAX_HISTORY + 1 };

export type HistorySource =
  | false
  | ((
      thread: Thread<unknown>,
      message: Message,
      context?: MessageContext
    ) => readonly Message[] | Promise<readonly Message[]>);

interface HistoryWindow {
  messages: Message[];
  senderId?: string;
}

// Chat creates a new thread handle per dispatch. Never key reads by thread ID:
// even overlapping turns in the same conversation need independent snapshots.
const snapshots = new WeakMap<
  Thread<unknown>,
  { message: Message; window: Promise<HistoryWindow> }
>();

async function readWindow(
  thread: Thread<unknown> & Partial<Pick<ThreadImpl, "iterateMessages">>,
  message: Message
): Promise<HistoryWindow> {
  const source = thread.iterateMessages?.(BUDGET) ?? thread.messages;
  const earlier = new Map<string, Message>();
  // History can round a later delivery down to the start of the same second.
  // Only an ID match establishes the order within that second.
  const fallbackCutoff =
    Math.floor(message.metadata.dateSent.getTime() / 1000) * 1000;
  let trigger: Message | undefined;
  let scanned = 0;
  for await (const entry of source) {
    scanned++;
    if (entry.id === message.id) {
      if (!trigger) {
        trigger = entry;
        earlier.clear();
      }
    } else if (
      earlier.size < MAX_HISTORY &&
      (trigger || entry.metadata.dateSent.getTime() < fallbackCutoff)
    ) {
      earlier.set(entry.id, entry);
    }
    // A full timestamp fallback is provisional until we find the incoming ID.
    if (
      thread.signal.aborted ||
      (trigger && earlier.size === MAX_HISTORY) ||
      scanned >= BUDGET.maxPages * BUDGET.pageSize
    ) {
      break;
    }
  }
  return {
    messages: [...earlier.values()].reverse(),
    senderId: trigger?.author.userId,
  };
}

function snapshot(thread: Thread<unknown>, message: Message) {
  if (activeConversation() !== thread.id) {
    return readWindow(thread, message);
  }
  const cached = snapshots.get(thread);
  if (cached?.message === message) {
    return cached.window;
  }
  const window = readWindow(thread, message);
  snapshots.set(thread, { message, window });
  return window;
}

async function historyForDecision(
  thread: Thread<unknown>,
  message: Message,
  context?: MessageContext,
  history?: HistorySource
): Promise<HistoryWindow> {
  if (history) {
    const approved = await history(thread, message, context);
    const entries = approved.filter((entry) => entry.threadId === thread.id);
    const index = entries.findIndex((entry) => entry.id === message.id);
    return {
      messages: (index < 0 ? entries : entries.slice(0, index)).slice(
        -MAX_HISTORY
      ),
      senderId: entries[index]?.author.userId,
    };
  }
  if (history === false) {
    return { messages: [] };
  }
  const skipped = context?.skipped.slice(-MAX_HISTORY) ?? [];
  if (skipped.length === MAX_HISTORY) {
    return { messages: skipped };
  }
  const previous = await snapshot(thread, message);
  if (skipped.length === 0) {
    return previous;
  }
  // Prefer live deliveries when the same messages are also in history.
  const recent = new Map(previous.messages.map((entry) => [entry.id, entry]));
  for (const entry of skipped) {
    recent.set(entry.id, entry);
  }
  return {
    messages: sortByDateSent([...recent.values()]).slice(-MAX_HISTORY),
    senderId: previous.senderId,
  };
}

export async function decisionState(
  thread: Thread<unknown>,
  message: Message,
  context?: MessageContext,
  history?: HistorySource
) {
  const { messages, senderId } = await historyForDecision(
    thread,
    message,
    context,
    history
  );
  const { userName, botUserId } = thread.adapter;
  const speakers = new Map<string, number>();
  function describe(entry: Message) {
    const { author } = entry;
    // Teams uses different IDs in live deliveries and Graph. The copy of
    // this exact message in history links the two without exposing either ID.
    const id =
      senderId &&
      senderId !== "unknown" &&
      author.userId === message.author.userId
        ? senderId
        : author.userId;
    if (!(author.isMe || speakers.has(id))) {
      speakers.set(id, speakers.size + 1);
    }
    return {
      speaker: author.isMe ? "assistant" : `participant ${speakers.get(id)}`,
      mentionsAssistant:
        entry.isMention ??
        (textMentionsBot(entry.text, userName, botUserId) || null),
      text: entry.text.slice(0, MAX_TEXT_LENGTH),
    };
  }
  return {
    assistant: userName,
    isDM: thread.isDM,
    history: messages.map(describe),
    current: describe(message),
  };
}
