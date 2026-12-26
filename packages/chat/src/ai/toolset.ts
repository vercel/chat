import { createScopeGuard, type ReadScope } from "./scope";
import { getChannelInfoSpec } from "./tools/channels";
import {
  deleteMessageSpec,
  editMessageSpec,
  postChannelMessageSpec,
  postMessageSpec,
  sendDirectMessageSpec,
} from "./tools/messages";
import { addReactionSpec, removeReactionSpec } from "./tools/reactions";
import type { ChatToolSpec } from "./tools/spec";
import {
  fetchChannelMessagesSpec,
  fetchMessagesSpec,
  fetchThreadSpec,
  getThreadParticipantsSpec,
  isThreadSubscribedSpec,
  listThreadsSpec,
  startTypingSpec,
  subscribeThreadSpec,
  unsubscribeThreadSpec,
} from "./tools/threads";
import { getUserSpec } from "./tools/users";
import type { ChatBinding } from "./types";

const READ_TOOLS = [
  "fetchMessages",
  "fetchChannelMessages",
  "fetchThread",
  "listThreads",
  "getThreadParticipants",
  "isThreadSubscribed",
  "getChannelInfo",
  "getUser",
] as const;

const WRITE_TOOLS = [
  "postMessage",
  "postChannelMessage",
  "sendDirectMessage",
  "editMessage",
  "deleteMessage",
  "addReaction",
  "removeReaction",
  "subscribeThread",
  "unsubscribeThread",
] as const;

const ALL_TOOLS = [...READ_TOOLS, "startTyping", ...WRITE_TOOLS] as const;
const APPROVAL_TOOLS = [...WRITE_TOOLS, "getUser"] as const;

export type ChatToolName = (typeof ALL_TOOLS)[number];

/** Names of every tool that mutates platform state. */
export type ChatWriteToolName = (typeof WRITE_TOOLS)[number];

/** Write tools and arbitrary user profile lookups require approval by default. */
export type ChatApprovalToolName = (typeof APPROVAL_TOOLS)[number];

/**
 * Whether sensitive operations require user approval.
 *
 * - `true`  — every approval-gated tool needs approval (default)
 * - `false` — no tool needs approval
 * - object  — per-tool override; unspecified approval-gated tools default to `true`
 *
 * @example
 * ```ts
 * requireApproval: {
 *   deleteMessage: true,
 *   postMessage: false,
 *   sendDirectMessage: false,
 *   addReaction: false,
 * }
 * ```
 */
export type ApprovalConfig =
  | boolean
  | Partial<Record<ChatApprovalToolName, boolean>>;

/**
 * Predefined tool presets for common chat-agent use cases.
 *
 * - `'reader'`    — read-only: fetch threads, messages, channel info, users
 * - `'messenger'` — basic posting: post in thread/channel, DM, react, typing
 * - `'moderator'` — full management: read + write + edit/delete + subscriptions
 */
export type ChatToolPreset = "reader" | "messenger" | "moderator";

const PRESET_TOOLS: Record<ChatToolPreset, readonly ChatToolName[]> = {
  reader: READ_TOOLS,
  messenger: [
    "fetchMessages",
    "fetchThread",
    "getChannelInfo",
    "getUser",
    "postMessage",
    "postChannelMessage",
    "sendDirectMessage",
    "addReaction",
    "removeReaction",
    "startTyping",
  ],
  moderator: ALL_TOOLS,
};

/** Select tools by preset and name without creating a Chat instance. */
export interface ListChatToolsOptions {
  /** Remove these tools after applying `preset` and `include`. Exclusions win. */
  exclude?: readonly ChatToolName[];
  /** Keep only these tools from the selected presets. An empty list returns no tools. */
  include?: readonly ChatToolName[];
  /**
   * Restrict the returned tools to a predefined preset.
   * Defaults to `'moderator'` (all tools before applying `include` and `exclude`).
   *
   * @example
   * ```ts
   * listChatTools({ preset: 'reader' })
   * listChatTools({ preset: ['reader', 'messenger'] })
   * ```
   */
  preset?: ChatToolPreset | ChatToolPreset[];
}

