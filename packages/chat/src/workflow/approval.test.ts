import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import {
  type CallbackReceipt,
  createCallbackReceipt,
  decodeCallbackValue,
} from "../callback-url";
import {
  Actions,
  type ActionsElement,
  Button,
  type ButtonElement,
  Card,
  type CardElement,
  CardLink,
  Chart,
  Divider,
  Field,
  Fields,
  LinkButton,
  Section,
  Table,
  Text,
  type TextElement,
} from "../cards";
import { Chat } from "../chat";
import { clearChatSingleton } from "../chat-singleton";
import { jsx } from "../jsx-runtime";
import {
  createMockAdapter,
  createMockState,
  type MockStateAdapter,
  mockLogger,
} from "../mock-adapter";
import { RadioSelect, Select, SelectOption, TextInput } from "../modals";
import { ThreadImpl } from "../thread";
import type { SentMessage, Thread } from "../types";

// Controllable stand-ins for the workflow primitives. `requestApproval` only
// touches createWebhook/sleep/FatalError, so the module mock keeps tests in-process
// without the workflow compiler.
const clickQueue: Request[] = [];
let clickWaiters: ((req: Request) => void)[] = [];
// Counts how often requestApproval asked the webhook for the next request,
// which tells a test that the previous request was fully handled.
let nextCalls = 0;
let disposed = false;
let sleepResolvers: (() => void)[] = [];

function deliver(request: Request): void {
  const waiter = clickWaiters.shift();
  if (waiter) {
    waiter(request);
  } else {
    clickQueue.push(request);
  }
}

function emitClick(payload: unknown): void {
  deliver(
    new Request("https://example.com/webhook/token-1", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  );
}

function elapseTimeout(): void {
  for (const resolve of sleepResolvers) {
    resolve();
  }
  sleepResolvers = [];
}

vi.mock("workflow", () => ({
  FatalError: class FatalError extends Error {},
  createWebhook: () => ({
    url: "https://example.com/webhook/token-1",
    token: "token-1",
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<Request>> {
          nextCalls += 1;
          const queued = clickQueue.shift();
          if (queued) {
            return Promise.resolve({ done: false, value: queued });
          }
          return new Promise((resolve) => {
            clickWaiters.push((value) => resolve({ done: false, value }));
          });
        },
      };
    },
    [Symbol.dispose]() {
      disposed = true;
    },
  }),
  sleep: () =>
    new Promise<void>((resolve) => {
      sleepResolvers.push(resolve);
    }),
}));

import {
  APPROVE_ACTION_ID,
  type ApprovalCardOptions,
  type BuildApprovalCardOptions,
  buildApprovalCard,
  buildResolvedCard,
  type CustomBuildApprovalCardOptions,
  type CustomRequestApprovalOptions,
  DENY_ACTION_ID,
  type RequestApprovalOptions,
  requestApproval,
} from "./index";

const WEBHOOK_URL = "https://example.com/webhook/token-1";
const THREAD_ID = "slack:C123:1700000000.000100";
const RECEIPT_KEY_PREFIX = "chat:callback-receipt:";
const ALICE = { id: "U_ALICE", name: "alice" };
const BOB = { id: "U_BOB", name: "bob" };
const MALLORY = { id: "U_MALLORY", name: "mallory" };
const CALLBACK_VALUE_PATTERN = /^__cb:/;
const NOT_CHAT_THREAD_ERROR = /requires a thread created by Chat SDK/;

let state: MockStateAdapter;

function createFakeThread() {
  const adapter = createMockAdapter("slack");
  const thread = new ThreadImpl({
    id: THREAD_ID,
    channelId: "slack:C123",
    adapter,
    stateAdapter: state,
  });
  const post = vi
    .spyOn(thread, "post")
    .mockImplementation(
      async () => ({ id: "card-msg-1" }) as unknown as SentMessage
    );
  const editMessage = adapter.editMessage as Mock;
  // Only verifyDecision and receipt cleanup read the state adapter, so its
  // call count shows whether a request reached a step.
  const getStateAdapter = vi.spyOn(thread, "getStateAdapter");
  return { thread, post, editMessage, getStateAdapter };
}

// What Chat stores for a verified click on the approval card.
function mintReceipt(
  overrides: Partial<CallbackReceipt> = {}
): Promise<string> {
  return createCallbackReceipt(state, {
    url: WEBHOOK_URL,
    actionId: APPROVE_ACTION_ID,
    user: ALICE,
    threadId: THREAD_ID,
    messageId: "card-msg-1",
    ...overrides,
  });
}

// What Chat POSTs to the webhook for a click; also what a forger can send.
function callbackBody(overrides: Record<string, unknown> = {}) {
  return {
    type: "action",
    actionId: APPROVE_ACTION_ID,
    user: ALICE,
    threadId: THREAD_ID,
    messageId: "card-msg-1",
    ...overrides,
  };
}

// Mirrors what Chat does on a verified button click: store a receipt, then
// POST the callback body carrying its nonce.
async function click(
  actionId: string,
  user: { id: string; name?: string } = ALICE
): Promise<string> {
  const receipt = await mintReceipt({ actionId, user });
  emitClick(callbackBody({ actionId, user, receipt }));
  return receipt;
}

function receiptKey(nonce: string): string {
  return `${RECEIPT_KEY_PREFIX}${nonce}`;
}

function trackSettled(pending: Promise<unknown>): { settled: boolean } {
  const status = { settled: false };
  pending.then(
    () => {
      status.settled = true;
    },
    () => {
      status.settled = true;
    }
  );
  return status;
}

interface ApprovalRun {
  editMessage: Mock;
  status: { settled: boolean };
}

function startApproval(
  options: RequestApprovalOptions | CustomRequestApprovalOptions = {
    title: "Deploy?",
  }
) {
  const fake = createFakeThread();
  const pending = requestApproval(fake.thread, options);
  return { ...fake, pending, status: trackSettled(pending) };
}

// Resolves once requestApproval has handled `send`'s request: either it went
// back to the webhook for another one, or it settled.
async function handle(run: ApprovalRun, send: () => void): Promise<void> {
  await vi.waitFor(() => {
    if (clickWaiters.length !== 1) {
      throw new Error("requestApproval is not waiting for a request");
    }
  });
  const before = nextCalls;
  send();
  await vi.waitFor(() => {
    if (nextCalls === before && !run.status.settled) {
      throw new Error("requestApproval has not handled the request");
    }
  });
}

const STILL_WAITING = {
  settled: false,
  finalized: false,
  rearmed: 0,
  disposed: false,
};

// Card edits that still carry buttons re-arm the pending card; edits without
// them finalize it.
function cardEdits(run: ApprovalRun, withButtons: boolean): CardElement[] {
  return run.editMessage.mock.calls
    .map(([, , card]) => card as CardElement)
    .filter((card) => (cardActions(card) !== undefined) === withButtons);
}

