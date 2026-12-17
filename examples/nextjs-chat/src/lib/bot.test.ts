import { createWebAdapter } from "@chat-adapter/web";
import { Experimental_DecisionMockModelV4 } from "ai/test";
import { afterEach, assert, expect, it, vi } from "vitest";

vi.mock("./adapters", () => ({
  buildAdapters() {
    const web = createWebAdapter({
      userName: "mybot",
      getUser: () => ({ id: "user" }),
    });
    // Exercise subscribed channel routing over the local Web transport.
    vi.spyOn(web, "isDM").mockReturnValue(false);
    return { web };
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([
  { flag: undefined, mention: false, probability: 1, replies: false },
  { flag: "false", mention: false, probability: 1, replies: false },
  { flag: "true", mention: false, probability: 1, replies: true },
  { flag: "true", mention: false, probability: 0, replies: false },
  { flag: "true", mention: true, probability: 0, replies: true },
  { flag: undefined, mention: true, probability: 0, replies: true },
])("filters subscribed replies with ENABLE_DECISION_API=$flag, mention=$mention and probability=$probability", async ({
  flag,
  mention,
  probability,
  replies,
}) => {
  vi.stubEnv("ENABLE_DECISION_API", flag);
  vi.stubEnv("REDIS_URL", undefined);
  const decisionModel = vi.fn(
    () =>
      new Experimental_DecisionMockModelV4({
        doDecide: async () => ({
          answers: { match: { type: "boolean", probability } },
          warnings: [],
        }),
      })
  );
  vi.stubGlobal("AI_SDK_DEFAULT_PROVIDER", { decisionModel });
  const { bot } = await import("./bot");
  await bot.initialize();
  try {
    const thread = bot.thread("web:user:example");
    await thread.subscribe();
    const text = mention ? "@mybot disable AI" : "disable AI";
    const handle = bot.webhooks.web;
    assert.isDefined(handle);
    const response = await handle(
      new Request("http://localhost/api/chat", {
        method: "POST",
        body: JSON.stringify({
          id: "example",
          messages: [
            { id: "turn", role: "user", parts: [{ type: "text", text }] },
          ],
        }),
      })
    );
    const body = await response.text();
    expect(response.ok).toBe(true);
    expect(body).not.toContain('"type":"error"');
    expect(body.includes("AI mode disabled")).toBe(replies);
    expect(decisionModel).toHaveBeenCalledTimes(
      flag === "true" && !mention ? 1 : 0
    );
    expect(await thread.isSubscribed()).toBe(true);
  } finally {
    await bot.shutdown();
  }
});
