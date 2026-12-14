import { mockLogger } from "@chat-adapter/tests";
import { describe, expect, it, vi } from "vitest";
import { SlackAdapter } from "./index";

const recipient = { recipientUserId: "U123", recipientTeamId: "T123" };
const session = "slack:C123:";

class TestAdapter extends SlackAdapter {
  readonly slackChat = this._client.chat;
}

function setup(replyThread?: string) {
  const adapter = new TestAdapter({
    botToken: "xoxb-test-token",
    signingSecret: "test-signing-secret",
    logger: mockLogger,
  });
  const controller = new AbortController();
  Object.defineProperty(adapter, "codeChannels", {
    value: {
      isActive: (channel: string) => channel === "C123",
      replyThread: () => replyThread,
      signal: () => controller.signal,
    },
  });
  // Exercise the SDK's buffering and request construction, not a mock streamer.
  const start = vi
    .spyOn(adapter.slackChat, "startStream")
    .mockResolvedValue({ ok: true, ts: "123.456" });
  const stop = vi
    .spyOn(adapter.slackChat, "stopStream")
    .mockResolvedValue({ ok: true, ts: "123.456" });
  const post = vi
    .spyOn(adapter, "postMessage")
    .mockResolvedValue({ id: "fallback", threadId: session, raw: {} });
  const endTyping = vi.spyOn(adapter, "endTyping").mockResolvedValue(undefined);
  return { adapter, controller, start, stop, post, endTyping };
}

async function* text() {
  yield "hello";
}

describe("Slack Code streaming", () => {
  it("streams at the channel root without agentView", async () => {
    const { adapter, start, stop } = setup();
    const result = await adapter.stream(session, text(), recipient);
    expect(result?.id).toBe("123.456");
    expect(start.mock.calls[0]?.[0]).not.toHaveProperty("thread_ts");
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C123",
        recipient_user_id: "U123",
        recipient_team_id: "T123",
        chunks: [{ type: "markdown_text", text: "hello" }],
      })
    );
    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({ session_status: "active" })
    );
  });

  it.each([
    [session, "100.001"],
    [`${session}200.002`, "200.002"],
  ])("retains the reply target for %s", async (threadId, expected) => {
    const { adapter, start, stop } = setup("100.001");
    await adapter.stream(threadId, text(), {
      ...recipient,
      sessionStatus: "suspended",
    });
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: expected })
    );
    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({ session_status: "suspended" })
    );
  });

  it("requires recipients and leaves ordinary channels on fallback", async () => {
    const { adapter, start } = setup();
    await expect(adapter.stream(session, text())).resolves.toBeNull();
    await expect(
      adapter.stream("slack:C999:", text(), recipient)
    ).resolves.toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it("drops buffered text when a stop ends the source cleanly", async () => {
    const { adapter, controller, start, stop, post, endTyping } = setup();
    async function* interrupted() {
      yield "partial\n";
      controller.abort();
    }
    await expect(
      adapter.stream(session, interrupted(), recipient)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(endTyping).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false,
  ])("skips fallback and final status on abort during start (success: %s)", async (success) => {
    const { adapter, start, stop, post, endTyping } = setup();
    const controller = new AbortController();
    start.mockImplementationOnce(async () => {
      controller.abort();
      if (!success) {
        throw new Error("stream unavailable");
      }
      return { ok: true, ts: "123.456" };
    });
    await expect(
      adapter.stream(session, text(), {
        ...recipient,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(stop).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(endTyping).not.toHaveBeenCalled();
  });
});