// Delivers a request and reports whether requestApproval acted on it.
async function sendForged(
  run: ApprovalRun,
  payload: unknown
): Promise<typeof STILL_WAITING> {
  await handle(run, () => emitClick(payload));
  return {
    settled: run.status.settled,
    finalized: cardEdits(run, false).length > 0,
    rearmed: cardEdits(run, true).length,
    disposed,
  };
}

// An unauthorized click re-arms the card once and leaves it pending.
const REARMED_ONCE = { ...STILL_WAITING, rearmed: 1 };

const APPROVED_BY_ALICE = {
  result: { approved: true, timedOut: false, user: ALICE },
  receiptLeft: false,
  resolvedCards: [["Approved by @alice."]],
};

// Delivers a legitimate approve click from alice, which proves the approval
// was still live after an ignored request.
async function approveAsAlice(
  run: ApprovalRun & { pending: Promise<unknown> }
): Promise<unknown> {
  const nonce = await mintReceipt();
  const editsBefore = run.editMessage.mock.calls.length;
  await handle(run, () => emitClick(callbackBody({ receipt: nonce })));
  if (!run.status.settled) {
    return { settled: false };
  }
  return {
    result: await run.pending,
    receiptLeft: state.cache.has(receiptKey(nonce)),
    // An authorized click must finalize the card, never re-arm it.
    resolvedCards: run.editMessage.mock.calls
      .slice(editsBefore)
      .map(([, , card]) =>
        cardActions(card as CardElement)
          ? "re-armed"
          : cardTexts(card as CardElement)
      ),
  };
}

function cardTexts(card: CardElement): string[] {
  return card.children
    .filter((child): child is TextElement => child.type === "text")
    .map((child) => child.content);
}

function cardActions(card: CardElement): ActionsElement | undefined {
  return card.children.find(
    (child): child is ActionsElement => child.type === "actions"
  );
}

function cardButtons(card: CardElement): ButtonElement[] {
  return (cardActions(card)?.children ?? []).filter(
    (child): child is ButtonElement => child.type === "button"
  );
}

beforeEach(() => {
  state = createMockState();
  clickQueue.length = 0;
  clickWaiters = [];
  nextCalls = 0;
  sleepResolvers = [];
  disposed = false;
});