/** A tool's approval policy before any application overrides. */
export interface ChatToolInfo {
  name: ChatToolName;
  needsApprovalByDefault: boolean;
}

/** Options shared by createChatTools and createTanStackTools. */
export interface ChatToolsBaseOptions extends ListChatToolsOptions {
  /** The Chat instance the tools dispatch operations against. */
  chat: ChatBinding;
  /**
   * Whether sensitive operations require user approval before executing.
   * Defaults to `true` for all write tools and `getUser`.
   *
   * @see {@link ApprovalConfig}
   */
  requireApproval?: ApprovalConfig;
  /**
   * Confine tools to a single conversation, so a thread or channel id the
   * model supplies that resolves elsewhere is rejected. Applies to reads and
   * writes that target a thread or channel; `getUser` and `sendDirectMessage`
   * target user ids and are gated by approval instead.
   *
   * Scoping is channel-level: a call is allowed when it resolves to the same
   * channel as the scoped conversation, so a thread scope still permits sibling
   * threads within that channel. Set {@link ChatToolsBaseOptions.strictScope}
   * to tighten a thread scope to that thread alone.
   *
   * Defaults to the conversation being handled when a tool is called, so
   * tools called inside a handler are confined to it. The scope resolves at
   * call time, not when the tools are created: a call that runs later outside
   * a handler, such as an approval resumed in another request, has no
   * conversation and runs workspace-wide with a warning. Set this when the
   * agent runs outside a handler and still acts on a user's behalf, or pass a
   * channel id to operate channel-wide.
   *
   * Pass `false` to reach every conversation the bot can see. When no scope
   * resolves inside a handler that has no conversation (an action in App Home
   * or inside a modal, options load, a modal opened outside a thread), calls
   * reject before accessing the platform. Outside any handler they run workspace-wide and log a warning.
   *
   * @example
   * ```ts
   * bot.onNewMention(async (thread) => {
   *   const tools = createChatTools({ chat, preset: 'reader' })
   * })
   * ```
   */
  scope?: ReadScope | false;
  /**
   * Tighten `scope` from channel-level (default) to conversation-level.
   *
   * By default a call is in scope when it resolves to the same channel as the
   * scoped conversation, so a thread scope still permits sibling threads in
   * that channel. Set `true` to confine a thread scope to that thread alone:
   * sibling threads and the parent channel are both rejected, which matters
   * on platforms where a channel is the widest surface available (a GitHub
   * channel is an entire repo). A channel scope is unaffected; it still
   * allows any thread within the channel.
   *
   * @default false
   */
  strictScope?: boolean;
}

function resolveApproval(
  toolName: ChatApprovalToolName,
  config: ApprovalConfig
): boolean {
  if (typeof config === "boolean") {
    return config;
  }
  return config[toolName] ?? true;
}

function resolvePresetTools(
  preset: ChatToolPreset | ChatToolPreset[]
): Set<ChatToolName> {
  const presets = Array.isArray(preset) ? preset : [preset];
  const tools = new Set<ChatToolName>();
  for (const p of presets) {
    for (const t of PRESET_TOOLS[p]) {
      tools.add(t);
    }
  }
  return tools;
}

/**
 * Merge user overrides into a built tool, dropping any key in
 * `protectedFields` so tool semantics stay stable.
 */
export function applyOverrides(
  tool: Record<string, unknown>,
  overrides: object | undefined,
  protectedFields: ReadonlySet<string>
): Record<string, unknown> {
  if (!overrides) {
    return tool;
  }

  const safeOverrides = Object.fromEntries(
    Object.entries(overrides).filter(([key]) => !protectedFields.has(key))
  );
  return { ...tool, ...safeOverrides };
}

/**
 * Build the lazy spec factories for every Chat SDK tool, wired with the
 * approval flags and scope guard derived from `options`.
 *
 * Each entry is built lazily so filtering skips both the approval
 * lookup and the spec (and its zod schema) construction for tools the agent
 * will never see.
 */
