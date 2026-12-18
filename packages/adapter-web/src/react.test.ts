import { useChat as useChatRaw } from "@ai-sdk/react";
import { expect, it, vi } from "vitest";
import { useChat } from "./react";

// Capture the options at the SDK boundary. React SDK 3 distinguishes
// an absent id from a present id whose value is undefined.
vi.mock("@ai-sdk/react", () => ({ useChat: vi.fn(() => ({})) }));
vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useEffect: vi.fn(),
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => ({ current }),
  useState: (value: unknown) => [value, vi.fn()],
}));

it("omits an undefined id from the options passed to the AI SDK", () => {
  useChat({ id: undefined });
  const [options] = vi.mocked(useChatRaw).mock.calls.at(-1) ?? [];
  expect(options).toHaveProperty("transport");
  expect(options).not.toHaveProperty("id");
});

it("forwards an explicit id and prefers threadId when both are set", () => {
  useChat({ id: "fallback" });
  expect(useChatRaw).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "fallback" })
  );
  useChat({ id: "fallback", threadId: "preferred" });
  expect(useChatRaw).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "preferred" })
  );
});
