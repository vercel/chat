import { ValidationError } from "@chat-adapter/shared";
import {
  Checkboxes,
  DateInput,
  ExternalSelect,
  Field,
  Fields,
  Modal,
  type ModalElement,
  MultiSelect,
  NumberInput,
  RadioSelect,
  Select,
  SelectOption,
  TextInput,
} from "chat";
import { describe, expect, it, vi } from "vitest";
import {
  decodeModalMetadata,
  encodeModalMetadata,
  modalToSlackView,
} from "./modals";

describe("modalToSlackView", () => {
  describe.each([Select, RadioSelect])("%s action dispatch", (component) => {
    it.each([
      true,
      false,
      undefined,
    ])("renders dispatchAction=%s on the input block", (dispatchAction) => {
      const options = {
        id: "scope",
        label: "Scope",
        dispatchAction,
        initialOption: "team",
        options: [SelectOption({ label: "Team", value: "team" })],
      };
      const view = modalToSlackView(
        Modal({
          callbackId: "permissions",
          title: "Permissions",
          children: [component(options)],
        })
      );
      const block = view.blocks[0];

      if (dispatchAction === undefined) {
        expect(block).not.toHaveProperty("dispatch_action");
      } else {
        expect(block).toHaveProperty("dispatch_action", dispatchAction);
      }
      expect(block).toMatchObject({
        type: "input",
        block_id: "scope",
        element: { action_id: "scope", initial_option: { value: "team" } },
      });
      expect(block?.element).not.toHaveProperty("dispatch_action");
    });
  });

  it("converts a simple modal with text input", () => {
    const modal = Modal({
      callbackId: "feedback_form",
      title: "Send Feedback",
      children: [
        TextInput({
          id: "message",
          label: "Your Feedback",
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.type).toBe("modal");
    expect(view.callback_id).toBe("feedback_form");
    expect(view.title).toEqual({ type: "plain_text", text: "Send Feedback" });
    expect(view.submit).toEqual({ type: "plain_text", text: "Submit" });
    expect(view.close).toEqual({ type: "plain_text", text: "Cancel" });
    expect(view.blocks).toHaveLength(1);
    expect(view.blocks[0]).toMatchObject({
      type: "input",
      block_id: "message",
      optional: false,
      label: { type: "plain_text", text: "Your Feedback" },
      element: {
        type: "plain_text_input",
        action_id: "message",
        multiline: false,
      },
    });
  });

  it("converts a modal with custom submit/close labels", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test Modal",
      submitLabel: "Send",
      closeLabel: "Dismiss",
      children: [],
    });

    const view = modalToSlackView(modal);

    expect(view.submit).toEqual({ type: "plain_text", text: "Send" });
    expect(view.close).toEqual({ type: "plain_text", text: "Dismiss" });
  });

  it("converts multiline text input", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        TextInput({
          id: "description",
          label: "Description",
          multiline: true,
          placeholder: "Enter description...",
          maxLength: 500,
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      type: "input",
      element: {
        type: "plain_text_input",
        action_id: "description",
        multiline: true,
        placeholder: { type: "plain_text", text: "Enter description..." },
        max_length: 500,
      },
    });
  });

  it("converts optional text input", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        TextInput({
          id: "notes",
          label: "Notes",
          optional: true,
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      type: "input",
      optional: true,
    });
  });

  it("converts text input with initial value", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        TextInput({
          id: "name",
          label: "Name",
          initialValue: "John Doe",
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      element: {
        initial_value: "John Doe",
      },
    });
  });

  it("converts select element with options", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        Select({
          id: "category",
          label: "Category",
          options: [
            SelectOption({ label: "Bug Report", value: "bug" }),
            SelectOption({ label: "Feature Request", value: "feature" }),
          ],
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      type: "input",
      block_id: "category",
      label: { type: "plain_text", text: "Category" },
      element: {
        type: "static_select",
        action_id: "category",
        options: [
          { text: { type: "plain_text", text: "Bug Report" }, value: "bug" },
          {
            text: { type: "plain_text", text: "Feature Request" },
            value: "feature",
          },
        ],
      },
    });
  });

  it("converts select with initial option", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        Select({
          id: "priority",
          label: "Priority",
          options: [
            SelectOption({ label: "Low", value: "low" }),
            SelectOption({ label: "Medium", value: "medium" }),
            SelectOption({ label: "High", value: "high" }),
          ],
          initialOption: "medium",
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      element: {
        initial_option: {
          text: { type: "plain_text", text: "Medium" },
          value: "medium",
        },
      },
    });
  });

  it("keeps all 100 select options in order and rejects longer lists", () => {
    const render = (length: number) =>
      modalToSlackView(
        Modal({
          callbackId: "test",
          title: "Test",
          children: [
            Select({
              id: "category",
              label: "Category",
              initialOption: String(length),
              options: Array.from({ length }, (_, i) =>
                SelectOption({ label: `Item ${i + 1}`, value: String(i + 1) })
              ),
            }),
          ],
        })
      );

    const options = Array.from({ length: 100 }, (_, i) => ({
      text: { type: "plain_text", text: `Item ${i + 1}` },
      value: String(i + 1),
    }));
    expect(render(100).blocks[0].element).toMatchObject({
      options,
      initial_option: options[99],
    });
    expect(() => render(101)).toThrow(ValidationError);
    expect(() => render(101)).toThrow(
      'Slack supports at most 100 options in select "category" (got 101)'
    );
  });

  it.each([
    ["Select a category", "Select a category"],
    ["p".repeat(150), "p".repeat(150)],
    ["p".repeat(151), `${"p".repeat(149)}…`],
    [`${"p".repeat(148)}😀x`, `${"p".repeat(148)}…`],
    ["", undefined],
    [undefined, undefined],
  ])("converts select placeholder %#", (placeholder, expected) => {
    const options = [SelectOption({ label: "General", value: "general" })];
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        Select({ id: "category", label: "Category", placeholder, options }),
        MultiSelect({ id: "tags", label: "Tags", placeholder, options }),
        ExternalSelect({ id: "person", label: "Person", placeholder }),
      ],
    });

    const { blocks } = modalToSlackView(modal);
    expect(blocks).toHaveLength(3);
    for (const { element, block_id } of blocks) {
      if (expected === undefined) {
        expect.soft(element, block_id).not.toHaveProperty("placeholder");
      } else {
        expect.soft(element, block_id).toHaveProperty("placeholder", {
          type: "plain_text",
          text: expected,
        });
      }
    }
  });

  describe.each([
    { component: Checkboxes, type: "checkboxes", text: "mrkdwn", limit: 10 },
    {
      component: MultiSelect,
      type: "multi_static_select",
      text: "plain_text",
      limit: 100,
    },
  ])("$type", ({ component, type, text, limit }) => {
    it("selects matching options with their full labels and descriptions", () => {
      const view = modalToSlackView(
        Modal({
          callbackId: "settings",
          title: "Settings",
          children: [
            component({
              id: "alerts",
              label: "Alerts",
              dispatchAction: true,
              optional: true,
              options: [
                SelectOption({
                  label: "Deployments",
                  value: "deploy",
                  description: "New releases",
                }),
                SelectOption({ label: "Builds", value: "build" }),
                SelectOption({ label: "Errors", value: "error" }),
              ],
              initialOptions: ["deploy", "missing", "error"],
            }),
          ],
        })
      );

      const options = [
        {
          text: { type: text, text: "Deployments" },
          value: "deploy",
          description: { type: text, text: "New releases" },
        },
        { text: { type: text, text: "Builds" }, value: "build" },
        { text: { type: text, text: "Errors" }, value: "error" },
      ];
      expect(view.blocks[0]).toEqual({
        type: "input",
        block_id: "alerts",
        label: { type: "plain_text", text: "Alerts" },
        dispatch_action: true,
        optional: true,
        element: {
          type,
          action_id: "alerts",
          options,
          initial_options: [options[0], options[2]],
        },
      });
    });

    it(`accepts ${limit} options and rejects more instead of truncating`, () => {
      const render = (length: number) =>
        modalToSlackView(
          Modal({
            callbackId: "settings",
            title: "Settings",
            children: [
              component({
                id: "alerts",
                label: "Alerts",
                initialOptions: ["missing"],
                options: Array.from({ length }, (_, i) =>
                  SelectOption({ label: `Alert ${i}`, value: String(i) })
                ),
              }),
            ],
          })
        );

      const block = render(limit).blocks[0];
      expect(block.optional).toBe(false);
      expect(block).not.toHaveProperty("dispatch_action");
      expect(block.element).not.toHaveProperty("initial_options");
      expect(block.element).toHaveProperty("options.length", limit);
      expect(() => render(limit + 1)).toThrow(ValidationError);
      expect(() => render(limit + 1)).toThrow(`at most ${limit} options`);
    });
  });

  it("renders the multi-select placeholder and selection limit", () => {
    const view = modalToSlackView(
      Modal({
        callbackId: "settings",
        title: "Settings",
        children: [
          MultiSelect({
            id: "alerts",
            label: "Alerts",
            dispatchAction: false,
            placeholder: "Choose an alert",
            maxSelectedItems: 1,
            options: [
              SelectOption({ label: "Builds", value: "build" }),
              SelectOption({ label: "Errors", value: "error" }),
            ],
          }),
        ],
      })
    );

    expect(view.blocks[0]).toMatchObject({
      dispatch_action: false,
      element: {
        type: "multi_static_select",
        max_selected_items: 1,
        placeholder: { type: "plain_text", text: "Choose an alert" },
      },
    });
  });

  it("converts external select with placeholder and min query length", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        ExternalSelect({
          id: "person",
          label: "Person",
          placeholder: "Search people",
          minQueryLength: 1,
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      type: "input",
      block_id: "person",
      label: { type: "plain_text", text: "Person" },
      element: {
        type: "external_select",
        action_id: "person",
        placeholder: { type: "plain_text", text: "Search people" },
        min_query_length: 1,
      },
    });
  });

  it("converts external select with initialOption", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        ExternalSelect({
          id: "person",
          label: "Person",
          initialOption: { label: "Alice", value: "u1" },
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      type: "input",
      block_id: "person",
      element: {
        type: "external_select",
        action_id: "person",
        initial_option: {
          text: { type: "plain_text", text: "Alice" },
          value: "u1",
        },
      },
    });
  });

  it("includes contextId as private_metadata when provided", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [],
    });

    const view = modalToSlackView(modal, "context-uuid-123");

    expect(view.private_metadata).toBe("context-uuid-123");
  });

  it("private_metadata is undefined when no contextId provided", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [],
    });

    const view = modalToSlackView(modal);

    expect(view.private_metadata).toBeUndefined();
  });

  it("sets notify_on_close when provided", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      notifyOnClose: true,
      children: [],
    });

    const view = modalToSlackView(modal);

    expect(view.notify_on_close).toBe(true);
  });

  it("reserves the last character of a long title for an ellipsis", () => {
    const view = modalToSlackView(
      Modal({ callbackId: "test", title: "Choose a project for your team" })
    );
    expect(view.title.text).toBe("Choose a project for yo…");
  });

  it("keeps whole emoji when shortening the title and button labels", () => {
    const view = modalToSlackView(
      Modal({
        callbackId: "test",
        title: `${"t".repeat(23)}🚀`,
        submitLabel: `${"s".repeat(21)}👩🏽‍💻 Send`,
        closeLabel: `${"c".repeat(21)}🚀 Close`,
      })
    );

    expect(view.title.text).toBe(`${"t".repeat(23)}…`);
    expect(view.submit?.text).toBe(`${"s".repeat(21)}…`);
    expect(view.close?.text).toBe(`${"c".repeat(21)}🚀…`);
  });

  it("preserves labels that fit exactly, including the final emoji", () => {
    const label = `${"a".repeat(22)}🚀`;
    const view = modalToSlackView(
      Modal({
        callbackId: "test",
        title: label,
        submitLabel: label,
        closeLabel: label,
      })
    );
    expect(view.title.text).toBe(label);
    expect(view.submit?.text).toBe(label);
    expect(view.close?.text).toBe(label);
  });

  it("converts a complete modal with multiple inputs", () => {
    const modal = Modal({
      callbackId: "feedback_form",
      title: "Submit Feedback",
      submitLabel: "Send",
      closeLabel: "Cancel",
      notifyOnClose: true,
      children: [
        TextInput({
          id: "message",
          label: "Your Feedback",
          placeholder: "Tell us what you think...",
          multiline: true,
        }),
        Select({
          id: "category",
          label: "Category",
          options: [
            SelectOption({ label: "Bug", value: "bug" }),
            SelectOption({ label: "Feature", value: "feature" }),
            SelectOption({ label: "Other", value: "other" }),
          ],
        }),
        TextInput({
          id: "email",
          label: "Email (optional)",
          optional: true,
        }),
      ],
    });

    const view = modalToSlackView(modal, "thread-context-123");

    expect(view.callback_id).toBe("feedback_form");
    expect(view.private_metadata).toBe("thread-context-123");
    expect(view.blocks).toHaveLength(3);
    expect(view.blocks[0].type).toBe("input");
    expect(view.blocks[1].type).toBe("input");
    expect(view.blocks[2].type).toBe("input");
  });

  it("continues more than 10 fields in another section block", () => {
    const view = modalToSlackView(
      Modal({
        callbackId: "review",
        title: "Review",
        children: [
          Fields(
            Array.from({ length: 11 }, (_, i) =>
              Field({ label: `L${i}`, value: "v" })
            )
          ),
          TextInput({ id: "note", label: "Note" }),
        ],
      })
    );

    expect(view.blocks).toMatchObject([
      { type: "section", fields: { length: 10 } },
      { type: "section", fields: [{ type: "mrkdwn", text: "*L10*\nv" }] },
      { type: "input", block_id: "note" },
    ]);
  });
});

