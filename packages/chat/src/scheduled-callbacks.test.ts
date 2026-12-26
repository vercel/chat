import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeCallbackValue } from "./callback-url";
import { Actions, Button, Card, Section } from "./cards";
import { Chat } from "./chat";
import { createMockAdapter, createMockState } from "./mock-adapter";
import { NotImplementedError } from "./types";

const DAY = 86_400_000;
const now = Date.parse("2026-01-01T00:00:00Z");
const callbackUrl = "https://example.com/approve";
const card = Card({
  children: [
    Section([
      Actions([Button({ id: "approve", label: "Approve", callbackUrl })]),
    ]),
  ],
});

describe.each([
  { type: "thread", id: "slack:C123:123.456" },
  { type: "channel", id: "slack:C123" },
] as const)("$type scheduled callbacks", ({ type, id }) => {
  beforeEach(() => {
    vi.useFakeTimers({ now });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const adapter = createMockAdapter();
    const state = createMockState();
    const chat = new Chat({
      userName: "bot",
      adapters: { slack: adapter },
      state,
    });
    return { adapter, state, target: chat[type](id) };
  }

  it("rejects unsupported scheduling without storing callbacks", async () => {
    const { target, state } = setup();
    await expect(
      target.schedule(card, { postAt: new Date(now + DAY) })
    ).rejects.toThrow(NotImplementedError);
    expect(state.set).not.toHaveBeenCalled();
  });

  it.each([
    { delay: 10 * DAY, wrapped: false, ttl: 17 * DAY },
    { delay: 32_123, wrapped: true, ttl: 7 * DAY + 32_123 },
    { delay: -DAY, wrapped: false, ttl: 7 * DAY },
    { delay: Number.NaN, wrapped: true, ttl: 7 * DAY },
  ])("sets a $ttl ms callback TTL for delay $delay (wrapped: $wrapped)", async ({
    delay,
    wrapped,
    ttl,
  }) => {
    const postAt = new Date(now + delay);
    const { adapter, state, target } = setup();
    const schedule = vi.fn().mockResolvedValue({ scheduledMessageId: "Q1" });
    adapter.scheduleMessage = schedule;
    await target.schedule(wrapped ? { card } : card, { postAt });

    expect(schedule).toHaveBeenCalledExactlyOnceWith(id, expect.anything(), {
      postAt,
    });
    const [, sent] = schedule.mock.calls[0];
    const sentCard = wrapped ? sent.card : sent;
    const button = sentCard.children[0].children[0].children[0];
    const { callbackToken } = decodeCallbackValue(button.value);
    expect(button.callbackUrl).toBeUndefined();
    expect(callbackToken).toBeTruthy();
    expect(state.set).toHaveBeenCalledExactlyOnceWith(
      `chat:callback:${callbackToken}`,
      expect.objectContaining({
        actionId: "approve",
        url: callbackUrl,
        scope: { id, type },
      }),
      ttl
    );
  });
});
