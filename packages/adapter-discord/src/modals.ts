/**
 * Discord modal converter for cross-platform modals.
 *
 * Converts ModalElement to a Discord modal response and reads values back from
 * a modal submission.
 * @see https://docs.discord.com/developers/components/reference#label
 * @see https://docs.discord.com/developers/interactions/receiving-and-responding
 */

import { ValidationError } from "@chat-adapter/shared";
import type {
  ModalElement,
  SelectElement,
  SelectOptionElement,
  TextInputElement,
} from "chat";
import { convertEmojiPlaceholders } from "chat";
import {
  type APILabelComponent,
  type APIModalInteractionResponseCallbackData,
  type APIModalSubmission,
  type APISelectMenuOption,
  type APIStringSelectComponent,
  type APITextInputComponent,
  ComponentType,
  TextInputStyle,
} from "discord-api-types/v10";

const CUSTOM_ID_DELIMITER = "\n";
const MAX_CUSTOM_ID = 100;
const MAX_TITLE = 45;
const MAX_LABEL = 45;
const MAX_COMPONENTS = 5;
const MAX_TEXT_INPUT_LENGTH = 4000;
const MAX_TEXT_INPUT_PLACEHOLDER = 100;
const MAX_SELECT_PLACEHOLDER = 150;
const MAX_SELECT_OPTIONS = 25;
const MAX_OPTION_TEXT = 100;
const MAX_ERROR_CONTENT = 2000;

function assertLength(
  name: string,
  value: string,
  max: number,
  min = 1
): string {
  if (value.length < min || value.length > max) {
    throw new ValidationError(
      "discord",
      `Discord ${name} must be ${min}-${max} characters, got ${value.length}.`
    );
  }
  return value;
}

function displayText(
  name: string,
  value: string,
  max: number,
  min = 1
): string {
  return assertLength(
    name,
    convertEmojiPlaceholders(value, "discord"),
    max,
    min
  );
}

/**
 * Convert a ModalElement to the data of a Discord MODAL response.
 *
 * Throws a ValidationError for anything Discord would reject and for children
 * this adapter does not render, so a field never disappears from the form.
 */
export function modalToDiscordModal(
  modal: ModalElement,
  contextId: string
): APIModalInteractionResponseCallbackData {
  const count = modal.children.length;
  if (count < 1 || count > MAX_COMPONENTS) {
    throw new ValidationError(
      "discord",
      `Discord modals must have 1-${MAX_COMPONENTS} components, got ${count}.`
    );
  }

  const ids = new Set<string>();
  const components = modal.children.map((child): APILabelComponent => {
    if (child.type !== "text_input" && child.type !== "select") {
      throw new ValidationError(
        "discord",
        `Discord modals do not support "${child.type}". Use TextInput or Select.`
      );
    }
    assertLength("modal input id", child.id, MAX_CUSTOM_ID);
    if (ids.has(child.id)) {
      throw new ValidationError(
        "discord",
        `Discord modal input ids must be unique, got "${child.id}" more than once.`
      );
    }
    ids.add(child.id);

    return {
      type: ComponentType.Label,
      label: displayText("modal input label", child.label, MAX_LABEL),
      component:
        child.type === "text_input"
          ? convertTextInput(child)
          : convertSelect(child),
    };
  });

  return {
    custom_id: encodeModalCustomId(contextId, modal.callbackId),
    title: displayText("modal title", modal.title, MAX_TITLE),
    components,
  };
}