describe("encodeModalMetadata", () => {
  it("returns undefined when both fields are empty", () => {
    expect(encodeModalMetadata({})).toBeUndefined();
  });

  it("encodes contextId only", () => {
    const encoded = encodeModalMetadata({ contextId: "uuid-123" });
    expect(encoded).toBeDefined();
    const parsed = JSON.parse(encoded as string);
    expect(parsed.c).toBe("uuid-123");
    expect(parsed.m).toBeUndefined();
  });

  it("encodes privateMetadata only", () => {
    const encoded = encodeModalMetadata({
      privateMetadata: '{"chatId":"abc"}',
    });
    expect(encoded).toBeDefined();
    const parsed = JSON.parse(encoded as string);
    expect(parsed.c).toBeUndefined();
    expect(parsed.m).toBe('{"chatId":"abc"}');
  });

  it("encodes both contextId and privateMetadata", () => {
    const encoded = encodeModalMetadata({
      contextId: "uuid-123",
      privateMetadata: '{"chatId":"abc"}',
    });
    expect(encoded).toBeDefined();
    const parsed = JSON.parse(encoded as string);
    expect(parsed.c).toBe("uuid-123");
    expect(parsed.m).toBe('{"chatId":"abc"}');
  });
});

describe("decodeModalMetadata", () => {
  it("returns empty object for undefined input", () => {
    expect(decodeModalMetadata(undefined)).toEqual({});
  });

  it("returns empty object for empty string", () => {
    expect(decodeModalMetadata("")).toEqual({});
  });

  it("decodes contextId only", () => {
    const encoded = JSON.stringify({ c: "uuid-123" });
    expect(decodeModalMetadata(encoded)).toEqual({
      contextId: "uuid-123",
      privateMetadata: undefined,
    });
  });

  it("decodes privateMetadata only", () => {
    const encoded = JSON.stringify({ m: '{"chatId":"abc"}' });
    expect(decodeModalMetadata(encoded)).toEqual({
      contextId: undefined,
      privateMetadata: '{"chatId":"abc"}',
    });
  });

  it("decodes both contextId and privateMetadata", () => {
    const encoded = JSON.stringify({
      c: "uuid-123",
      m: '{"chatId":"abc"}',
    });
    expect(decodeModalMetadata(encoded)).toEqual({
      contextId: "uuid-123",
      privateMetadata: '{"chatId":"abc"}',
    });
  });

  it("falls back to treating plain string as contextId (backward compat)", () => {
    expect(decodeModalMetadata("plain-uuid-456")).toEqual({
      contextId: "plain-uuid-456",
    });
  });

  it("falls back for JSON without c/m keys", () => {
    expect(decodeModalMetadata('{"other":"value"}')).toEqual({
      contextId: '{"other":"value"}',
    });
  });

  it("roundtrips encode then decode", () => {
    const original = {
      contextId: "ctx-1",
      privateMetadata: '{"key":"val"}',
    };
    const encoded = encodeModalMetadata(original);
    const decoded = decodeModalMetadata(encoded);
    expect(decoded).toEqual(original);
  });
});