describe("buildApprovalCard", () => {
  it("renders title, body, fields, and callback buttons", () => {
    const card = buildApprovalCard(
      {
        title: "Deploy v1.2.3?",
        subtitle: "Requested by alice",
        description: "Rolls out to production.",
        fields: { Version: "v1.2.3", Region: "iad1" },
      },
      "https://example.com/webhook/t"
    );

    expect(card.title).toBe("Deploy v1.2.3?");
    expect(card.subtitle).toBe("Requested by alice");
    expect(cardTexts(card)).toEqual([
      "Rolls out to production.",
      "**Version:** v1.2.3\n**Region:** iad1",
    ]);

    const actions = cardActions(card);
    expect(actions?.children).toHaveLength(2);
    const [approve, deny] = actions?.children ?? [];
    expect(approve).toMatchObject({
      type: "button",
      id: APPROVE_ACTION_ID,
      label: "Approve",
      style: "primary",
      callbackUrl: "https://example.com/webhook/t",
    });
    expect(deny).toMatchObject({
      type: "button",
      id: DENY_ACTION_ID,
      label: "Deny",
      style: "danger",
      callbackUrl: "https://example.com/webhook/t",
    });
  });

  it("honors custom button labels", () => {
    const card = buildApprovalCard(
      { title: "Ship it?", approveLabel: "Ship", denyLabel: "Abort" },
      "https://example.com/webhook/t"
    );
    const labels = cardActions(card)?.children.map((el) =>
      el.type === "button" ? el.label : undefined
    );
    expect(labels).toEqual(["Ship", "Abort"]);
  });

  it("sets deduplicated visibleTo from non-empty approvers without aliasing the caller array", () => {
    const approvers = ["U_ALICE", "U_BOB", "U_ALICE"];
    const cardOpts: BuildApprovalCardOptions = { title: "Deploy?", approvers };
    const restricted = buildApprovalCard(
      cardOpts,
      "https://example.com/webhook/t"
    );
    approvers.push("U_MALLORY");

    const buttons = cardButtons(restricted);
    expect(buttons.map((b) => b.visibleTo)).toEqual([
      ["U_ALICE", "U_BOB"],
      ["U_ALICE", "U_BOB"],
    ]);
    expect(buttons[0]?.visibleTo).not.toBe(buttons[1]?.visibleTo);

    const emptyApprovers = buildApprovalCard(
      { title: "Deploy?", approvers: [] },
      "https://example.com/webhook/t"
    );
    expect(cardButtons(emptyApprovers).map((b) => b.visibleTo)).toEqual([
      undefined,
      undefined,
    ]);

    const tenApprovers = Array.from({ length: 10 }, (_, i) => `U_${i + 1}`);
    const atLimit = buildApprovalCard(
      { title: "Deploy?", approvers: [...tenApprovers, "U_1"] },
      "https://example.com/webhook/t"
    );
    expect(cardButtons(atLimit).map((b) => b.visibleTo)).toEqual([
      tenApprovers,
      tenApprovers,
    ]);

    // Above Slack's 10-user cap, omit visibleTo so the card still posts while
    // requestApproval enforces the full approvers list server-side.
    const elevenApprovers = [...tenApprovers, "U_11"];
    const overLimit = buildApprovalCard(
      { title: "Deploy?", approvers: elevenApprovers },
      "https://example.com/webhook/t"
    );
    expect(cardButtons(overLimit).map((b) => b.visibleTo)).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe("buildResolvedCard", () => {
  it("keeps the body but replaces buttons with the outcome", () => {
    const card = buildResolvedCard(
      { title: "Deploy?", fields: { Version: "v1" } },
      "Approved by @alice."
    );
    expect(cardActions(card)).toBeUndefined();
    expect(cardTexts(card)).toEqual(["**Version:** v1", "Approved by @alice."]);
  });
});

describe("requestApproval", () => {
  it("resolves approved with the clicking user and finalizes the card", async () => {
    const { thread, post, editMessage, pending } = startApproval();

    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    const postedCard = post.mock.calls[0]?.[0] as unknown as CardElement;
    expect(cardActions(postedCard)?.children).toHaveLength(2);

    const nonce = await click(APPROVE_ACTION_ID);
    await expect(pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });

    expect(state.cache.has(receiptKey(nonce))).toBe(false);
    expect(editMessage).toHaveBeenCalledWith(
      thread.id,
      "card-msg-1",
      expect.objectContaining({ type: "card", title: "Deploy?" })
    );
    const resolvedCard = editMessage.mock
      .calls[0]?.[2] as unknown as CardElement;
    expect(cardActions(resolvedCard)).toBeUndefined();
    expect(cardTexts(resolvedCard)).toContain("Approved by @alice.");
    expect(disposed).toBe(true);
  });

  it("resolves denied on the deny button", async () => {
    const { editMessage, pending } = startApproval();

    await click(DENY_ACTION_ID, BOB);
    await expect(pending).resolves.toEqual({
      approved: false,
      timedOut: false,
      user: BOB,
    });
    const resolvedCard = editMessage.mock
      .calls[0]?.[2] as unknown as CardElement;
    expect(cardTexts(resolvedCard)).toContain("Denied by @bob.");
  });

  it("times out when the sleep wins the race", async () => {
    const { post, editMessage, pending } = startApproval({
      title: "Deploy?",
      timeout: "24h",
    });

    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sleepResolvers.length).toBeGreaterThan(0));
    elapseTimeout();

    await expect(pending).resolves.toEqual({ approved: false, timedOut: true });
    const resolvedCard = editMessage.mock
      .calls[0]?.[2] as unknown as CardElement;
    expect(cardTexts(resolvedCard)).toContain(
      "Timed out after 24h with no decision recorded."
    );
    expect(disposed).toBe(true);
  });

  it("posts a notice for users outside approvers and ignores a replay of their receipt", async () => {
    const run = startApproval({ title: "Deploy?", approvers: [ALICE.id] });
    const nonce = await mintReceipt({ user: MALLORY });
    const body = callbackBody({ user: MALLORY, receipt: nonce });

    expect(await sendForged(run, body)).toEqual(REARMED_ONCE);
    expect(run.post).toHaveBeenCalledTimes(2);
    expect(run.post).toHaveBeenLastCalledWith({
      markdown: `@mallory isn't authorized to decide "Deploy?".`,
    });
    expect(state.cache.has(receiptKey(nonce))).toBe(false);

    expect(await sendForged(run, body)).toEqual(REARMED_ONCE);
    expect(run.post).toHaveBeenCalledTimes(2);

    await click(DENY_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: false,
      timedOut: false,
      user: ALICE,
    });
  });

  it("re-arms the card with fresh callback tokens before posting the notice", async () => {
    const run = startApproval({ title: "Deploy?", approvers: [ALICE.id] });
    const nonce = await mintReceipt({ user: MALLORY });

    expect(
      await sendForged(run, callbackBody({ user: MALLORY, receipt: nonce }))
    ).toEqual(REARMED_ONCE);
    expect(run.editMessage).toHaveBeenCalledWith(
      THREAD_ID,
      "card-msg-1",
      expect.objectContaining({ type: "card", title: "Deploy?" })
    );
    const rearmed = run.editMessage.mock.calls[0]?.[2] as CardElement;
    const stored = cardButtons(rearmed).map((button) => {
      const { callbackToken } = decodeCallbackValue(button.value);
      return {
        id: button.id,
        callbackUrl: button.callbackUrl,
        stored: state.cache.get(`chat:callback:${callbackToken}`),
      };
    });
    expect(stored).toEqual(
      [APPROVE_ACTION_ID, DENY_ACTION_ID].map((id) => ({
        id,
        callbackUrl: undefined,
        stored: {
          actionId: id,
          url: WEBHOOK_URL,
          scope: { id: THREAD_ID, type: "thread" },
        },
      }))
    );

    const [rearmOrder] = run.editMessage.mock.invocationCallOrder;
    const noticeOrder = run.post.mock.invocationCallOrder[1];
    expect(rearmOrder).toBeLessThan(noticeOrder ?? 0);
  });

  it.each<[string, (run: ApprovalRun) => void, number]>([
    [
      "editing the card",
      (run) => {
        run.editMessage.mockRejectedValueOnce(new Error("edit failed"));
      },
      1,
    ],
    [
      "storing the new callback tokens",
      () => {
        (state.set as Mock).mockRejectedValueOnce(new Error("state down"));
      },
      0,
    ],
  ])("still posts the notice when re-arming fails at %s", async (_name, breakRearm, rearmed) => {
    const run = startApproval({ title: "Deploy?", approvers: [ALICE.id] });
    const nonce = await mintReceipt({ user: MALLORY });
    breakRearm(run);

    expect(
      await sendForged(run, callbackBody({ user: MALLORY, receipt: nonce }))
    ).toEqual({ ...STILL_WAITING, rearmed });
    expect(run.post).toHaveBeenCalledTimes(2);
    expect(run.post).toHaveBeenLastCalledWith({
      markdown: `@mallory isn't authorized to decide "Deploy?".`,
    });
    expect(state.cache.has(receiptKey(nonce))).toBe(false);

    expect(await approveAsAlice(run)).toEqual(APPROVED_BY_ALICE);
  });

  it("ignores a replayed receipt that could not be deleted and still resolves", async () => {
    const run = startApproval({ title: "Deploy?", approvers: [ALICE.id] });
    (state.delete as Mock).mockRejectedValue(new Error("state down"));
    const nonce = await mintReceipt({ user: MALLORY });
    const body = callbackBody({ user: MALLORY, receipt: nonce });

    expect(await sendForged(run, body)).toEqual(REARMED_ONCE);
    expect(run.post).toHaveBeenCalledTimes(2);
    expect(state.cache.has(receiptKey(nonce))).toBe(true);
    const stateReads = run.getStateAdapter.mock.calls.length;

    expect(await sendForged(run, body)).toEqual(REARMED_ONCE);
    expect(run.post).toHaveBeenCalledTimes(2);
    expect(run.getStateAdapter).toHaveBeenCalledTimes(stateReads);

    expect(await approveAsAlice(run)).toEqual({
      ...APPROVED_BY_ALICE,
      receiptLeft: true,
    });
  });

  // Every forged body names the allowlisted approver, so it would resolve
  // the approval if the body were trusted.
  it.each<[string, () => Promise<unknown>, number]>([
    ["a well-formed click with no receipt", async () => callbackBody(), 0],
    [
      "an unknown receipt nonce",
      async () => callbackBody({ receipt: crypto.randomUUID() }),
      1,
    ],
    [
      "a receipt nonce that is not a UUID",
      async () => {
        state.cache.set(receiptKey("forged"), {
          url: WEBHOOK_URL,
          actionId: APPROVE_ACTION_ID,
          user: ALICE,
          threadId: THREAD_ID,
        });
        return callbackBody({ receipt: "forged" });
      },
      0,
    ],
    [
      "a receipt that is not a string",
      async () => callbackBody({ receipt: 12_345 }),
      0,
    ],
  ])("ignores %s", async (_name, forge, stepCalls) => {
    const run = startApproval({ title: "Deploy?", approvers: [ALICE.id] });

    expect(await sendForged(run, await forge())).toEqual(STILL_WAITING);
    expect(run.post).toHaveBeenCalledOnce();
    expect(run.getStateAdapter).toHaveBeenCalledTimes(stepCalls);

    expect(await approveAsAlice(run)).toEqual(APPROVED_BY_ALICE);
  });

  it.each<[string, Partial<CallbackReceipt>]>([
    ["another webhook URL", { url: "https://example.com/webhook/token-2" }],
    ["another thread", { threadId: "slack:C999:1700000000.000200" }],
  ])("ignores a receipt minted for %s and leaves it unconsumed", async (_name, overrides) => {
    const run = startApproval();
    const nonce = await mintReceipt(overrides);

    expect(await sendForged(run, callbackBody({ receipt: nonce }))).toEqual(
      STILL_WAITING
    );
    expect(run.post).toHaveBeenCalledOnce();
    expect(state.cache.has(receiptKey(nonce))).toBe(true);

    expect(await approveAsAlice(run)).toEqual(APPROVED_BY_ALICE);
  });

  it("ignores a receipt for a button other than approve or deny", async () => {
    const run = startApproval();
    const nonce = await mintReceipt({ actionId: "something-else" });

    expect(await sendForged(run, callbackBody({ receipt: nonce }))).toEqual(
      STILL_WAITING
    );
    expect(run.post).toHaveBeenCalledOnce();
    expect(state.cache.has(receiptKey(nonce))).toBe(true);

    expect(await approveAsAlice(run)).toEqual(APPROVED_BY_ALICE);
  });

  it("checks approvers against the receipt user, not the body user", async () => {
    const run = startApproval({ title: "Deploy?", approvers: [ALICE.id] });
    const nonce = await mintReceipt({ user: MALLORY });

    expect(
      await sendForged(run, callbackBody({ user: ALICE, receipt: nonce }))
    ).toEqual(REARMED_ONCE);
    expect(run.post).toHaveBeenCalledTimes(2);
    expect(run.post).toHaveBeenLastCalledWith({
      markdown: `@mallory isn't authorized to decide "Deploy?".`,
    });

    expect(await approveAsAlice(run)).toEqual(APPROVED_BY_ALICE);
  });

  it("takes the decision and user from the receipt when the body disagrees", async () => {
    const { pending, editMessage } = startApproval();
    const nonce = await mintReceipt({ actionId: DENY_ACTION_ID, user: BOB });

    emitClick(
      callbackBody({ actionId: APPROVE_ACTION_ID, user: ALICE, receipt: nonce })
    );
    await expect(pending).resolves.toEqual({
      approved: false,
      timedOut: false,
      user: BOB,
    });
    const resolvedCard = editMessage.mock.calls[0]?.[2] as CardElement;
    expect(cardTexts(resolvedCard)).toContain("Denied by @bob.");
    expect(JSON.stringify(editMessage.mock.calls)).not.toContain("alice");
  });

  it("throws for threads not created by Chat SDK before posting the card", async () => {
    const editMessage = vi.fn();
    const post = vi.fn(async () => ({ id: "card-msg-1" }));
    const thread = {
      id: THREAD_ID,
      adapter: { editMessage },
      post,
    } as unknown as Thread;

    const pending = requestApproval(thread, { title: "Deploy?" });
    const status = trackSettled(pending);

    await vi.waitFor(() => {
      if (!status.settled && post.mock.calls.length === 0) {
        throw new Error("requestApproval neither threw nor posted");
      }
    });
    expect(post).not.toHaveBeenCalled();
    await expect(pending).rejects.toThrow(NOT_CHAT_THREAD_ERROR);
    expect(editMessage).not.toHaveBeenCalled();
    expect(nextCalls).toBe(0);
  });

  it("keeps an explicit empty approvers list fail-closed without breaking replay", async () => {
    const run = startApproval({
      title: "Deploy?",
      approvers: [],
      timeout: "1h",
    });
    await vi.waitFor(() => expect(run.post).toHaveBeenCalledOnce());

    const aliceNonce = await mintReceipt({ user: ALICE });
    expect(
      await sendForged(run, callbackBody({ user: ALICE, receipt: aliceNonce }))
    ).toEqual(REARMED_ONCE);

    await vi.waitFor(() => expect(sleepResolvers.length).toBeGreaterThan(0));
    elapseTimeout();
    await expect(run.pending).resolves.toEqual({
      approved: false,
      timedOut: true,
    });
  });

  it("snapshots approvers at request start so later caller mutation cannot change authorization", async () => {
    const approvers = [ALICE.id];
    const run = startApproval({ title: "Deploy?", approvers });
    await vi.waitFor(() => expect(run.post).toHaveBeenCalledOnce());

    // Mutate the caller's array after the card was posted.
    approvers.splice(0, 1, BOB.id);

    // Bob was added after start and is still rejected.
    const bobNonce = await mintReceipt({ user: BOB });
    expect(
      await sendForged(run, callbackBody({ user: BOB, receipt: bobNonce }))
    ).toEqual(REARMED_ONCE);

    // Alice was in the initial snapshot and can still decide.
    await click(APPROVE_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });
  });
});

