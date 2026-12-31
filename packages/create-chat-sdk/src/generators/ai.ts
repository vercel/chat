import { type CatalogAdapter, getFeatureSupport } from "@chat-adapter/catalog";
import type { AiProvider } from "../types.js";

const model = "anthropic/claude-sonnet-5";
const instructions =
  "Answer concisely. Use getCurrentTime for the current time in UTC.";

const history = `async function priorMessages(thread: Thread, message: Message) {
  // Some threads contain messages meant for different audiences.
  const { adapter } = thread;
  if (adapter.name === "gmail" || ("hasMixedThreadHistory" in adapter && adapter.hasMixedThreadHistory)) {
    return [];
  }

  try {
    const { messages } = await bot.history.thread.list(thread.id, { limit: 20 });
    // The adapter may already include the current message and even later replies.
    const index = messages.map((entry) => entry.id).lastIndexOf(message.id);
    return (index === -1 ? messages : messages.slice(0, index)).slice(-19);
  } catch {
    // Some installations don't have permission to read history.
    return [];
  }
}`;

const checkedStream = `async function* checkedStream(stream: AsyncIterable<StreamEvent>) {
  for await (const event of stream) {
    if (event.type === "error" || event.type === "RUN_ERROR") {
      throw new Error("The model could not generate a reply.");
    }
    yield event;
  }
}`;

export function bufferedAdapters(
  adapters: readonly CatalogAdapter[]
): string[] {
  return adapters
    .filter(
      (adapter) => getFeatureSupport(adapter, "editMessage").status === "no"
    )
    .map((adapter) => adapter.slug);
}

function delivery(buffered: string[]) {
  if (!buffered.length) {
    return "  await thread.post(checkedStream(stream));";
  }
  return `  // Without native streaming or edits, send one complete message.
  if (!thread.adapter.stream && ${JSON.stringify(buffered)}.includes(thread.adapter.name)) {
    let markdown = "";
    for await (const chunk of fromFullStream(checkedStream(stream))) {
      if (typeof chunk === "string") markdown += chunk;
    }
    if (!thread.signal.aborted && markdown.trim()) await thread.post({ markdown });
    return;
  }
  await thread.post(checkedStream(stream));`;
}

const register = `async function respond(thread: Thread, message: Message) {
  try {
    await generateReply(thread, message);
  } catch (cause) {
    if (thread.signal.aborted) return;
    // The Web adapter forwards error messages to the browser.
    if (thread.adapter.name !== "web") throw cause;
    throw new Error("The model could not generate a reply.", { cause });
  }
}

bot.onNewMention(async (thread, message) => {
  await thread.subscribe();
  await respond(thread, message);
});

bot.onSubscribedMessage(respond);
bot.onDirectMessage(respond);`;

const aiSdk = `const agent = new ToolLoopAgent({
  model: "${model}",
  instructions: "${instructions}",
  stopWhen: stepCountIs(3),
  tools: {
    getCurrentTime: tool({
      description: "Get the current UTC date and time.",
      inputSchema: z.object({}),
      execute: async () => new Date().toISOString(),
    }),
  },
});

async function generateReply(thread: Thread, message: Message) {
  const current = await toAiMessages([message]);
  if (!current.length || thread.signal.aborted) return;
  const history = await toAiMessages(await priorMessages(thread, message));
  if (thread.signal.aborted) return;

  const result = await agent.stream({
    prompt: [...history, ...current],
    abortSignal: thread.signal,
  });
  await postReply(thread, result.fullStream);
}`;

const tanstack = `const getCurrentTime = toolDefinition({
  name: "getCurrentTime",
  description: "Get the current UTC date and time.",
  inputSchema: z.object({}),
}).server(() => new Date().toISOString());

async function generateReply(thread: Thread, message: Message) {
  const { signal } = thread;
  const current = await toTanStackMessages([message]);
  if (!current.length || signal.aborted) return;
  const history = await toTanStackMessages(await priorMessages(thread, message));
  if (signal.aborted) return;

  const abortController = new AbortController();
  const stop = () => abortController.abort(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const stream = chat({
      threadId: thread.id,
      adapter: vercelGatewayText("${model}"),
      systemPrompts: ["${instructions}"],
      agentLoopStrategy: maxIterations(3),
      messages: [...history, ...current],
      tools: [getCurrentTime],
      abortController,
    });
    await postReply(thread, stream);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}`;

export const aiStarters = {
  "ai-sdk": {
    name: "AI SDK",
    dependencies: ["ai", "zod"],
    imports: [
      'import { stepCountIs, tool, ToolLoopAgent } from "ai";',
      'import { toAiMessages } from "chat/ai";',
    ],
    respond: aiSdk,
  },
  tanstack: {
    name: "TanStack AI",
    dependencies: ["@tanstack/ai", "@tanstack/ai-vercel-gateway", "zod"],
    imports: [
      'import { chat, maxIterations, toolDefinition } from "@tanstack/ai";',
      'import { vercelGatewayText } from "@tanstack/ai-vercel-gateway";',
      'import { toTanStackMessages } from "chat/ai/tanstack";',
    ],
    respond: tanstack,
  },
} satisfies Record<
  AiProvider,
  { name: string; dependencies: string[]; imports: string[]; respond: string }
>;

export function generateAiHandlers(
  respond: string,
  buffered: string[]
): string {
  const postReply = `async function postReply(thread: Thread, stream: AsyncIterable<StreamEvent>) {
${delivery(buffered)}
}`;
  return [history, checkedStream, postReply, respond, register].join("\n\n");
}