function createToolSpecFactories(
  {
    chat,
    requireApproval = true,
    scope,
    strictScope = false,
  }: ChatToolsBaseOptions,
  caller: string
) {
  if (!chat) {
    throw new Error(
      `${caller} requires a \`chat\` instance. Pass your \`new Chat({ ... })\` instance as the \`chat\` option.`
    );
  }

  const guard = createScopeGuard(chat, scope, strictScope);

  const approval = (name: ChatApprovalToolName) => ({
    needsApproval: resolveApproval(name, requireApproval),
  });
  // Write tools take the same guard as reads so a thread/channel id the model
  // supplies that resolves outside the scoped conversation is rejected.
  const guardedApproval = (name: ChatWriteToolName) => ({
    ...approval(name),
    guard,
  });

  return {
    fetchMessages: () => fetchMessagesSpec(chat, guard),
    fetchChannelMessages: () => fetchChannelMessagesSpec(chat, guard),
    fetchThread: () => fetchThreadSpec(chat, guard),
    listThreads: () => listThreadsSpec(chat, guard),
    getThreadParticipants: () => getThreadParticipantsSpec(chat, guard),
    isThreadSubscribed: () => isThreadSubscribedSpec(chat, guard),
    getChannelInfo: () => getChannelInfoSpec(chat, guard),
    getUser: () => getUserSpec(chat, approval("getUser").needsApproval),
    startTyping: () => startTypingSpec(chat, guard),
    postMessage: () => postMessageSpec(chat, guardedApproval("postMessage")),
    postChannelMessage: () =>
      postChannelMessageSpec(chat, guardedApproval("postChannelMessage")),
    // User-id tools do not resolve to a conversation, so approval is their
    // gate instead of the conversation-scope guard.
    sendDirectMessage: () =>
      sendDirectMessageSpec(chat, approval("sendDirectMessage")),
    editMessage: () => editMessageSpec(chat, guardedApproval("editMessage")),
    deleteMessage: () =>
      deleteMessageSpec(chat, guardedApproval("deleteMessage")),
    addReaction: () => addReactionSpec(chat, guardedApproval("addReaction")),
    removeReaction: () =>
      removeReactionSpec(chat, guardedApproval("removeReaction")),
    subscribeThread: () =>
      subscribeThreadSpec(chat, guardedApproval("subscribeThread")),
    unsubscribeThread: () =>
      unsubscribeThreadSpec(chat, guardedApproval("unsubscribeThread")),
  } satisfies Record<ChatToolName, () => ChatToolSpec>;
}

export type ChatToolSpecFactories = ReturnType<typeof createToolSpecFactories>;

function selectToolNames({
  preset,
  include,
  exclude,
}: ListChatToolsOptions): ChatToolName[] {
  const allowed = preset ? resolvePresetTools(preset) : null;
  const included = include === undefined ? null : new Set(include);
  const excluded = exclude === undefined ? null : new Set(exclude);
  return ALL_TOOLS.filter(
    (name) =>
      (!allowed || allowed.has(name)) &&
      (!included || included.has(name)) &&
      !excluded?.has(name)
  );
}

/**
 * Preview the tools selected by either SDK without a Chat instance.
 * Reports built-in approval defaults, before `requireApproval` or `overrides`.
 */
export function listChatTools(
  options: ListChatToolsOptions = {}
): ChatToolInfo[] {
  return selectToolNames(options).map((name) => ({
    name,
    needsApprovalByDefault: APPROVAL_TOOLS.some((tool) => tool === name),
  }));
}

/** Build only the selected specs, once each in canonical tool order. */
export function selectToolSpecs(
  options: ChatToolsBaseOptions,
  caller: string
): [ChatToolName, ChatToolSpec][] {
  const factories = createToolSpecFactories(options, caller);
  return selectToolNames(options).map((name) => [name, factories[name]()]);
}
