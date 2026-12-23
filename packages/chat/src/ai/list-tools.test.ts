import { describe, expect, it } from "vitest";
import { Chat } from "../chat";
import { createMockAdapter, createMockState } from "../mock-adapter";
import { createChatTools, listChatTools } from "./index";
import {
  createTanStackTools,
  listChatTools as listTanStackTools,
} from "./tanstack";

describe("listChatTools", () => {
  it("previews the selected tools in SDK order without a Chat instance", () => {
    expect(
      listChatTools({
        preset: ["messenger", "reader"],
        include: [
          "postMessage",
          "getUser",
          "isThreadSubscribed",
          "postMessage",
          "fetchThread",
          "deleteMessage",
        ],
        exclude: ["fetchThread"],
      })
    ).toEqual([
      { name: "isThreadSubscribed", needsApprovalByDefault: false },
      { name: "getUser", needsApprovalByDefault: true },
      { name: "postMessage", needsApprovalByDefault: true },
    ]);
    expect(listChatTools({ include: [] })).toEqual([]);
    expect(
      listTanStackTools({
        preset: "messenger",
        include: ["isThreadSubscribed"],
      })
    ).toEqual([]);
  });

  it.each([
    undefined,
    "reader",
    "messenger",
    "moderator",
  ] as const)("matches both factories' names and approval defaults for %s", (preset) => {
    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: createMockAdapter("slack") },
      state: createMockState(),
    });
    const ai = createChatTools({ chat, preset });
    const tanstack = createTanStackTools({ chat, preset });
    const expected = Object.entries(ai).map(([name, tool]) => ({
      name,
      needsApprovalByDefault: tool.needsApproval === true,
    }));
    expect(listChatTools({ preset })).toEqual(expected);
    expect(listTanStackTools({ preset })).toEqual(
      tanstack.map(({ name, needsApproval }) => ({
        name,
        needsApprovalByDefault: needsApproval === true,
      }))
    );
  });
});
