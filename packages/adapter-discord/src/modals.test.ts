import { ValidationError } from "@chat-adapter/shared";
import {
  createMockChatInstance,
  createMockState,
  mockLogger,
} from "@chat-adapter/tests";
import {
  type ChatInstance,
  DateInput,
  Modal,
  type ModalChild,
  type ModalElement,
  type ModalResponse,
  Select,
  SelectOption,
  TextInput,
  type WebhookOptions,
} from "chat";
import {
  type APIModalSubmission,
  ComponentType,
  InteractionType,
} from "discord-api-types/v10";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiscordAdapter, encodeDiscordCustomId } from "./index";
import {
  decodeModalCustomId,
  modalErrorsToContent,
  modalToDiscordModal,
  parseModalValues,
} from "./modals";

const CONTEXT_ID = "00000000-0000-4000-8000-000000000000";
const METADATA_KEY = `discord:modal-metadata:${CONTEXT_ID}`;

function form(
  children: ModalChild[] = [TextInput({ id: "reason", label: "Reason" })],
  overrides: Partial<ModalElement> = {}
): ModalElement {
  return {
    ...Modal({ callbackId: "form", title: "Form", children }),
    ...overrides,
  };
}

function select(options = [SelectOption({ label: "Bug", value: "bug" })]) {
  return Select({ id: "kind", label: "Kind", options });
}

describe("modalToDiscordModal", () => {
  it("wraps text inputs and selects in labels", () => {
    const data = modalToDiscordModal(
      form([
        TextInput({
          id: "reason",
          label: "Reason",
          initialValue: "because",
          maxLength: 200,
          multiline: true,
          optional: true,
          placeholder: "Why?",
        }),
        Select({
          id: "kind",
          label: "Kind",
          initialOption: "idea",
          optional: true,
          options: [
            SelectOption({ label: "Bug", value: "bug" }),
            SelectOption({ description: "New", label: "Idea", value: "idea" }),
          ],
          placeholder: "Pick",
        }),
      ]),
      CONTEXT_ID
    );

    expect(data).toEqual({
      custom_id: `${CONTEXT_ID}\nform`,
      title: "Form",
      components: [
        {
          type: ComponentType.Label,
          label: "Reason",
          component: {
            type: ComponentType.TextInput,
            custom_id: "reason",
            style: 2,
            required: false,
            max_length: 200,
            placeholder: "Why?",
            value: "because",
          },
        },
        {
          type: ComponentType.Label,
          label: "Kind",
          component: {
            type: ComponentType.StringSelect,
            custom_id: "kind",
            options: [
              { label: "Bug", value: "bug" },
              {
                label: "Idea",
                value: "idea",
                description: "New",
                default: true,
              },
            ],
            max_values: 1,
            min_values: 0,
            placeholder: "Pick",
            required: false,
          },
        },
      ],
    });
  });

  it("makes inputs required and single-line by default", () => {
    const data = modalToDiscordModal(form(), CONTEXT_ID);
    expect(data.components[0]).toMatchObject({
      component: { required: true, style: 1 },
    });
  });

  const inputs = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      TextInput({ id: `input${i}`, label: "Input" })
    );
  const options = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      SelectOption({ label: "Option", value: `v${i}` })
    );

  it.each<[string, ModalElement]>([
    ["no components", form([])],
    ["6 components", form(inputs(6))],
    ["unsupported child", form([DateInput({ id: "d", label: "Date" })])],
    [
      "duplicate ids",
      form([
        TextInput({ id: "a", label: "A" }),
        TextInput({ id: "a", label: "B" }),
      ]),
    ],
    ["empty title", form(undefined, { title: "" })],
    ["long title", form(undefined, { title: "x".repeat(46) })],
    ["long callbackId", form(undefined, { callbackId: "x".repeat(64) })],
    ["long id", form([TextInput({ id: "x".repeat(101), label: "A" })])],
    ["long label", form([TextInput({ id: "a", label: "x".repeat(46) })])],
    ["maxLength 0", form([TextInput({ id: "a", label: "A", maxLength: 0 })])],
    [
      "maxLength 4001",
      form([TextInput({ id: "a", label: "A", maxLength: 4001 })]),
    ],
    [
      "initialValue over maxLength",
      form([
        TextInput({ id: "a", label: "A", initialValue: "abc", maxLength: 2 }),
      ]),
    ],
    [
      "long placeholder",
      form([TextInput({ id: "a", label: "A", placeholder: "x".repeat(101) })]),
    ],
    ["26 options", form([select(options(26))])],
    [
      "duplicate option values",
      form([
        select([
          SelectOption({ label: "A", value: "a" }),
          SelectOption({ label: "B", value: "a" }),
        ]),
      ]),
    ],
    [
      "long option value",
      form([select([SelectOption({ label: "A", value: "x".repeat(101) })])]),
    ],
  ])("throws for %s", (_name, modal) => {
    expect(() => modalToDiscordModal(modal, CONTEXT_ID)).toThrow(
      ValidationError
    );
  });

  it("accepts values at the limits", () => {
    const modal = form([...inputs(4), select(options(25))], {
      callbackId: "x".repeat(63),
      title: "x".repeat(45),
    });
    const data = modalToDiscordModal(modal, CONTEXT_ID);
    expect(data.custom_id).toHaveLength(100);
    expect(data.components).toHaveLength(5);
  });
});

