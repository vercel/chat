/**
 * Slack modal (view) converter.
 * Converts ModalElement to Slack Block Kit view format.
 */

import { ValidationError } from "@chat-adapter/shared";
import type {
  CheckboxesElement,
  DateInputElement,
  ExternalSelectElement,
  ModalChild,
  ModalElement,
  MultiSelectElement,
  NumberInputElement,
  RadioSelectElement,
  SelectElement,
  SelectOptionElement,
  TextInputElement,
} from "chat";
import { modalLabel, staticSelectOptions } from "./blocks/controls";
import { LIMITS } from "./blocks/limits";
import {
  convertFieldsToBlocks,
  convertTextToBlock,
  OPTION_TEXT_MAX_CHARS,
  truncateSlackText,
} from "./cards";
import type { SlackBlock } from "./event";

export interface SlackView {
  blocks: SlackBlock[];
  callback_id: string;
  close?: { type: "plain_text"; text: string };
  notify_on_close?: boolean;
  private_metadata?: string;
  submit?: { type: "plain_text"; text: string };
  title: { type: "plain_text"; text: string };
  type: "modal";
}

export interface SlackModalResponse {
  errors?: Record<string, string>;
  response_action?: "errors" | "update" | "push" | "clear";
  view?: SlackView;
}

export interface SlackOptionObject {
  description?: { type: "plain_text"; text: string };
  text: { type: "plain_text"; text: string };
  value: string;
}

// ============================================================================
// Private metadata encoding
// ============================================================================

export interface ModalMetadata {
  contextId?: string;
  privateMetadata?: string;
}

/**
 * Encode contextId and user privateMetadata into a single string
 * for Slack's private_metadata field.
 */
export function encodeModalMetadata(meta: ModalMetadata): string | undefined {
  if (!(meta.contextId || meta.privateMetadata)) {
    return undefined;
  }
  return JSON.stringify({ c: meta.contextId, m: meta.privateMetadata });
}

/**
 * Decode Slack's private_metadata back into contextId and user privateMetadata.
 * Falls back to treating the raw string as a plain contextId for backward compat.
 */
export function decodeModalMetadata(raw?: string): ModalMetadata {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      ("c" in parsed || "m" in parsed)
    ) {
      return {
        contextId: parsed.c || undefined,
        privateMetadata: parsed.m || undefined,
      };
    }
  } catch {
    // Not JSON — treat as legacy plain contextId
  }
  return { contextId: raw };
}

// ============================================================================
// Modal view conversion
// ============================================================================

export function modalToSlackView(
  modal: ModalElement,
  contextId?: string
): SlackView {
  return {
    type: "modal",
    callback_id: modal.callbackId,
    title: { type: "plain_text", text: modalLabel(modal.title) },
    submit: {
      type: "plain_text",
      text: modalLabel(modal.submitLabel || "Submit"),
    },
    close: {
      type: "plain_text",
      text: modalLabel(modal.closeLabel || "Cancel"),
    },
    notify_on_close: modal.notifyOnClose,
    private_metadata: contextId,
    blocks: modal.children.flatMap(modalChildToBlock),
  };
}

function modalChildToBlock(child: ModalChild): SlackBlock | SlackBlock[] {
  switch (child.type) {
    case "text_input":
      return textInputToBlock(child);
    case "date_input":
      return dateInputToBlock(child);
    case "number_input":
      return numberInputToBlock(child);
    case "select":
      return selectToBlock(child);
    case "checkboxes":
    case "multi_select":
      return multiChoiceToBlock(child);
    case "external_select":
      return externalSelectToBlock(child);
    case "radio_select":
      return radioSelectToBlock(child);
    case "text":
      return convertTextToBlock(child);
    case "fields":
      return convertFieldsToBlocks(child);
    default:
      throw new Error(
        `Unknown modal child type: ${(child as { type: string }).type}`
      );
  }
}