describe("modalToSlackView with radio select", () => {
  it("converts radio select element with options", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        RadioSelect({
          id: "plan",
          label: "Choose Plan",
          options: [
            SelectOption({ label: "Basic", value: "basic" }),
            SelectOption({ label: "Pro", value: "pro" }),
            SelectOption({ label: "Enterprise", value: "enterprise" }),
          ],
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks).toHaveLength(1);
    expect(view.blocks[0]).toMatchObject({
      type: "input",
      block_id: "plan",
      label: { type: "plain_text", text: "Choose Plan" },
      element: {
        type: "radio_buttons",
        action_id: "plan",
      },
    });
    const element = view.blocks[0].element as {
      options: Array<{ text: { type: string; text: string }; value: string }>;
    };
    expect(element.options).toHaveLength(3);
  });

  it("converts optional radio select", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        RadioSelect({
          id: "preference",
          label: "Preference",
          optional: true,
          options: [
            SelectOption({ label: "Yes", value: "yes" }),
            SelectOption({ label: "No", value: "no" }),
          ],
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      type: "input",
      optional: true,
    });
  });

  it("uses mrkdwn type for radio select labels", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        RadioSelect({
          id: "option",
          label: "Choose",
          options: [SelectOption({ label: "Option A", value: "a" })],
        }),
      ],
    });

    const view = modalToSlackView(modal);

    const element = view.blocks[0].element as {
      options: Array<{ text: { type: string; text: string } }>;
    };
    expect(element.options[0].text.type).toBe("mrkdwn");
    expect(element.options[0].text.text).toBe("Option A");
  });

  it("limits radio select options to 10", () => {
    const options = Array.from({ length: 15 }, (_, i) =>
      SelectOption({ label: `Option ${i + 1}`, value: `opt${i + 1}` })
    );
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        RadioSelect({
          id: "many_options",
          label: "Many Options",
          options,
        }),
      ],
    });

    const view = modalToSlackView(modal);

    const element = view.blocks[0].element as {
      options: unknown[];
    };
    expect(element.options).toHaveLength(10);
  });
});