describe("modal submissions", () => {
  it("decodes the custom_id", () => {
    expect(decodeModalCustomId(`${CONTEXT_ID}\nform`)).toEqual({
      callbackId: "form",
      contextId: CONTEXT_ID,
    });
    expect(decodeModalCustomId("other")).toEqual({
      callbackId: "other",
      contextId: undefined,
    });
  });

  it("reads values and reports an empty select as an empty string", () => {
    const components: APIModalSubmission["components"] = [
      {
        type: ComponentType.Label,
        component: {
          type: ComponentType.TextInput,
          custom_id: "reason",
          value: "hi",
        },
      },
      {
        type: ComponentType.Label,
        component: {
          type: ComponentType.StringSelect,
          custom_id: "kind",
          values: [],
        },
      },
      { type: ComponentType.TextDisplay },
    ] as APIModalSubmission["components"];
    expect(parseModalValues(components)).toEqual({ kind: "", reason: "hi" });
  });

  it("truncates long error content", () => {
    expect(modalErrorsToContent({ a: "x".repeat(3000) })).toHaveLength(2000);
  });
});

describe("modal interactions", () => {
  let chat: ChatInstance;
  let state: ReturnType<typeof createMockState>;
  let adapter: ReturnType<typeof createDiscordAdapter>;
  const fetchMock = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fetchMock.mockReset().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    state = createMockState();
    chat = createMockChatInstance({ state });
    adapter = createDiscordAdapter({
      applicationId: "test-app-id",
      botToken: "test-token",
      logger: mockLogger,
      webhookVerifier: () => true,
    });
    await adapter.initialize(chat);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function send(
    type: InteractionType,
    data: unknown,
    options?: WebhookOptions
  ) {
    return adapter.handleWebhook(
      new Request("https://example.com/webhook", {
        method: "POST",
        body: JSON.stringify({
          type,
          id: "interaction1",
          application_id: "test-app-id",
          token: "interaction-token",
          version: 1,
          guild_id: "guild1",
          channel_id: "channel1",
          member: { user: { id: "user1", username: "alice" } },
          message: { id: "message1" },
          data,
        }),
      }),
      options
    );
  }

  function click(
    customId: string,
    options?: WebhookOptions,
    componentType = 2
  ) {
    return send(
      InteractionType.MessageComponent,
      {
        custom_id: customId,
        component_type: componentType,
        ...(componentType === 3 ? { values: ["v"] } : {}),
      },
      options
    );
  }

  function submit(options?: WebhookOptions) {
    return send(
      InteractionType.ModalSubmit,
      {
        custom_id: `${CONTEXT_ID}\nform`,
        components: [
          {
            type: 18,
            id: 1,
            component: { type: 4, id: 2, custom_id: "reason", value: "hi" },
          },
        ],
      },
      options
    );
  }

  function onAction(
    handler: (
      open: (modal: ModalElement) => Promise<{ viewId: string } | undefined>
    ) => Promise<void>
  ) {
    vi.mocked(chat.processAction).mockImplementation((_event, options) =>
      handler(async (modal) => options?.onOpenModal?.(modal, CONTEXT_ID))
    );
  }

  const button = encodeDiscordCustomId("open", "v1", "modal");

  it("responds with the modal while the handler keeps running", async () => {
    let finish = () => {};
    const opened = vi.fn();
    onAction(async (open) => {
      opened(await open(form()));
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });

    const response = await click(button);

    expect(await response.json()).toMatchObject({
      type: 9,
      data: { custom_id: `${CONTEXT_ID}\nform`, title: "Form" },
    });
    expect(opened).toHaveBeenCalledWith({ viewId: CONTEXT_ID });
    expect(chat.processAction).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: "open", value: "v1" }),
      expect.anything()
    );
    finish();
  });

  it("defers when the handler finishes without a modal", async () => {
    onAction(async () => {});
    expect(await (await click(button)).json()).toEqual({ type: 6 });
  });

  it("defers when the handler throws", async () => {
    onAction(() => Promise.reject(new Error("boom")));
    expect(await (await click(button)).json()).toEqual({ type: 6 });
  });

  it("throws conversion errors to the handler", async () => {
    const caught = vi.fn();
    onAction(async (open) => {
      await open(form([])).catch(caught);
    });
    expect(await (await click(button)).json()).toEqual({ type: 6 });
    expect(caught).toHaveBeenCalledWith(expect.any(ValidationError));
  });

  it("defers at the deadline and rejects a late modal", async () => {
    const opened = vi.fn();
    onAction(async (open) => {
      await new Promise((resolve) => setTimeout(resolve, 2600));
      opened(await open(form()));
    });

    const pending = click(button);
    await vi.waitFor(() => expect(chat.processAction).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(2500);
    expect(await (await pending).json()).toEqual({ type: 6 });

    await vi.advanceTimersByTimeAsync(200);
    expect(opened).toHaveBeenCalledWith(undefined);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("already answered"),
      { actionId: "open" }
    );
  });

  it("opens only the first modal", async () => {
    const opened = vi.fn();
    onAction(async (open) => {
      opened(await open(form()));
      opened(await open(form(undefined, { title: "Second" })));
    });
    expect(await (await click(button)).json()).toMatchObject({
      data: { title: "Form" },
    });
    expect(opened).toHaveBeenLastCalledWith(undefined);
  });

  it.each([
    ["other buttons", "open\nv1", 2],
    ["selects", button, 3],
  ])("answers %s without onOpenModal", async (_name, customId, type) => {
    onAction(() => new Promise(() => {}));
    const options = { waitUntil: vi.fn() };
    const response = await click(customId, options, type);
    expect(await response.json()).toEqual({ type: 6 });
    expect(chat.processAction).toHaveBeenCalledWith(expect.anything(), options);
  });

  it("stores privateMetadata and returns it on submit", async () => {
    onAction(async (open) => {
      await open(form(undefined, { privateMetadata: "secret" }));
    });
    const body = await (await click(button)).text();
    expect(body).not.toContain("secret");
    expect(await state.get(METADATA_KEY)).toBe("secret");

    expect(await (await submit()).json()).toEqual({ type: 6 });
    expect(chat.processModalSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        callbackId: "form",
        privateMetadata: "secret",
        user: expect.objectContaining({ userId: "user1", userName: "alice" }),
        values: { reason: "hi" },
        viewId: CONTEXT_ID,
      }),
      CONTEXT_ID,
      undefined
    );
    expect(await state.get(METADATA_KEY)).toBeNull();
  });

  it("shows validation errors in an ephemeral message", async () => {
    vi.mocked(chat.processModalSubmit).mockResolvedValue({
      action: "errors",
      errors: { reason: "Too short" },
    });
    expect(await (await submit()).json()).toEqual({
      type: 4,
      data: {
        allowed_mentions: { parse: [] },
        content: "Please fix the following errors:\n- **reason**: Too short",
        flags: 64,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts late validation errors as an ephemeral followup", async () => {
    let finish: (response: ModalResponse) => void = () => {};
    vi.mocked(chat.processModalSubmit).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const tasks: Promise<unknown>[] = [];
    const pending = submit({ waitUntil: (task) => tasks.push(task) });
    await vi.waitFor(() => expect(chat.processModalSubmit).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(2500);
    expect(await (await pending).json()).toEqual({ type: 6 });

    finish({ action: "errors", errors: { reason: "Too short" } });
    await Promise.all(tasks);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toContain("/webhooks/test-app-id/interaction-token");
    expect(JSON.parse(init.body)).toMatchObject({ flags: 64 });
  });

  it.each(["update", "push"] as const)("ignores %s", async (action) => {
    vi.mocked(chat.processModalSubmit).mockResolvedValue({
      action,
      modal: form(),
    });
    expect(await (await submit()).json()).toEqual({ type: 6 });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(action),
      { callbackId: "form" }
    );
  });

  it("acknowledges the submission when processing fails", async () => {
    vi.mocked(chat.processModalSubmit).mockRejectedValue(new Error("boom"));
    expect(await (await submit()).json()).toEqual({ type: 6 });
    expect(mockLogger.error).toHaveBeenCalled();
  });
});