function convertTextInput(input: TextInputElement): APITextInputComponent {
  const { maxLength } = input;
  if (
    maxLength !== undefined &&
    !(
      Number.isInteger(maxLength) &&
      maxLength >= 1 &&
      maxLength <= MAX_TEXT_INPUT_LENGTH
    )
  ) {
    throw new ValidationError(
      "discord",
      `Discord TextInput maxLength must be an integer from 1 to ${MAX_TEXT_INPUT_LENGTH}, got ${maxLength}.`
    );
  }

  const component: APITextInputComponent = {
    type: ComponentType.TextInput,
    custom_id: input.id,
    style: input.multiline ? TextInputStyle.Paragraph : TextInputStyle.Short,
    required: !input.optional,
  };
  if (maxLength !== undefined) {
    component.max_length = maxLength;
  }
  if (input.placeholder) {
    component.placeholder = displayText(
      "TextInput placeholder",
      input.placeholder,
      MAX_TEXT_INPUT_PLACEHOLDER
    );
  }
  if (input.initialValue) {
    component.value = assertLength(
      "TextInput initialValue",
      input.initialValue,
      maxLength ?? MAX_TEXT_INPUT_LENGTH
    );
  }
  return component;
}

function convertSelect(select: SelectElement): APIStringSelectComponent {
  const count = select.options.length;
  if (count < 1 || count > MAX_SELECT_OPTIONS) {
    throw new ValidationError(
      "discord",
      `Discord Select must have 1-${MAX_SELECT_OPTIONS} options, got ${count}.`
    );
  }
  if (new Set(select.options.map((option) => option.value)).size !== count) {
    throw new ValidationError(
      "discord",
      `Discord Select option values must be unique in "${select.id}".`
    );
  }

  const component: APIStringSelectComponent = {
    type: ComponentType.StringSelect,
    custom_id: select.id,
    options: select.options.map((option) =>
      convertOption(option, select.initialOption)
    ),
    max_values: 1,
    required: !select.optional,
  };
  if (select.optional) {
    component.min_values = 0;
  }
  if (select.placeholder) {
    component.placeholder = displayText(
      "Select placeholder",
      select.placeholder,
      MAX_SELECT_PLACEHOLDER
    );
  }
  return component;
}

function convertOption(
  option: SelectOptionElement,
  initialOption: string | undefined
): APISelectMenuOption {
  const result: APISelectMenuOption = {
    label: displayText("Select option label", option.label, MAX_OPTION_TEXT),
    value: assertLength("Select option value", option.value, MAX_OPTION_TEXT),
  };
  if (option.description) {
    result.description = displayText(
      "Select option description",
      option.description,
      MAX_OPTION_TEXT
    );
  }
  if (option.value === initialOption) {
    result.default = true;
  }
  return result;
}

function encodeModalCustomId(contextId: string, callbackId: string): string {
  const max = MAX_CUSTOM_ID - contextId.length - CUSTOM_ID_DELIMITER.length;
  assertLength("modal callbackId", callbackId, max);
  return `${contextId}${CUSTOM_ID_DELIMITER}${callbackId}`;
}

export function decodeModalCustomId(customId: string): {
  callbackId: string;
  contextId: string | undefined;
} {
  const index = customId.indexOf(CUSTOM_ID_DELIMITER);
  if (index === -1) {
    return { callbackId: customId, contextId: undefined };
  }
  return {
    callbackId: customId.slice(index + CUSTOM_ID_DELIMITER.length),
    contextId: customId.slice(0, index),
  };
}

/** Read text input and string select values, keyed by input id. */
export function parseModalValues(
  components: APIModalSubmission["components"]
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const component of components) {
    if (component.type !== ComponentType.Label) {
      continue;
    }
    const input = component.component;
    if (input.type === ComponentType.TextInput) {
      values[input.custom_id] = input.value;
    } else if (input.type === ComponentType.StringSelect) {
      values[input.custom_id] = input.values[0] ?? "";
    }
  }
  return values;
}

/** Render `action: "errors"` as message content. */
export function modalErrorsToContent(errors: Record<string, string>): string {
  const lines = Object.entries(errors).map(
    ([field, message]) => `- **${field}**: ${message}`
  );
  const content = ["Please fix the following errors:", ...lines].join("\n");
  return content.length > MAX_ERROR_CONTENT
    ? `${content.slice(0, MAX_ERROR_CONTENT - 3)}...`
    : content;
}