describe("modalToSlackView with select option descriptions", () => {
  it("includes description in select options with plain_text type", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        Select({
          id: "plan",
          label: "Plan",
          options: [
            SelectOption({
              label: "Basic",
              value: "basic",
              description: "For individuals",
            }),
            SelectOption({
              label: "Pro",
              value: "pro",
              description: "For teams",
            }),
          ],
        }),
      ],
    });

    const view = modalToSlackView(modal);

    const element = view.blocks[0].element as {
      options: Array<{
        description?: { type: string; text: string };
      }>;
    };
    expect(element.options[0].description).toEqual({
      type: "plain_text",
      text: "For individuals",
    });
    expect(element.options[1].description).toEqual({
      type: "plain_text",
      text: "For teams",
    });
  });

  it("includes description in radio select options with mrkdwn type", () => {
    const modal = Modal({
      callbackId: "test",
      title: "Test",
      children: [
        RadioSelect({
          id: "plan",
          label: "Plan",
          options: [
            SelectOption({
              label: "Basic",
              value: "basic",
              description: "For *individuals*",
            }),
            SelectOption({
              label: "Pro",
              value: "pro",
              description: "For _teams_",
            }),
          ],
        }),
      ],
    });

    const view = modalToSlackView(modal);

    const element = view.blocks[0].element as {
      options: Array<{
        description?: { type: string; text: string };
      }>;
    };
    expect(element.options[0].description).toEqual({
      type: "mrkdwn",
      text: "For *individuals*",
    });
    expect(element.options[1].description).toEqual({
      type: "mrkdwn",
      text: "For _teams_",
    });
  });
});

