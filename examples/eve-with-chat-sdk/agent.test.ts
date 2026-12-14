import type { HookContext } from "eve/hooks";
import { afterEach, expect, it, vi } from "vitest";
import slack, { slackUserAuth } from "./agent/channels/slack";
import lifecycle from "./agent/hooks/weekly-issues";
import preferences from "./agent/memory/preferences";
import schedule from "./agent/schedules/weekly-issues";

afterEach(() => {
  vi.unstubAllEnvs();
});

function digest(channelId?: string, userId?: string) {
  vi.stubEnv("SLACK_DIGEST_CHANNEL_ID", channelId);
  vi.stubEnv("SLACK_DIGEST_USER_ID", userId);
  const send = vi.fn().mockResolvedValue({});
  const to = vi.fn().mockReturnValue({ send });
  const waitUntil = vi.fn();
  schedule.run({ to, waitUntil, appAuth: slackUserAuth("not-the-owner") });
  return { send, to, waitUntil };
}

it("leaves the digest off without configuration and rejects partial or DM targets", () => {
  expect(digest().to).not.toHaveBeenCalled();
  expect(digest(" ", " ").to).not.toHaveBeenCalled();
  expect(() => digest("C123")).toThrow("SLACK_DIGEST_USER_ID");
  expect(() => digest("D123", "U123")).toThrow("SLACK_DIGEST_CHANNEL_ID");
  expect(() => digest("C123:456", "U123")).toThrow("SLACK_DIGEST_CHANNEL_ID");
});

it("uses the configured member's Linear identity and posts at the channel root", () => {
  const { send, to, waitUntil } = digest(" C123\n", "U123\n");
  const threadId = "slack:C123:";
  expect(to).toHaveBeenCalledWith(slack, { adapterName: "slack", threadId });
  expect(send).toHaveBeenCalledWith(expect.any(String), {
    auth: {
      ...slackUserAuth("U123"),
      attributes: { weeklyIssuesThread: threadId },
    },
  });
  expect(waitUntil).toHaveBeenCalledWith(send.mock.results[0].value);
});

it.each([
  "turn.paused",
  "turn.settled",
] as const)("ends only the weekly digest session on %s", (event) => {
  const end = vi.fn();
  const handle = lifecycle.events[event] as (
    event: unknown,
    ctx: {
      end: HookContext["end"];
      session: Pick<HookContext["session"], "schedule">;
    }
  ) => void;
  handle({ type: event }, { end, session: {} });
  handle(
    { type: event },
    { end, session: { schedule: { definition: "daily-report" } } }
  );
  expect(end).not.toHaveBeenCalled();
  handle(
    { type: event },
    {
      end,
      session: { schedule: { definition: "weekly-issues" } },
    }
  );
  expect(end).toHaveBeenCalledOnce();
});

it("separates DM preferences by user and never recalls them in a shared channel", () => {
  function scope(userId: string, type: "direct" | "shared") {
    const current = slackUserAuth(userId);
    return preferences.scope({
      abortSignal: new AbortController().signal,
      session: { id: "session", auth: { current, initiator: current } },
      channel: { kind: "channel:slack", metadata: {} },
      conversation: {
        audience: "private",
        channel: { kind: "channel:slack" },
        environment: "production",
        principalType: "user",
        space: { type, id: "slack:test" },
      },
    });
  }
  expect(scope("U123", "direct")).toBeTruthy();
  expect(scope("U123", "direct")).not.toEqual(scope("U456", "direct"));
  expect(scope("U123", "shared")).toBeNull();
});
