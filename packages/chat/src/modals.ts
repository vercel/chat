/**
 * Modal elements for form dialogs.
 */

import type { FieldsElement, TextElement } from "./cards";
// `TextInput` lives in its own leaf module so cards.ts can use it without
// pulling this one in, but it stays part of this module's public surface.
import { TextInput, type TextInputElement } from "./text-input";

export {
  TextInput,
  type TextInputElement,
  type TextInputOptions,
} from "./text-input";

// ============================================================================
// Modal Element Types
// ============================================================================

export const VALID_MODAL_CHILD_TYPES = [
  "text_input",
  "date_input",
  "number_input",
  "select",
  "external_select",
  "radio_select",
  "checkboxes",
  "multi_select",
  "text",
  "fields",
] as const;

export type ModalChild =
  | TextInputElement
  | DateInputElement
  | NumberInputElement
  | SelectElement
  | ExternalSelectElement
  | RadioSelectElement
  | CheckboxesElement
  | MultiSelectElement
  | TextElement
  | FieldsElement;

export interface ModalElement {
  callbackId: string;
  /** URL to POST form values to when this modal is submitted */
  callbackUrl?: string;
  children: ModalChild[];
  closeLabel?: string;
  notifyOnClose?: boolean;
  /** Arbitrary string passed through the modal lifecycle (e.g., JSON context). */
  privateMetadata?: string;
  submitLabel?: string;
  title: string;
  type: "modal";
}

export interface DateInputElement {
  id: string;
  /** Pre-filled date as `YYYY-MM-DD`. */
  initialValue?: string;
  label: string;
  optional?: boolean;
  placeholder?: string;
  type: "date_input";
}

export interface NumberInputElement {
  /** Allow decimal values. Defaults to false (integers only). */
  decimal?: boolean;
  id: string;
  initialValue?: number;
  label: string;
  max?: number;
  min?: number;
  optional?: boolean;
  placeholder?: string;
  type: "number_input";
}

export interface SelectElement {
  dispatchAction?: boolean;
  id: string;
  initialOption?: string;
  label: string;
  optional?: boolean;
  options: SelectOptionElement[];
  placeholder?: string;
  type: "select";
}

export interface ExternalSelectElement {
  id: string;
  initialOption?: SelectOptionElement;
  label: string;
  minQueryLength?: number;
  optional?: boolean;
  placeholder?: string;
  type: "external_select";
}

export interface SelectOptionElement {
  description?: string;
  label: string;
  value: string;
}

export interface RadioSelectElement {
  dispatchAction?: boolean;
  id: string;
  initialOption?: string;
  label: string;
  optional?: boolean;
  options: SelectOptionElement[];
  type: "radio_select";
}

export interface CheckboxesElement extends CheckboxesOptions {
  type: "checkboxes";
}

export interface MultiSelectElement extends MultiSelectOptions {
  type: "multi_select";
}

export function isSelectOptionElement(
  value: unknown
): value is SelectOptionElement {
  return (
    typeof value === "object" &&
    value !== null &&
    !("type" in value) &&
    "label" in value &&
    "value" in value
  );
}

export function isModalElement(value: unknown): value is ModalElement {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (value as ModalElement).type === "modal"
  );
}

export function filterModalChildren(children: unknown[]): ModalChild[] {
  const validChildren = children.filter(
    (c): c is ModalChild =>
      typeof c === "object" &&
      c !== null &&
      "type" in c &&
      VALID_MODAL_CHILD_TYPES.includes(
        (c as { type: string }).type as (typeof VALID_MODAL_CHILD_TYPES)[number]
      )
  );
  if (validChildren.length < children.length) {
    console.warn(
      "[chat] Modal contains unsupported child elements that were ignored"
    );
  }
  return validChildren;
}

// ============================================================================
// Builder Functions
// ============================================================================

export interface ModalOptions {
  callbackId: string;
  /** URL to POST form values to when this modal is submitted */
  callbackUrl?: string;
  children?: ModalChild[];
  closeLabel?: string;
  notifyOnClose?: boolean;
  /** Arbitrary string passed through the modal lifecycle (e.g., JSON context). */
  privateMetadata?: string;
  submitLabel?: string;
  title: string;
}

export function Modal(options: ModalOptions): ModalElement {
  return {
    type: "modal",
    callbackId: options.callbackId,
    callbackUrl: options.callbackUrl,
    title: options.title,
    submitLabel: options.submitLabel,
    closeLabel: options.closeLabel,
    notifyOnClose: options.notifyOnClose,
    privateMetadata: options.privateMetadata,
    children: options.children ?? [],
  };
}

export interface DateInputOptions {
  id: string;
  /** Pre-filled date as `YYYY-MM-DD`. */
  initialValue?: string;
  label: string;
  optional?: boolean;
  placeholder?: string;
}

