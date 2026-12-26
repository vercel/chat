import type { Adapter, Thread } from "chat";
import { describe, expect, it } from "vitest";

interface StoredMessage {
  id: string;
  text: string;
}

export interface MessageLifecycleContractDescriptor {
  name: string;
  /** Read this bot's replies in send order from the platform, not the SDK cache. */
  read: () => readonly StoredMessage[] | Promise<readonly StoredMessage[]>;
  /** Return an isolated thread with no previous replies from this bot. */
  thread: () => Thread | Promise<Thread>;
}

/** Verify that editing and deleting one reply leaves its sibling intact. */
export function messageLifecycleContract({
  name,
  thread,
  read,
}: MessageLifecycleContractDescriptor): void {
  describe(`message lifecycle (${name})`, () => {
    it("posts, edits, and deletes only the targeted reply", async () => {
      const target = await thread();
      expect(await read()).toEqual([]);
      const draft = await target.post("draft");
      const sibling = await target.post("keep");
      expect(draft.threadId).toBe(target.id);
      expect(sibling.threadId).toBe(target.id);
      const draftId = draft.id;
      expect(draftId).toBeTruthy();
      expect(sibling.id).toBeTruthy();
      expect(sibling.id).not.toBe(draftId);
      const untouched = { id: sibling.id, text: "keep" };
      expect(await read()).toEqual([{ id: draftId, text: "draft" }, untouched]);

      const edited = await draft.edit("final");
      expect(edited.id).toBe(draftId);
      expect(edited.threadId).toBe(target.id);
      expect(await read()).toEqual([{ id: draftId, text: "final" }, untouched]);

      await edited.delete();
      expect(await read()).toEqual([untouched]);
    });
  });
}

type Operation =
  | "editMessage"
  | "deleteMessage"
  | "addReaction"
  | "removeReaction";
type MessageAdapter = Pick<Adapter, Operation>;

export interface UnsupportedMessageContractDescriptor {
  createAdapter: () => MessageAdapter | Promise<MessageAdapter>;
  error: new (...args: never[]) => Error;
  messageId: string;
  name: string;
  /** Expected rejection reason per unsupported method. Omit supported methods. */
  reasons: Partial<Record<Operation, string | RegExp>>;
  threadId: string;
}

/** Require an operation-specific rejection, not an unrelated validation or transport error. */
export function unsupportedMessageContract({
  name,
  createAdapter,
  threadId,
  messageId,
  error,
  reasons,
}: UnsupportedMessageContractDescriptor): void {
  const calls = {
    editMessage: (adapter) =>
      adapter.editMessage(threadId, messageId, "Updated"),
    deleteMessage: (adapter) => adapter.deleteMessage(threadId, messageId),
    addReaction: (adapter) =>
      adapter.addReaction(threadId, messageId, "thumbsup"),
    removeReaction: (adapter) =>
      adapter.removeReaction(threadId, messageId, "thumbsup"),
  } satisfies Record<Operation, (adapter: MessageAdapter) => Promise<unknown>>;
  const operations = Object.keys(calls) as Operation[];
  if (
    !operations.some((op) => reasons[op]) ||
    operations.some((op) => reasons[op] === "")
  ) {
    throw new Error(
      `unsupportedMessageContract(${name}): supply a rejection reason`
    );
  }
  describe(`unsupported messages (${name})`, () => {
    for (const operation of operations) {
      const reason = reasons[operation];
      if (reason !== undefined) {
        it(`rejects ${operation}`, async () => {
          const result = calls[operation](await createAdapter());
          await expect(result).rejects.toBeInstanceOf(error);
          await expect(result).rejects.toThrow(reason);
        });
      }
    }
  });
}