function formatOption<T extends "plain_text" | "mrkdwn">(
  option: SelectOptionElement,
  type: T
) {
  // Slack accepts longer mrkdwn options, which radio buttons and checkboxes use.
  const limit = (text: string) =>
    type === "plain_text"
      ? truncateSlackText(text, OPTION_TEXT_MAX_CHARS)
      : text;
  return {
    text: { type, text: limit(option.label) },
    value: option.value,
    ...(option.description
      ? {
          description: {
            type,
            text: limit(option.description),
          },
        }
      : {}),
  };
}

export function selectOptionToSlackOption(
  option: SelectOptionElement
): SlackOptionObject {
  return formatOption(option, "plain_text");
}

function textInputToBlock(input: TextInputElement): SlackBlock {
  const element: Record<string, unknown> = {
    type: "plain_text_input",
    action_id: input.id,
    multiline: input.multiline ?? false,
  };

  if (input.placeholder) {
    element.placeholder = { type: "plain_text", text: input.placeholder };
  }
  if (input.initialValue) {
    element.initial_value = input.initialValue;
  }
  if (input.maxLength) {
    element.max_length = input.maxLength;
  }

  return {
    type: "input",
    block_id: input.id,
    optional: input.optional ?? false,
    label: { type: "plain_text", text: input.label },
    element,
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Slack rejects a `datepicker` whose `initial_date` is not a real `YYYY-MM-DD` date, and it fails the
 * WHOLE `views.open` with `invalid_arguments` rather than degrading the one field — so a modal built from
 * user- or template-supplied dates never opens at all. Adaptive Cards is lenient with a bad `Input.Date`
 * value, so forwarding it verbatim would make the same modal work on Teams and die on Slack. Drop it with
 * a warning instead, matching how `filterModalChildren` handles unsupported children.
 */
function toInitialDate(value: string | undefined): string | undefined {
  if (!value) {
    return;
  }
  // `Date` rolls impossible dates over (2026-02-31 becomes Mar 3), so round-trip rather than trust a parse.
  const parsed = ISO_DATE_RE.test(value)
    ? new Date(`${value}T00:00:00Z`)
    : null;
  if (
    !parsed ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    console.warn(
      `[chat] DateInput "${value}" is not a YYYY-MM-DD date — ignoring initialValue`
    );
    return;
  }
  return value;
}

function dateInputToBlock(input: DateInputElement): SlackBlock {
  const element: Record<string, unknown> = {
    type: "datepicker",
    action_id: input.id,
  };

  if (input.placeholder) {
    element.placeholder = { type: "plain_text", text: input.placeholder };
  }
  const initialDate = toInitialDate(input.initialValue);
  if (initialDate) {
    element.initial_date = initialDate;
  }

  return {
    type: "input",
    block_id: input.id,
    optional: input.optional ?? false,
    label: { type: "plain_text", text: input.label },
    element,
  };
}

function numberInputToBlock(input: NumberInputElement): SlackBlock {
  // Slack's number_input requires is_decimal_allowed, and takes its numeric
  // bounds/initial value as strings.
  const element: Record<string, unknown> = {
    type: "number_input",
    action_id: input.id,
    is_decimal_allowed: input.decimal ?? false,
  };

  if (input.placeholder) {
    element.placeholder = { type: "plain_text", text: input.placeholder };
  }
  if (input.initialValue !== undefined) {
    element.initial_value = String(input.initialValue);
  }
  if (input.min !== undefined) {
    element.min_value = String(input.min);
  }
  if (input.max !== undefined) {
    element.max_value = String(input.max);
  }

  return {
    type: "input",
    block_id: input.id,
    optional: input.optional ?? false,
    label: { type: "plain_text", text: input.label },
    element,
  };
}

function selectToBlock(select: SelectElement): SlackBlock {
  if (select.options.length > LIMITS.options) {
    throw new ValidationError(
      "slack",
      `Slack supports at most ${LIMITS.options} options in select "${select.id}" (got ${select.options.length})`
    );
  }

  const options = select.options.map(selectOptionToSlackOption);

  const element: Record<string, unknown> = {
    type: "static_select",
    action_id: select.id,
    ...staticSelectOptions(options),
  };

  if (select.placeholder) {
    element.placeholder = {
      type: "plain_text",
      text: truncateSlackText(select.placeholder, LIMITS.placeholder),
    };
  }

  if (select.initialOption) {
    const initialOpt = options.find(
      (o) => (o as { value: string }).value === select.initialOption
    );
    if (initialOpt) {
      element.initial_option = initialOpt;
    }
  }

  return {
    type: "input",
    block_id: select.id,
    ...(select.dispatchAction !== undefined && {
      dispatch_action: select.dispatchAction,
    }),
    optional: select.optional ?? false,
    label: { type: "plain_text", text: select.label },
    element,
  };
}

function multiChoiceToBlock(
  input: CheckboxesElement | MultiSelectElement
): SlackBlock {
  const isCheckboxes = input.type === "checkboxes";
  const limit = isCheckboxes ? 10 : 100;
  if (input.options.length > limit) {
    throw new ValidationError(
      "slack",
      `Slack supports at most ${limit} options in ${input.type} "${input.id}" (got ${input.options.length})`
    );
  }

  const options = input.options.map((option) =>
    formatOption(option, isCheckboxes ? "mrkdwn" : "plain_text")
  );
  const element: Record<string, unknown> = {
    type: isCheckboxes ? "checkboxes" : "multi_static_select",
    action_id: input.id,
    options,
  };

  if (input.initialOptions?.length) {
    const values = new Set(input.initialOptions);
    const initialOptions = options.filter((option) => values.has(option.value));
    if (initialOptions.length) {
      element.initial_options = initialOptions;
    }
  }
  if (input.type === "multi_select") {
    if (input.placeholder) {
      element.placeholder = { type: "plain_text", text: input.placeholder };
    }
    if (input.maxSelectedItems !== undefined) {
      element.max_selected_items = input.maxSelectedItems;
    }
  }

  return {
    type: "input",
    block_id: input.id,
    ...(input.dispatchAction !== undefined && {
      dispatch_action: input.dispatchAction,
    }),
    optional: input.optional ?? false,
    label: { type: "plain_text", text: input.label },
    element,
  };
}

function externalSelectToBlock(select: ExternalSelectElement): SlackBlock {
  const element: Record<string, unknown> = {
    type: "external_select",
    action_id: select.id,
  };

  if (select.placeholder) {
    element.placeholder = { type: "plain_text", text: select.placeholder };
  }

  if (select.minQueryLength !== undefined) {
    element.min_query_length = select.minQueryLength;
  }

  if (select.initialOption) {
    element.initial_option = selectOptionToSlackOption(select.initialOption);
  }

  return {
    type: "input",
    block_id: select.id,
    optional: select.optional ?? false,
    label: { type: "plain_text", text: select.label },
    element,
  };
}

function radioSelectToBlock(radioSelect: RadioSelectElement): SlackBlock {
  const options = radioSelect.options
    .slice(0, 10)
    .map((option) => formatOption(option, "mrkdwn"));

  const element: Record<string, unknown> = {
    type: "radio_buttons",
    action_id: radioSelect.id,
    options,
  };
  if (radioSelect.initialOption) {
    const initialOpt = options.find(
      (option) => option.value === radioSelect.initialOption
    );
    if (initialOpt) {
      element.initial_option = initialOpt;
    }
  }
  return {
    type: "input",
    block_id: radioSelect.id,
    ...(radioSelect.dispatchAction !== undefined && {
      dispatch_action: radioSelect.dispatchAction,
    }),
    optional: radioSelect.optional ?? false,
    label: { type: "plain_text", text: radioSelect.label },
    element,
  };
}
