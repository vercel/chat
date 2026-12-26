import { describe, expect, it } from "vitest";

/**
 * A decoded thread descriptor paired with the adapter that produced it. The
 * `encoded` field is optional: when present the contract also pins the exact
 * encoded string, otherwise it only asserts the decode(encode(x)) round-trip.
 */
export interface ThreadIdCase<TDecoded> {
  decoded: TDecoded;
  encoded?: string;
}

type DecodeError = string | RegExp | (new (...args: never[]) => Error);

/**
 * Per-adapter hooks the {@link threadIdContract} runner needs.
 *
 * `encode`/`decode` should delegate to the adapter's `encodeThreadId` /
 * `decodeThreadId` (wrap in arrows so `this` binds correctly).
 */
export interface ThreadIdContractDescriptor<TDecoded> {
  /** Sample descriptors to round-trip. */
  cases: readonly ThreadIdCase<TDecoded>[];
  /** Pair each input thread ID with the channel ID the adapter should return. */
  channelIdFromThreadId?: {
    fn: (id: string) => string;
    cases: readonly (readonly [threadId: string, channelId: string])[];
  };
  /** Decode a thread-id string back into a descriptor. */
  decode: (id: string) => TDecoded;
  /** Encode a decoded thread descriptor into a thread-id string. */
  encode: (decoded: TDecoded) => string;
  /** Malformed IDs and the error class, message substring, or pattern `decode` must throw. */
  invalidIds?: readonly (readonly [id: string, error: DecodeError])[];
  /**
   * Optional DM detection check: an `isDM` function plus a DM thread id
   * (expected `true`) and a non-DM thread id (expected `false`).
   */
  isDM?: {
    fn: (id: string) => boolean;
    dmThreadId: string;
    nonDmThreadId: string;
  };
  /** Label + expected thread-id prefix (the `{adapter}` in `{adapter}:...`). */
  name: string;
}

/**
 * Shared Vitest suite for an adapter's thread-id codec.
 *
 * Checks round trips, adapter prefixes, and any pinned encodings. Add
 * `invalidIds`, `channelIdFromThreadId`, or `isDM` to check decode errors,
 * channel routing, or DM detection independently.
 *
 * ```ts
 * threadIdContract({
 *   name: "github",
 *   encode: (d) => adapter.encodeThreadId(d),
 *   decode: (id) => adapter.decodeThreadId(id),
 *   cases: [{ decoded: { owner: "acme", repo: "app", prNumber: 1, type: "pr" } }],
 *   invalidIds: [["github:invalid", "Invalid GitHub thread ID format"]],
 *   channelIdFromThreadId: {
 *     fn: (id) => adapter.channelIdFromThreadId(id),
 *     cases: [["github:acme/app:1", "github:acme/app"]],
 *   },
 * });
 * ```
 */
export function threadIdContract<TDecoded>(
  descriptor: ThreadIdContractDescriptor<TDecoded>
): void {
  if (descriptor.cases.length === 0) {
    throw new Error(
      `threadIdContract(${descriptor.name}): pass at least one case`
    );
  }
  if (
    descriptor.invalidIds?.length === 0 ||
    descriptor.channelIdFromThreadId?.cases.length === 0
  ) {
    throw new Error(
      `threadIdContract(${descriptor.name}): omit empty optional cases`
    );
  }
  const prefix = `${descriptor.name}:`;
  const pinnedCases = descriptor.cases.filter(
    (testCase) => testCase.encoded !== undefined
  );

  describe(`thread id contract (${descriptor.name})`, () => {
    it("prefixes encoded thread ids with the adapter name", () => {
      for (const testCase of descriptor.cases) {
        const encoded = descriptor.encode(testCase.decoded);
        expect(
          encoded.startsWith(prefix),
          `expected "${encoded}" to start with "${prefix}"`
        ).toBe(true);
      }
    });

    it("round-trips decode(encode(x))", () => {
      for (const testCase of descriptor.cases) {
        expect(descriptor.decode(descriptor.encode(testCase.decoded))).toEqual(
          testCase.decoded
        );
      }
    });

    if (pinnedCases.length > 0) {
      it("matches pinned encoded strings", () => {
        for (const testCase of pinnedCases) {
          expect(descriptor.encode(testCase.decoded)).toBe(testCase.encoded);
        }
      });
    }

    for (const [id, error] of descriptor.invalidIds ?? []) {
      it(`rejects malformed thread ID "${id}"`, () => {
        expect(() => descriptor.decode(id)).toThrow(error);
      });
    }

    if (descriptor.channelIdFromThreadId) {
      const { fn, cases } = descriptor.channelIdFromThreadId;
      for (const [threadId, channelId] of cases) {
        it(`derives the channel ID for "${threadId}"`, () => {
          expect(fn(threadId)).toBe(channelId);
        });
      }
    }

    if (descriptor.isDM) {
      const { fn, dmThreadId, nonDmThreadId } = descriptor.isDM;
      it("distinguishes DM from non-DM threads", () => {
        expect(fn(dmThreadId)).toBe(true);
        expect(fn(nonDmThreadId)).toBe(false);
      });
    }
  });
}