export function DateInput(options: DateInputOptions): DateInputElement {
  return {
    type: "date_input",
    id: options.id,
    label: options.label,
    placeholder: options.placeholder,
    initialValue: options.initialValue,
    optional: options.optional,
  };
}

export interface NumberInputOptions {
  /** Allow decimal values. Defaults to false (integers only). */
  decimal?: boolean;
  id: string;
  initialValue?: number;
  label: string;
  max?: number;
  min?: number;
  optional?: boolean;
  placeholder?: string;
}

export function NumberInput(options: NumberInputOptions): NumberInputElement {
  return {
    type: "number_input",
    id: options.id,
    label: options.label,
    placeholder: options.placeholder,
    initialValue: options.initialValue,
    optional: options.optional,
    min: options.min,
    max: options.max,
    decimal: options.decimal,
  };
}

export interface SelectOptions {
  dispatchAction?: boolean;
  id: string;
  initialOption?: string;
  label: string;
  optional?: boolean;
  options: SelectOptionElement[];
  placeholder?: string;
}

export function Select(options: SelectOptions): SelectElement {
  if (!options.options || options.options.length === 0) {
    throw new Error("Select requires at least one option");
  }
  return {
    type: "select",
    dispatchAction: options.dispatchAction,
    id: options.id,
    label: options.label,
    placeholder: options.placeholder,
    options: options.options,
    initialOption: options.initialOption,
    optional: options.optional,
  };
}

export interface ExternalSelectOptions {
  id: string;
  initialOption?: SelectOptionElement;
  label: string;
  minQueryLength?: number;
  optional?: boolean;
  placeholder?: string;
}

export function ExternalSelect(
  options: ExternalSelectOptions
): ExternalSelectElement {
  return {
    type: "external_select",
    id: options.id,
    initialOption: options.initialOption,
    label: options.label,
    placeholder: options.placeholder,
    minQueryLength: options.minQueryLength,
    optional: options.optional,
  };
}

export function SelectOption(options: {
  label: string;
  value: string;
  description?: string;
}): SelectOptionElement {
  return {
    label: options.label,
    value: options.value,
    description: options.description,
  };
}

export interface RadioSelectOptions {
  dispatchAction?: boolean;
  id: string;
  initialOption?: string;
  label: string;
  optional?: boolean;
  options: SelectOptionElement[];
}

export function RadioSelect(options: RadioSelectOptions): RadioSelectElement {
  if (!options.options || options.options.length === 0) {
    throw new Error("RadioSelect requires at least one option");
  }
  return {
    type: "radio_select",
    dispatchAction: options.dispatchAction,
    id: options.id,
    label: options.label,
    options: options.options,
    initialOption: options.initialOption,
    optional: options.optional,
  };
}

export interface CheckboxesOptions {
  dispatchAction?: boolean;
  id: string;
  /** Values of the options selected when the modal opens. */
  initialOptions?: string[];
  label: string;
  optional?: boolean;
  options: SelectOptionElement[];
}

export interface MultiSelectOptions extends CheckboxesOptions {
  maxSelectedItems?: number;
  placeholder?: string;
}

function multiValueOptions(
  name: "Checkboxes" | "MultiSelect",
  options: CheckboxesOptions
): CheckboxesOptions {
  if (!options.options?.length) {
    throw new Error(`${name} requires at least one option`);
  }
  return {
    dispatchAction: options.dispatchAction,
    id: options.id,
    label: options.label,
    options: options.options,
    initialOptions: options.initialOptions,
    optional: options.optional,
  };
}

export function Checkboxes(options: CheckboxesOptions): CheckboxesElement {
  return { type: "checkboxes", ...multiValueOptions("Checkboxes", options) };
}

export function MultiSelect(options: MultiSelectOptions): MultiSelectElement {
  const common = multiValueOptions("MultiSelect", options);
  const { maxSelectedItems, placeholder } = options;
  if (maxSelectedItems !== undefined) {
    if (!Number.isInteger(maxSelectedItems) || maxSelectedItems < 1) {
      throw new Error(
        "MultiSelect maxSelectedItems must be a positive integer"
      );
    }
    if ((options.initialOptions?.length ?? 0) > maxSelectedItems) {
      throw new Error(
        "MultiSelect initialOptions cannot exceed maxSelectedItems"
      );
    }
  }
  return { type: "multi_select", ...common, maxSelectedItems, placeholder };
}

// ============================================================================
// JSX Support
// ============================================================================

interface ReactElement {
  $$typeof: symbol;
  props: Record<string, unknown>;
  type: unknown;
}