describe("modalToSlackView option text limits", () => {
  const long = {
    label: "L".repeat(80),
    description: "D".repeat(80),
    value: "long",
  };
  const label = `${"L".repeat(74)}…`;
  const description = `${"D".repeat(74)}…`;

  it.each([
    ["select", "plain_text", { initialOption: "long" }],
    ["multi_select", "plain_text", { initialOptions: ["long"] }],
    ["radio_select", "mrkdwn", { initialOption: "long" }],
    ["checkboxes", "mrkdwn", { initialOptions: ["long"] }],
  ])("limits %s option text only when it is plain text", (type, textType, initial) => {
    const view = modalToSlackView({
      type: "modal",
      callbackId: "test",
      title: "Test",
      children: [
        { type, id: "field", label: "Field", options: [long], ...initial },
      ],
    } as ModalElement);
    const shortened = textType === "plain_text";
    const option = {
      text: { type: textType, text: shortened ? label : long.label },
      description: {
        type: textType,
        text: shortened ? description : long.description,
      },
      value: "long",
    };
    const { element } = view.blocks[0] as unknown as {
      element: Record<string, unknown>;
    };
    expect(element.options).toEqual([option]);
    expect(
      element.initial_option ?? (element.initial_options as unknown[])[0]
    ).toEqual(option);
  });
});

