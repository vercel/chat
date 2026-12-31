import { describe, expect, it } from "vitest";
import { collectContractTests, getCase } from "./contract-harness";
import type { ThreadIdContractDescriptor } from "./thread-id-contract";

interface FakeThread {
  channel: string;
  thread: string;
}

const descriptor = {
  name: "fake",
  encode: (decoded) => `fake:${decoded.channel}:${decoded.thread}`,
  decode: (id) => {
    const [prefix, channel, thread] = id.split(":");
    if (prefix !== "fake") {
      throw new TypeError("Invalid prefix");
    }
    if (!(channel && thread)) {
      throw new RangeError("Missing thread data");
    }
    return { channel, thread };
  },
  cases: [
    { decoded: { channel: "C1", thread: "T1" }, encoded: "fake:C1:T1" },
    { decoded: { channel: "C2", thread: "T2" } },
  ],
  invalidIds: [
    ["other:C1:T1", TypeError],
    ["fake:C1", "Missing thread data"],
  ],
  channelIdFromThreadId: {
    fn: (id) => id.split(":").slice(0, 2).join(":"),
    cases: [
      ["fake:C1:T1", "fake:C1"],
      ["fake:C2:T2", "fake:C2"],
    ],
  },
  isDM: {
    fn: (id) => id.includes(":D"),
    dmThreadId: "fake:D1:T1",
    nonDmThreadId: "fake:C1:T1",
  },
} satisfies ThreadIdContractDescriptor<FakeThread>;

const PREFIX = "prefixes encoded thread ids with the adapter name";
const ROUND_TRIP = "round-trips decode(encode(x))";
const PINNED = "matches pinned encoded strings";
const WRONG_PREFIX = 'rejects malformed thread ID "other:C1:T1"';
const MISSING_THREAD = 'rejects malformed thread ID "fake:C1"';
const CHANNEL = 'derives the channel ID for "fake:C1:T1"';
const SECOND_CHANNEL = 'derives the channel ID for "fake:C2:T2"';
const DM = "distinguishes DM from non-DM threads";

function collect(overrides: Partial<ThreadIdContractDescriptor<FakeThread>>) {
  return collectContractTests(
    () => import("./thread-id-contract"),
    ({ threadIdContract }) => threadIdContract({ ...descriptor, ...overrides })
  );
}

describe("threadIdContract", () => {
  it("passes every case for a compliant codec", async () => {
    const tests = await collect({});
    expect([...tests.keys()]).toEqual([
      PREFIX,
      ROUND_TRIP,
      PINNED,
      WRONG_PREFIX,
      MISSING_THREAD,
      CHANNEL,
      SECOND_CHANNEL,
      DM,
    ]);
    for (const run of tests.values()) {
      await run();
    }
  });

  it("fails when encoded ids lack the adapter prefix", async () => {
    const tests = await collect({
      encode: (decoded) => `other:${decoded.channel}:${decoded.thread}`,
    });
    await expect(getCase(tests, PREFIX)()).rejects.toThrow(
      'expected "other:C1:T1" to start with "fake:"'
    );
  });

  it("fails when decode loses information", async () => {
    const tests = await collect({
      decode: (id) => ({ channel: id.split(":")[1], thread: "" }),
    });
    await expect(getCase(tests, ROUND_TRIP)()).rejects.toMatchObject({
      actual: { thread: "" },
      expected: { thread: "T1" },
    });
  });

  it("fails when an encoded id drifts from its pinned string", async () => {
    const tests = await collect({
      cases: [{ decoded: { channel: "C1", thread: "T1" }, encoded: "fake:C1" }],
    });
    await expect(getCase(tests, PINNED)()).rejects.toMatchObject({
      actual: "fake:C1:T1",
      expected: "fake:C1",
    });
  });

  it("fails when the decoder accepts a malformed ID", async () => {
    const tests = await collect({
      decode: () => ({ channel: "C1", thread: "" }),
    });
    await expect(getCase(tests, MISSING_THREAD)()).rejects.toThrow(
      "to throw an error"
    );
  });

  it("checks the error class or message specified for each ID", async () => {
    const tests = await collect({
      decode: () => {
        throw new Error("Invalid prefix");
      },
    });
    await expect(getCase(tests, WRONG_PREFIX)()).rejects.toThrow("TypeError");
    await expect(getCase(tests, MISSING_THREAD)()).rejects.toThrow(
      "Missing thread data"
    );
  });

  it("fails when distinct channels collapse to a single ID", async () => {
    const tests = await collect({
      channelIdFromThreadId: {
        ...descriptor.channelIdFromThreadId,
        fn: () => "fake:C1",
      },
    });
    await getCase(tests, CHANNEL)();
    await expect(getCase(tests, SECOND_CHANNEL)()).rejects.toMatchObject({
      actual: "fake:C1",
      expected: "fake:C2",
    });
  });

  it("omits decode errors and channel checks unless supplied", async () => {
    const tests = await collect({
      invalidIds: undefined,
      channelIdFromThreadId: undefined,
    });
    expect([...tests.keys()]).toEqual([PREFIX, ROUND_TRIP, PINNED, DM]);
  });

  it("fails when isDM misclassifies a thread", async () => {
    const tests = await collect({
      isDM: {
        fn: () => true,
        dmThreadId: "fake:D1:T1",
        nonDmThreadId: "fake:C1:T1",
      },
    });
    await expect(getCase(tests, DM)()).rejects.toMatchObject({
      actual: true,
      expected: false,
    });
  });

  it("does not register the pinned-string case when nothing is pinned", async () => {
    const tests = await collect({
      cases: [{ decoded: { channel: "C1", thread: "T1" } }],
    });
    expect(tests.has(PINNED)).toBe(false);
  });

  it("rejects empty optional checks instead of silently skipping them", async () => {
    await expect(collect({ invalidIds: [] })).rejects.toThrow(
      "omit empty optional cases"
    );
    await expect(
      collect({
        channelIdFromThreadId: {
          ...descriptor.channelIdFromThreadId,
          cases: [],
        },
      })
    ).rejects.toThrow("omit empty optional cases");
  });

  it("rejects a descriptor with no cases", async () => {
    await expect(collect({ cases: [] })).rejects.toThrow(
      "threadIdContract(fake): pass at least one case"
    );
  });
});