function isReactElement(value: unknown): value is ReactElement {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const maybeElement = value as { $$typeof?: unknown };
  if (typeof maybeElement.$$typeof !== "symbol") {
    return false;
  }
  const symbolStr = maybeElement.$$typeof.toString();
  return (
    symbolStr.includes("react.element") ||
    symbolStr.includes("react.transitional.element")
  );
}

type AnyModalElement = ModalElement | ModalChild | SelectOptionElement;

const modalComponentMap = new Map<unknown, string>([
  [Modal, "Modal"],
  [TextInput, "TextInput"],
  [DateInput, "DateInput"],
  [NumberInput, "NumberInput"],
  [Select, "Select"],
  [ExternalSelect, "ExternalSelect"],
  [RadioSelect, "RadioSelect"],
  [Checkboxes, "Checkboxes"],
  [MultiSelect, "MultiSelect"],
  [SelectOption, "SelectOption"],
]);

export function fromReactModalElement(
  element: unknown
): AnyModalElement | null {
  if (!isReactElement(element)) {
    if (isModalElement(element)) {
      return element;
    }
    if (typeof element === "object" && element !== null && "type" in element) {
      return element as ModalChild;
    }
    return null;
  }

  const { type, props } = element;
  const componentName = modalComponentMap.get(type);

  if (!componentName) {
    if (props.children) {
      return convertModalChildren(props.children)[0] ?? null;
    }
    return null;
  }

  const convertedChildren = props.children
    ? convertModalChildren(props.children)
    : [];

  switch (componentName) {
    case "Modal":
      return Modal({
        callbackId: props.callbackId as string,
        title: props.title as string,
        submitLabel: props.submitLabel as string | undefined,
        closeLabel: props.closeLabel as string | undefined,
        notifyOnClose: props.notifyOnClose as boolean | undefined,
        privateMetadata: props.privateMetadata as string | undefined,
        children: filterModalChildren(convertedChildren),
      });

    case "TextInput":
      return TextInput({
        id: props.id as string,
        label: props.label as string,
        placeholder: props.placeholder as string | undefined,
        initialValue: props.initialValue as string | undefined,
        multiline: props.multiline as boolean | undefined,
        optional: props.optional as boolean | undefined,
        maxLength: props.maxLength as number | undefined,
      });

    case "DateInput":
      return DateInput({
        id: props.id as string,
        label: props.label as string,
        placeholder: props.placeholder as string | undefined,
        initialValue: props.initialValue as string | undefined,
        optional: props.optional as boolean | undefined,
      });

    case "NumberInput":
      return NumberInput({
        id: props.id as string,
        label: props.label as string,
        placeholder: props.placeholder as string | undefined,
        initialValue: props.initialValue as number | undefined,
        optional: props.optional as boolean | undefined,
        min: props.min as number | undefined,
        max: props.max as number | undefined,
        decimal: props.decimal as boolean | undefined,
      });

    case "Select":
      return Select({
        dispatchAction: props.dispatchAction as boolean | undefined,
        id: props.id as string,
        label: props.label as string,
        placeholder: props.placeholder as string | undefined,
        options: convertedChildren.filter(isSelectOptionElement),
        initialOption: props.initialOption as string | undefined,
        optional: props.optional as boolean | undefined,
      });

    case "ExternalSelect":
      return ExternalSelect({
        id: props.id as string,
        initialOption: props.initialOption as SelectOptionElement | undefined,
        label: props.label as string,
        placeholder: props.placeholder as string | undefined,
        minQueryLength: props.minQueryLength as number | undefined,
        optional: props.optional as boolean | undefined,
      });

    case "RadioSelect":
      return RadioSelect({
        dispatchAction: props.dispatchAction as boolean | undefined,
        id: props.id as string,
        label: props.label as string,
        options: convertedChildren.filter(isSelectOptionElement),
        initialOption: props.initialOption as string | undefined,
        optional: props.optional as boolean | undefined,
      });

    case "Checkboxes":
    case "MultiSelect": {
      const build = componentName === "Checkboxes" ? Checkboxes : MultiSelect;
      return build({
        ...props,
        id: props.id as string,
        label: props.label as string,
        options: convertedChildren.filter(isSelectOptionElement),
      });
    }

    case "SelectOption":
      return SelectOption({
        label: props.label as string,
        value: props.value as string,
        description: props.description as string | undefined,
      });

    default:
      return null;
  }
}

function convertModalChildren(children: unknown): AnyModalElement[] {
  if (children == null) {
    return [];
  }

  if (Array.isArray(children)) {
    return children.flatMap(convertModalChildren);
  }

  const converted = fromReactModalElement(children);
  if (converted) {
    if (isModalElement(converted)) {
      return converted.children;
    }
    return [converted];
  }

  return [];
}