describe("requestApproval through Chat", () => {
  afterEach(() => {
    clearChatSingleton();
    vi.unstubAllGlobals();
  });

  it("re-arms the card after a non-approver's click, lets the approver retry a failed click, and ignores a forged webhook POST", async () => {
    const adapter = createMockAdapter("slack");
    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: adapter },
      state,
      logger: mockLogger,
    }).registerSingleton();
    await chat.webhooks.slack(
      new Request("http://test.com", { method: "POST" })
    );

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(input).toBe(WEBHOOK_URL);
        deliver(new Request(WEBHOOK_URL, init));
        return new Response("ok");
      }
    );
    vi.stubGlobal("fetch", fetchMock);

    // Workflow serializes the thread into each step; revive it the same way
    // so the receipt lookup goes through the registered singleton.
    const thread = ThreadImpl.fromJSON(
      (chat.thread(THREAD_ID) as ThreadImpl).toJSON()
    );
    const pending = requestApproval(thread, {
      title: "Deploy?",
      approvers: [ALICE.id],
    });
    const run = {
      editMessage: adapter.editMessage as Mock,
      status: trackSettled(pending),
    };

    await vi.waitFor(() => expect(adapter.postMessage).toHaveBeenCalledOnce());
    const [postedThreadId, postedCard] = (adapter.postMessage as Mock).mock
      .calls[0] as [string, CardElement];
    expect(postedThreadId).toBe(THREAD_ID);
    const [approve, deny] = cardButtons(postedCard);
    expect(approve?.id).toBe(APPROVE_ACTION_ID);
    expect(approve?.callbackUrl).toBeUndefined();
    expect(approve?.value).toMatch(CALLBACK_VALUE_PATTERN);
    expect(approve?.visibleTo).toEqual([ALICE.id]);
    expect(deny?.visibleTo).toEqual([ALICE.id]);

    expect(await sendForged(run, callbackBody({ messageId: "msg-1" }))).toEqual(
      STILL_WAITING
    );
    expect(adapter.postMessage).toHaveBeenCalledOnce();

    const clickApprove = (
      value: string | undefined,
      user: { id: string; name: string }
    ) =>
      chat.processAction(
        {
          actionId: APPROVE_ACTION_ID,
          value,
          user: {
            userId: user.id,
            userName: user.name,
            fullName: user.name,
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: THREAD_ID,
          adapter,
          raw: {},
        },
        undefined
      );
    const receiptKeys = () =>
      [...state.cache.keys()].filter((key) =>
        key.startsWith(RECEIPT_KEY_PREFIX)
      );

    let action: Promise<void> | undefined;
    await handle(run, () => {
      action = clickApprove(approve?.value, MALLORY);
    });
    await action;
    expect(run.status.settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(adapter.postMessage).toHaveBeenLastCalledWith(
      THREAD_ID,
      expect.objectContaining({
        markdown: `@mallory isn't authorized to decide "Deploy?".`,
      })
    );
    expect(receiptKeys()).toEqual([]);
    expect(run.editMessage).toHaveBeenCalledOnce();
    const rearmed = cardButtons(
      run.editMessage.mock.calls[0]?.[2] as CardElement
    );
    expect(rearmed.map((button) => button.id)).toEqual([
      APPROVE_ACTION_ID,
      DENY_ACTION_ID,
    ]);
    expect(rearmed.map((button) => button.visibleTo)).toEqual([
      [ALICE.id],
      [ALICE.id],
    ]);
    expect(rearmed[0]?.value).not.toBe(approve?.value);
    expect(rearmed[1]?.value).not.toBe(deny?.value);

    // Mallory's click spent the original Approve token.
    await clickApprove(approve?.value, ALICE);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(receiptKeys()).toEqual([]);

    // Alice's first click cannot store its receipt, so Chat skips the POST
    // and hands the token back; her retry of the same button goes through.
    const set = state.set as Mock;
    const storeSet = set.getMockImplementation();
    set.mockImplementation((key: string, ...rest: unknown[]) => {
      if (key.startsWith(RECEIPT_KEY_PREFIX)) {
        set.mockImplementation(storeSet);
        return Promise.reject(new Error("state down"));
      }
      return storeSet?.(key, ...rest);
    });
    await clickApprove(rearmed[0]?.value, ALICE);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(receiptKeys()).toEqual([]);
    expect(run.status.settled).toBe(false);
    expect(run.editMessage).toHaveBeenCalledOnce();

    await handle(run, () => {
      action = clickApprove(rearmed[0]?.value, ALICE);
    });
    await action;
    expect(run.status.settled).toBe(true);
    await expect(pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(receiptKeys()).toEqual([]);
    expect(run.editMessage).toHaveBeenCalledTimes(2);
    expect(run.editMessage).toHaveBeenLastCalledWith(
      THREAD_ID,
      "msg-1",
      expect.objectContaining({ type: "card", title: "Deploy?" })
    );
    const resolvedCard = run.editMessage.mock.calls[1]?.[2] as CardElement;
    expect(cardActions(resolvedCard)).toBeUndefined();
    expect(cardTexts(resolvedCard)).toContain("Approved by @alice.");
  });

  it("posts a custom generative CardElement and returns verified value and values through Chat", async () => {
    const adapter = createMockAdapter("slack");
    const chat = new Chat({
      userName: "testbot",
      adapters: { slack: adapter },
      state,
      logger: mockLogger,
    }).registerSingleton();
    await chat.webhooks.slack(
      new Request("http://test.com", { method: "POST" })
    );

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(input).toBe(WEBHOOK_URL);
        // Tamper with the webhook POST body's value/values to confirm
        // requestApproval reads them only from the server-side receipt.
        const body = JSON.parse(init?.body as string) as Record<
          string,
          unknown
        >;
        deliver(
          new Request(WEBHOOK_URL, {
            method: "POST",
            body: JSON.stringify({
              ...body,
              value: "forged-value",
              values: { region: "forged", notes: "forged" },
            }),
          })
        );
        return new Response("ok");
      }
    );
    vi.stubGlobal("fetch", fetchMock);

    const generativeCard = Card({
      title: "Q3 Traffic Shift",
      subtitle: "Canary rollout",
      width: "full",
      children: [
        Chart({
          title: "Error Rate",
          chart: {
            type: "pie",
            segments: [
              { label: "2xx", value: 99 },
              { label: "5xx", value: 1 },
            ],
          },
        }),
        Table({
          headers: ["Region", "Latency"],
          rows: [
            ["iad1", "42ms"],
            ["sfo1", "55ms"],
          ],
        }),
        TextInput({ id: "notes", label: "Notes", optional: true }),
        Actions([
          Select({
            id: "region",
            label: "Region",
            optional: true,
            options: [
              SelectOption({ label: "US East", value: "iad1" }),
              SelectOption({ label: "US West", value: "sfo1" }),
            ],
          }),
          Button({
            id: APPROVE_ACTION_ID,
            label: "Shift 100%",
            style: "primary",
            value: "prod-100",
          }),
          Button({
            id: DENY_ACTION_ID,
            label: "Hold",
            style: "danger",
          }),
          LinkButton({
            label: "Dashboard",
            url: "https://example.com/metrics",
          }),
        ]),
      ],
    });

    const thread = ThreadImpl.fromJSON(
      (chat.thread(THREAD_ID) as ThreadImpl).toJSON()
    );
    const pending = requestApproval(thread, { card: generativeCard });
    const run = {
      editMessage: adapter.editMessage as Mock,
      status: trackSettled(pending),
    };

    await vi.waitFor(() => expect(adapter.postMessage).toHaveBeenCalledOnce());
    const postedCard = (adapter.postMessage as Mock).mock
      .calls[0]?.[1] as CardElement;
    // Caller's input card was not mutated.
    expect(
      cardButtons(generativeCard).every((b) => b.callbackUrl === undefined)
    ).toBe(true);
    const [approveBtn] = cardButtons(postedCard);
    expect(approveBtn?.id).toBe(APPROVE_ACTION_ID);
    expect(approveBtn?.value).toMatch(CALLBACK_VALUE_PATTERN);

    let action: Promise<void> | undefined;
    await handle(run, () => {
      action = chat.processAction(
        {
          actionId: APPROVE_ACTION_ID,
          value: approveBtn?.value,
          values: { region: "iad1", notes: "looks good" },
          user: {
            userId: ALICE.id,
            userName: ALICE.name,
            fullName: ALICE.name,
            isBot: false,
            isMe: false,
          },
          messageId: "msg-1",
          threadId: THREAD_ID,
          adapter,
          raw: {},
        },
        undefined
      );
    });
    await action;

    await expect(pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
      value: "prod-100",
      values: { region: "iad1", notes: "looks good" },
    });

    const resolvedCard = run.editMessage.mock.calls[0]?.[2] as CardElement;
    expect(resolvedCard.title).toBe("Q3 Traffic Shift");
    expect(resolvedCard.width).toBe("full");
    expect(resolvedCard.children.map((c) => c.type)).toEqual([
      "chart",
      "table",
      "actions",
      "text",
    ]);
    // LinkButton is kept in the resolved card while buttons/selects/inputs are stripped.
    expect(cardActions(resolvedCard)?.children).toEqual([
      LinkButton({ label: "Dashboard", url: "https://example.com/metrics" }),
    ]);
    expect(cardTexts(resolvedCard)).toContain("Approved by @alice.");
  });
});