describe("date and number inputs", () => {
  it("converts a date input to a Block Kit datepicker", () => {
    const modal = Modal({
      callbackId: "renewal_form",
      title: "Renewal",
      children: [
        DateInput({
          id: "renewal_date",
          label: "Renewal Date",
          placeholder: "Pick a date",
          initialValue: "2026-08-01",
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toEqual({
      type: "input",
      block_id: "renewal_date",
      optional: false,
      label: { type: "plain_text", text: "Renewal Date" },
      element: {
        type: "datepicker",
        action_id: "renewal_date",
        placeholder: { type: "plain_text", text: "Pick a date" },
        initial_date: "2026-08-01",
      },
    });
  });

  it("omits datepicker fields that were not provided", () => {
    const modal = Modal({
      callbackId: "renewal_form",
      title: "Renewal",
      children: [
        DateInput({
          id: "renewal_date",
          label: "Renewal Date",
          optional: true,
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toEqual({
      type: "input",
      block_id: "renewal_date",
      optional: true,
      label: { type: "plain_text", text: "Renewal Date" },
      element: { type: "datepicker", action_id: "renewal_date" },
    });
  });

  it("drops an initial date that Slack would reject", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      // silence the expected warning
    });

    for (const initialValue of [
      "30 days from signing",
      "2026-2-1",
      "2026-02-31",
      "not a date",
    ]) {
      const view = modalToSlackView(
        Modal({
          callbackId: "renewal_form",
          title: "Renewal",
          children: [
            DateInput({
              id: "renewal_date",
              label: "Renewal Date",
              initialValue,
            }),
          ],
        })
      );

      expect(view.blocks[0]).toEqual({
        type: "input",
        block_id: "renewal_date",
        optional: false,
        label: { type: "plain_text", text: "Renewal Date" },
        element: { type: "datepicker", action_id: "renewal_date" },
      });
    }

    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it("converts a number input to a Block Kit number_input with string bounds", () => {
    const modal = Modal({
      callbackId: "order_form",
      title: "Order",
      children: [
        NumberInput({
          id: "quantity",
          label: "Quantity",
          placeholder: "How many?",
          initialValue: 3,
          min: 1,
          max: 10,
          decimal: true,
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toEqual({
      type: "input",
      block_id: "quantity",
      optional: false,
      label: { type: "plain_text", text: "Quantity" },
      element: {
        type: "number_input",
        action_id: "quantity",
        is_decimal_allowed: true,
        placeholder: { type: "plain_text", text: "How many?" },
        initial_value: "3",
        min_value: "1",
        max_value: "10",
      },
    });
  });

  it("defaults number_input to integers only and keeps zero bounds", () => {
    const modal = Modal({
      callbackId: "order_form",
      title: "Order",
      children: [
        NumberInput({
          id: "quantity",
          label: "Quantity",
          initialValue: 0,
          min: 0,
        }),
      ],
    });

    const view = modalToSlackView(modal);

    expect(view.blocks[0]).toMatchObject({
      element: {
        type: "number_input",
        is_decimal_allowed: false,
        initial_value: "0",
        min_value: "0",
      },
    });
  });
});
