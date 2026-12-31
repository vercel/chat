import { createMockLogger } from "@chat-adapter/tests";
import { describe, expect, it, vi } from "vitest";
import { SlackAdapter } from "./index";

const recipient = { recipientUserId: "U123", recipientTeamId: "T123" };
const session = "slack:C123:";

class TestAdapter extends SlackAdapter {
  readonly slackChat = this._client.chat;
}

function setup(replyThread?: string) {
  const botToken = vi.fn(async () => "xoxb-test-token");
  const logger = createMockLogger();
  const adapter = new TestAdapter({
    botToken,
    signingSecret: "test-signing-secret",
    logger,
  });
  Object.defineProperty(adapter, "streamRepairClient", {
    value: { chat: adapter.slackChat },
  });
  const controller = new AbortController();
  const userStop = stopReason();
  Object.defineProperty(adapter, "codeChannels", {
    value: {
      assertRunning: () => controller.signal.throwIfAborted(),
      isActive: (channel: string) => channel === "C123",
      isSession: async (channel: string) => channel === "C123",
      replyThread: () => replyThread,
      signal: () => controller.signal,
      trackProcessing: () => undefined,
      userStopped: () => userStop,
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
  const append = vi.spyOn(adapter.slackChat, "appendStream");
  return {
    adapter,
    append,
    botToken,
    logger,
    controller,
    start,
    stop,
    post,
    endTyping,
    userStop,
  };
}

async function* text() {
  yield "hello";
}

function expiredStreamError() {
  return Object.assign(new Error("message_not_in_streaming_state"), {
    code: "slack_webapi_platform_error",
    data: { error: "message_not_in_streaming_state" },
  });
}

/** The reason Chat sets on a turn signal, naming what stopped the turn. */
function stopReason(turnAbort?: { id?: string; type: string }) {
  return Object.assign(
    new DOMException("The turn was stopped", "AbortError"),
    turnAbort ? { turnAbort } : {}
  );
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

  it.each([
    true,
    false,
  ])("checks for cancellation between start and stop during length rotation (buffered: %s)", async (buffered) => {
    const { adapter, controller, start, stop, post } = setup();
    start.mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, ts: "123.456" };
    });
    async function* reply() {
      if (buffered) {
        yield "hi\n";
      }
      yield "x".repeat(15_000);
    }

    await expect(
      adapter.stream(session, reply(), recipient)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(start).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("does not resend a short reply that Slack finalized before the stop call", async () => {
    const { adapter, start, stop, post } = setup();
    const update = vi
      .spyOn(adapter.slackChat, "update")
      .mockResolvedValue({ ok: true });
    stop.mockRejectedValueOnce(expiredStreamError());
    const result = await adapter.stream(session, text(), recipient);
    expect(result?.id).toBe("123.456");
    expect(result?.messageIds).toEqual(["123.456"]);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      channel: "C123",
      ts: "123.456",
      token: "xoxb-test-token",
      markdown_text: "hello",
    });
    expect(start).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    "channel",
    "signal",
  ])("skips token resolution and cleanup when %s stops an expiring rotation", async (source) => {
    const { adapter, botToken, controller, logger, stop } = setup();
    const external = new AbortController();
    const reason = stopReason({ type: "turn" });
    const update = vi
      .spyOn(adapter.slackChat, "update")
      .mockResolvedValue({ ok: true });
    stop.mockImplementationOnce(async () => {
      const target = source === "channel" ? controller : external;
      target.abort(reason);
      throw expiredStreamError();
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    async function* longReply() {
      yield `${"x".repeat(300)}\n`;
      clock.mockReturnValue(now + 600_001);
      yield "next paragraph\n\n";
    }
    try {
      await expect(
        adapter.stream(session, longReply(), {
          ...recipient,
          signal: external.signal,
        })
      ).rejects.toBe(reason);
      expect(botToken).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ session_status: "processing" })
      );
      expect(update).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    true,
    false,
  ])("does not stop an expired segment again on turn abort during repair (success: %s)", async (success) => {
    const { adapter, stop, endTyping, logger } = setup();
    const controller = new AbortController();
    const reason = stopReason({ type: "turn" });
    stop.mockRejectedValueOnce(expiredStreamError());
    vi.spyOn(adapter.slackChat, "update").mockImplementationOnce(async () => {
      controller.abort(reason);
      if (!success) {
        throw new Error("repair failed");
      }
      return { ok: true };
    });
    await expect(
      adapter.stream(session, text(), {
        ...recipient,
        signal: controller.signal,
      })
    ).rejects.toBe(reason);
    expect(stop).toHaveBeenCalledOnce();
    expect(endTyping).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  async function interrupt(reason: DOMException) {
    const context = setup();
    async function* interrupted() {
      // Long enough for the Slack SDK to start the stream.
      yield `${"x".repeat(300)}\n\n`;
      // Short enough for the Slack SDK to keep in its buffer.
      yield "buffered when the turn stopped\n\n";
      context.controller.abort(reason);
      yield "more";
    }
    const failure: unknown = await context.adapter
      .stream(session, interrupted(), recipient)
      .catch((error) => error);
    return { ...context, failure };
  }

  it("closes a started stream when the turn is stopped outside the channel", async () => {
    const reason = stopReason({ type: "turn" });
    const { failure, start, stop, post } = await interrupt(reason);
    expect(failure).toBe(reason);
    expect(start).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    // The exact arguments: no buffered text goes out with the stop.
    expect(stop).toHaveBeenCalledWith({
      channel: "C123",
      session_status: "active",
      token: "xoxb-test-token",
      ts: "123.456",
    });
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    [stopReason({ type: "scope", id: "code:C123" })],
    [stopReason()],
  ])("leaves a started stream to Slack for a stop in the channel or an unknown source (%#)", async (reason) => {
    const { failure, start, stop, post } = await interrupt(reason);
    expect(failure).toBe(reason);
    expect(start).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ["text", `${"y".repeat(300)}\n\n`],
    [
      "a task update",
      {
        type: "task_update" as const,
        id: "task-1",
        title: "Run the tests",
        status: "in_progress" as const,
      },
    ],
  ])("reports the user's stop when Slack rejects %s after Stop", async (_kind, next) => {
    const { adapter, append, start, stop, post, userStop } = setup();
    append.mockRejectedValue(
      Object.assign(new Error("stopped_by_user"), {
        code: "slack_webapi_platform_error",
        data: { error: "stopped_by_user" },
      })
    );
    async function* reply() {
      // Long enough for the Slack SDK to start the stream.
      yield `${"x".repeat(300)}\n\n`;
      yield next;
      yield "more text that must not be sent";
    }
    await expect(adapter.stream(session, reply(), recipient)).rejects.toBe(
      userStop
    );
    expect(start).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