describe("custom CardElement approval cards", () => {
  it("merges default Approve/Deny buttons into a trailing input-only Actions row and appends otherwise", () => {
    const bodyCard = Card({
      title: "Budget",
      subtitle: "Q3",
      imageUrl: "https://example.com/header.png",
      width: "full",
      children: [
        Fields([Field({ label: "Delta", value: "+12%" })]),
        Divider(),
        CardLink({ label: "Sheet", url: "https://example.com/sheet" }),
        Actions([
          Select({
            id: "tier",
            label: "Tier",
            options: [SelectOption({ label: "Standard", value: "std" })],
          }),
        ]),
      ],
    });

    const pending = buildApprovalCard(
      { card: bodyCard, approveLabel: "Confirm", denyLabel: "Cancel" },
      WEBHOOK_URL
    );
    expect(pending.title).toBe("Budget");
    expect(pending.subtitle).toBe("Q3");
    expect(pending.imageUrl).toBe("https://example.com/header.png");
    expect(pending.width).toBe("full");
    // Input card was not mutated; Approve/Deny merged into the trailing Select row.
    expect(bodyCard.children).toHaveLength(4);
    expect((bodyCard.children[3] as ActionsElement).children).toHaveLength(1);
    expect(pending.children).toHaveLength(4);

    const merged = pending.children.at(-1) as ActionsElement;
    expect(merged.type).toBe("actions");
    expect(merged.children).toEqual([
      Select({
        id: "tier",
        label: "Tier",
        options: [SelectOption({ label: "Standard", value: "std" })],
      }),
      Button({
        id: APPROVE_ACTION_ID,
        label: "Confirm",
        style: "primary",
        callbackUrl: WEBHOOK_URL,
      }),
      Button({
        id: DENY_ACTION_ID,
        label: "Cancel",
        style: "danger",
        callbackUrl: WEBHOOK_URL,
      }),
    ]);

    // A card ending with a display block gets a new Actions row appended.
    const displayOnly = Card({
      title: "Summary",
      children: [Table({ headers: ["Key"], rows: [["val"]] })],
    });
    const pendingDisplay = buildApprovalCard(
      { card: displayOnly },
      WEBHOOK_URL
    );
    expect(pendingDisplay.children).toHaveLength(2);
    expect((pendingDisplay.children[1] as ActionsElement).children).toEqual([
      Button({
        id: APPROVE_ACTION_ID,
        label: "Approve",
        style: "primary",
        callbackUrl: WEBHOOK_URL,
      }),
      Button({
        id: DENY_ACTION_ID,
        label: "Deny",
        style: "danger",
        callbackUrl: WEBHOOK_URL,
      }),
    ]);
  });

  it("wires existing approve/deny buttons across separate Actions rows and nested sections without touching unrelated buttons", () => {
    const customCard = Card({
      children: [
        Section([
          Actions([
            Button({
              id: APPROVE_ACTION_ID,
              label: "Deploy Staging",
              value: "staging",
              tooltip: "Ship to staging",
            }),
            Button({ id: "details", label: "Details", value: "open" }),
          ]),
          Actions([
            Button({
              id: APPROVE_ACTION_ID,
              label: "Deploy Prod",
              value: "prod",
              style: "primary",
            }),
          ]),
        ]),
      ],
    });

    const pending = buildApprovalCard({ card: customCard }, WEBHOOK_URL);
    // Single-sided custom card does not auto-append an extra Actions row.
    expect(pending.children).toHaveLength(1);
    const section = pending.children[0];
    expect(section?.type).toBe("section");
    const firstActions =
      section?.type === "section"
        ? (section.children[0] as ActionsElement)
        : undefined;
    const secondActions =
      section?.type === "section"
        ? (section.children[1] as ActionsElement)
        : undefined;
    expect(firstActions?.children).toEqual([
      Button({
        id: APPROVE_ACTION_ID,
        label: "Deploy Staging",
        value: "staging",
        tooltip: "Ship to staging",
        callbackUrl: WEBHOOK_URL,
      }),
      Button({ id: "details", label: "Details", value: "open" }),
    ]);
    expect(secondActions?.children).toEqual([
      Button({
        id: APPROVE_ACTION_ID,
        label: "Deploy Prod",
        value: "prod",
        style: "primary",
        callbackUrl: WEBHOOK_URL,
      }),
    ]);
  });

  it("rejects duplicate approve/deny IDs in one Actions row and modal decision buttons", () => {
    const duplicateRow = Card({
      title: "Bad layout",
      children: [
        Actions([
          Button({ id: APPROVE_ACTION_ID, label: "Staging", value: "staging" }),
          Button({ id: APPROVE_ACTION_ID, label: "Prod", value: "prod" }),
        ]),
      ],
    });
    expect(() =>
      buildApprovalCard({ card: duplicateRow }, WEBHOOK_URL)
    ).toThrow('multiple "approve" buttons in the same Actions row');

    const modalDecision = Card({
      title: "Bad modal button",
      children: [
        Actions([
          Button({
            id: APPROVE_ACTION_ID,
            label: "Approve",
            actionType: "modal",
          }),
        ]),
      ],
    });
    expect(() =>
      buildApprovalCard({ card: modalDecision }, WEBHOOK_URL)
    ).toThrow('cannot use actionType: "modal"');
  });

  it("normalizes Chat JSX <Card> elements in buildApprovalCard, buildResolvedCard, and requestApproval", async () => {
    const jsxCard = jsx(Card, {
      title: "JSX Deploy?",
      children: jsx(Text, { children: "Ready from JSX." }),
    });

    const pendingCard = buildApprovalCard({ card: jsxCard }, WEBHOOK_URL);
    expect(pendingCard.type).toBe("card");
    expect(pendingCard.title).toBe("JSX Deploy?");
    expect(cardTexts(pendingCard)).toEqual(["Ready from JSX."]);
    expect(cardButtons(pendingCard).map((b) => b.id)).toEqual([
      APPROVE_ACTION_ID,
      DENY_ACTION_ID,
    ]);

    const resolvedCard = buildResolvedCard(
      { card: jsxCard },
      "Approved by @alice."
    );
    expect(resolvedCard.type).toBe("card");
    expect(cardTexts(resolvedCard)).toEqual([
      "Ready from JSX.",
      "Approved by @alice.",
    ]);

    const run = startApproval({ card: jsxCard });
    await vi.waitFor(() => expect(run.post).toHaveBeenCalledOnce());
    const posted = run.post.mock.calls[0]?.[0] as CardElement;
    expect(posted.type).toBe("card");
    await click(APPROVE_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });
  });

  it("preserves interface extensibility on ApprovalCardOptions and RequestApprovalOptions", () => {
    interface ExtendedCard extends ApprovalCardOptions {
      custom?: boolean;
    }
    interface ExtendedRequest extends RequestApprovalOptions {
      custom?: boolean;
    }
    const cardOpts: ExtendedCard = { title: "Deploy?", custom: true };
    const reqOpts: ExtendedRequest = { title: "Deploy?", timeout: "5m" };
    const title: string = cardOpts.title;
    expect(title).toBe("Deploy?");
    expect(reqOpts.timeout).toBe("5m");
  });

  it("times out a custom card and finalizes it with display blocks and links intact", async () => {
    const customCard = Card({
      title: "Canary shift",
      children: [
        Table({ headers: ["Region"], rows: [["iad1"]] }),
        Actions([
          Select({
            id: "region",
            label: "Region",
            options: [SelectOption({ label: "US East", value: "iad1" })],
          }),
          LinkButton({ label: "Runbook", url: "https://example.com/runbook" }),
        ]),
      ],
    });
    const { post, editMessage, pending } = startApproval({
      card: customCard,
      timeout: "1h",
    });

    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sleepResolvers.length).toBeGreaterThan(0));
    elapseTimeout();

    await expect(pending).resolves.toEqual({ approved: false, timedOut: true });
    const resolvedCard = editMessage.mock
      .calls[0]?.[2] as unknown as CardElement;
    expect(resolvedCard.children.map((c) => c.type)).toEqual([
      "table",
      "actions",
      "text",
    ]);
    expect(cardActions(resolvedCard)?.children).toEqual([
      LinkButton({ label: "Runbook", url: "https://example.com/runbook" }),
    ]);
    expect(cardTexts(resolvedCard)).toContain(
      "Timed out after 1h with no decision recorded."
    );
  });

  it("strips interactive controls and empty sections in buildResolvedCard", () => {
    const customCard = Card({
      title: "Review",
      children: [
        Text("Details"),
        TextInput({ id: "reason", label: "Reason", optional: true }),
        Section([
          Actions([
            RadioSelect({
              id: "env",
              label: "Env",
              options: [SelectOption({ label: "Prod", value: "prod" })],
            }),
            Button({ id: APPROVE_ACTION_ID, label: "Go" }),
          ]),
        ]),
        Section([
          Text("Keep me"),
          Actions([
            LinkButton({ label: "PR", url: "https://example.com/pr" }),
            Button({ id: DENY_ACTION_ID, label: "Stop" }),
          ]),
        ]),
      ],
    });

    const resolved = buildResolvedCard(
      { card: customCard },
      "Approved by @alice."
    );
    expect(resolved.children).toEqual([
      Text("Details"),
      Section([
        Text("Keep me"),
        Actions([LinkButton({ label: "PR", url: "https://example.com/pr" })]),
      ]),
      Text("Approved by @alice."),
    ]);
  });

  it("rejects invalid card values and cards whose approve/deny buttons are all disabled", async () => {
    expect(() =>
      buildApprovalCard(
        { card: { type: "not-a-card" } as unknown as CardElement },
        WEBHOOK_URL
      )
    ).toThrow("CardElement");

    const disabledCard = Card({
      title: "Locked",
      children: [
        Actions([
          Button({ id: APPROVE_ACTION_ID, label: "Approve", disabled: true }),
        ]),
      ],
    });
    expect(() =>
      buildApprovalCard({ card: disabledCard }, WEBHOOK_URL)
    ).toThrow("at least one enabled approve or deny button");

    const { thread, post } = createFakeThread();
    await expect(
      requestApproval(thread, { card: disabledCard })
    ).rejects.toThrow("at least one enabled approve or deny button");
    expect(post).not.toHaveBeenCalled();
    expect(disposed).toBe(false);
  });

  it("uses fallback wording in unauthorized notices when a custom card has no title", async () => {
    const untitled = Card({ children: [Text("Approve this action?")] });
    const run = startApproval({ card: untitled, approvers: [ALICE.id] });
    const nonce = await mintReceipt({ user: MALLORY });

    expect(
      await sendForged(run, callbackBody({ user: MALLORY, receipt: nonce }))
    ).toEqual(REARMED_ONCE);
    expect(run.post).toHaveBeenLastCalledWith({
      markdown: "@mallory isn't authorized to decide this request.",
    });

    await click(APPROVE_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });
  });

  it("prefers options.title over card.title in unauthorized notices", async () => {
    const cardWithTitle = Card({
      title: "Card Title",
      children: [Text("Body")],
    });
    const run = startApproval({
      card: cardWithTitle,
      title: "Override Title",
      approvers: [ALICE.id],
    });
    const nonce = await mintReceipt({ user: MALLORY });

    expect(
      await sendForged(run, callbackBody({ user: MALLORY, receipt: nonce }))
    ).toEqual(REARMED_ONCE);
    expect(run.post).toHaveBeenLastCalledWith({
      markdown: '@mallory isn\'t authorized to decide "Override Title".',
    });

    await click(DENY_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: false,
      timedOut: false,
      user: ALICE,
    });
  });

  it("wires approvers to visibleTo on custom cards (auto-appended and explicit buttons)", () => {
    const autoAppendedOpts: CustomBuildApprovalCardOptions = {
      card: Card({
        title: "Rollout",
        children: [Text("Review metrics")],
      }),
      approvers: ["U_ALICE", "U_BOB", "U_ALICE"],
    };
    const autoAppended = buildApprovalCard(
      autoAppendedOpts,
      "https://example.com/webhook/t"
    );
    expect(cardButtons(autoAppended).map((b) => b.visibleTo)).toEqual([
      ["U_ALICE", "U_BOB"],
      ["U_ALICE", "U_BOB"],
    ]);

    // Existing approve/deny buttons inherit approvers when visibleTo is unset,
    // while explicit button visibleTo and unrelated buttons are preserved.
    const explicitButtons = buildApprovalCard(
      {
        card: Card({
          title: "Custom",
          children: [
            Actions([
              Button({ id: APPROVE_ACTION_ID, label: "Ship" }),
              Button({
                id: DENY_ACTION_ID,
                label: "Hold",
                visibleTo: ["U_LEAD"],
              }),
              Button({ id: "preview", label: "Preview" }),
            ]),
          ],
        }),
        approvers: ["U_ALICE", "U_BOB"],
      },
      "https://example.com/webhook/t"
    );
    const buttons = cardButtons(explicitButtons);
    expect(buttons[0]?.visibleTo).toEqual(["U_ALICE", "U_BOB"]);
    expect(buttons[1]?.visibleTo).toEqual(["U_LEAD"]);
    expect(buttons[2]?.visibleTo).toBeUndefined();

    // Above 10 unique approvers, omit visibleTo on auto-appended and wired
    // buttons while preserving any explicit button visibleTo.
    const elevenApprovers = Array.from({ length: 11 }, (_, i) => `U_${i + 1}`);
    const overLimit = buildApprovalCard(
      {
        card: Card({
          title: "Large team",
          children: [
            Actions([
              Button({ id: APPROVE_ACTION_ID, label: "Approve" }),
              Button({
                id: DENY_ACTION_ID,
                label: "Deny",
                visibleTo: ["U_LEAD"],
              }),
            ]),
          ],
        }),
        approvers: elevenApprovers,
      },
      "https://example.com/webhook/t"
    );
    expect(cardButtons(overLimit).map((b) => b.visibleTo)).toEqual([
      undefined,
      ["U_LEAD"],
    ]);
  });

  it("applies approvers visibleTo on custom cards in requestApproval and snapshots approvers", async () => {
    const approvers = [ALICE.id];
    const customCard = Card({
      title: "Custom Rollout",
      children: [
        Actions([
          Button({ id: APPROVE_ACTION_ID, label: "Ship" }),
          Button({ id: DENY_ACTION_ID, label: "Cancel" }),
        ]),
      ],
    });
    const run = startApproval({ card: customCard, approvers });
    await vi.waitFor(() => expect(run.post).toHaveBeenCalledOnce());

    const posted = run.post.mock.calls[0]?.[0] as CardElement;
    expect(cardButtons(posted).map((b) => b.visibleTo)).toEqual([
      [ALICE.id],
      [ALICE.id],
    ]);

    // Mutate caller array after start — snapshot still governs authorization.
    approvers.splice(0, approvers.length, MALLORY.id);
    const malloryNonce = await mintReceipt({ user: MALLORY });
    expect(
      await sendForged(
        run,
        callbackBody({ user: MALLORY, receipt: malloryNonce })
      )
    ).toEqual(REARMED_ONCE);

    await click(APPROVE_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });
  });

  it("applies approvers visibleTo to disabled decision buttons, empty visibleTo[], nested sections, and clones explicit arrays", async () => {
    const shared = [ALICE.id];
    const card = buildApprovalCard(
      {
        card: Card({
          title: "Edge cases",
          children: [
            Section([
              Actions([
                Button({
                  id: APPROVE_ACTION_ID,
                  label: "Approve",
                  disabled: true,
                }),
                Button({
                  id: DENY_ACTION_ID,
                  label: "Deny",
                  visibleTo: [],
                }),
              ]),
            ]),
            Actions([
              Button({
                id: APPROVE_ACTION_ID,
                label: "Override",
                visibleTo: shared,
              }),
            ]),
          ],
        }),
        approvers: ["U_ALICE", "U_BOB", ""],
      },
      "https://example.com/webhook/t"
    );

    // Mutate caller's explicit visibleTo array after building — card must keep snapshot.
    shared[0] = MALLORY.id;

    const section = card.children[0];
    if (section?.type !== "section") {
      throw new Error("Expected nested section");
    }
    const sectionActions = section.children[0];
    if (sectionActions?.type !== "actions") {
      throw new Error("Expected actions inside section");
    }
    const disabledApprove = sectionActions.children[0] as ButtonElement;
    const emptyVisibleDeny = sectionActions.children[1] as ButtonElement;
    expect(disabledApprove.callbackUrl).toBeUndefined();
    expect(disabledApprove.visibleTo).toEqual(["U_ALICE", "U_BOB"]);
    expect(emptyVisibleDeny.callbackUrl).toBe("https://example.com/webhook/t");
    expect(emptyVisibleDeny.visibleTo).toEqual(["U_ALICE", "U_BOB"]);

    const overrideActions = card.children[1];
    if (overrideActions?.type !== "actions") {
      throw new Error("Expected second actions row");
    }
    const overrideButton = overrideActions.children[0] as ButtonElement;
    expect(overrideButton.visibleTo).toEqual([ALICE.id]);

    // End-to-end re-arm preserves cloned explicit visibleTo even after caller mutates shared array.
    const sharedForRun = [ALICE.id];
    const run = startApproval({
      card: Card({
        title: "Re-arm cloned",
        children: [
          Actions([
            Button({
              id: APPROVE_ACTION_ID,
              label: "Ship",
              visibleTo: sharedForRun,
            }),
          ]),
        ],
      }),
      approvers: sharedForRun,
    });
    await vi.waitFor(() => expect(run.post).toHaveBeenCalledOnce());
    sharedForRun[0] = MALLORY.id;

    const malloryNonce = await mintReceipt({ user: MALLORY });
    expect(
      await sendForged(
        run,
        callbackBody({ user: MALLORY, receipt: malloryNonce })
      )
    ).toEqual(REARMED_ONCE);
    const rearmedCard = run.editMessage.mock.calls[0]?.[2] as CardElement;
    expect(cardButtons(rearmedCard)[0]?.visibleTo).toEqual([ALICE.id]);

    await click(APPROVE_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });
  });

  it("preserves getter-backed class options when approvers is provided", async () => {
    class GetterCustomOptions implements CustomRequestApprovalOptions {
      approvers = [ALICE.id];
      get card(): CardElement {
        return Card({
          title: "Production Deployment v2",
          children: [Text("Canary passed")],
        });
      }
    }

    const run = startApproval(new GetterCustomOptions());
    await vi.waitFor(() => expect(run.post).toHaveBeenCalledOnce());

    const posted = run.post.mock.calls[0]?.[0] as CardElement;
    expect(posted.title).toBe("Production Deployment v2");
    expect(cardTexts(posted)).toEqual(["Canary passed"]);
    expect(cardButtons(posted).map((b) => b.visibleTo)).toEqual([
      [ALICE.id],
      [ALICE.id],
    ]);

    await click(APPROVE_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });
  });

  it("enforces all 11+ approvers server-side while omitting visibleTo above Slack's 10-user cap", async () => {
    const approvers = [
      ...Array.from({ length: 10 }, (_, i) => `U_${i + 1}`),
      ALICE.id,
    ];
    const run = startApproval({ title: "Large team deploy?", approvers });
    await vi.waitFor(() => expect(run.post).toHaveBeenCalledOnce());

    const posted = run.post.mock.calls[0]?.[0] as CardElement;
    expect(cardButtons(posted).map((b) => b.visibleTo)).toEqual([
      undefined,
      undefined,
    ]);

    const malloryNonce = await mintReceipt({ user: MALLORY });
    expect(
      await sendForged(
        run,
        callbackBody({ user: MALLORY, receipt: malloryNonce })
      )
    ).toEqual(REARMED_ONCE);

    await click(APPROVE_ACTION_ID, ALICE);
    await expect(run.pending).resolves.toEqual({
      approved: true,
      timedOut: false,
      user: ALICE,
    });
  });
});
