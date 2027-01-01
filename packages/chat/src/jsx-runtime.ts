/**
 * Custom JSX runtime for chat cards.
 *
 * This allows using JSX syntax without React. Configure your bundler:
 *
 * tsconfig.json:
 * {
 *   "compilerOptions": {
 *     "jsx": "react-jsx",
 *     "jsxImportSource": "chat"
 *   }
 * }
 *
 * Or per-file:
 * /** @jsxImportSource chat *\/
 *
 * Usage:
 * ```tsx
 * import { Card, Text, Button, Actions } from "chat";
 *
 * const card = (
 *   <Card title="Order #1234">
 *     <Text>Your order is ready!</Text>
 *     <Actions>
 *       <Button id="pickup" style="primary">Schedule Pickup</Button>
 *     </Actions>
 *   </Card>
 * );
 * ```
 */

import {
  Actions,
  type ActionsElement,
  Button,
  type ButtonElement,
  type ButtonOptions,
  type ButtonStyle,
  Card,
  type CardChild,
  type CardElement,
  CardLink,
  type CardOptions,
  type CardWidth,
  Chart,
  type ChartDefinition,
  type ChartElement,
  Divider,
  type DividerElement,
  Field,
  type FieldElement,
  Fields,
  type FieldsElement,
  Image,
  type ImageElement,
  LinkButton,
  type LinkButtonElement,
  type LinkButtonOptions,
  type LinkElement,
  Section,
  type SectionElement,
  type SectionOptions,
  Table,
  type TableElement,
  type TableOptions,
  Text,
  type TextElement,
  type TextOptions,
} from "./cards";

import {
  Checkboxes,
  type CheckboxesElement,
  type CheckboxesOptions,
  DateInput,
  type DateInputElement,
  type DateInputOptions,
  ExternalSelect,
  type ExternalSelectElement,
  type ExternalSelectOptions,
  filterModalChildren,
  isModalElement,
  isSelectOptionElement,
  Modal,
  type ModalChild,
  type ModalElement,
  type ModalOptions,
  MultiSelect,
  type MultiSelectElement,
  type MultiSelectOptions,
  NumberInput,
  type NumberInputElement,
  type NumberInputOptions,
  RadioSelect,
  type RadioSelectElement,
  type RadioSelectOptions,
  Select,
  type SelectElement,
  SelectOption,
  type SelectOptionElement,
  type SelectOptions,
  TextInput,
  type TextInputElement,
  type TextInputOptions,
} from "./modals";

// Symbol to identify our JSX elements before they're processed
const JSX_ELEMENT = Symbol.for("chat.jsx.element");

// ============================================================================
// JSX Props Types - Strongly typed props for each component
// ============================================================================

/** Props for Card component in JSX */
export interface CardProps {
  children?: unknown;
  imageUrl?: string;
  subtitle?: string;
  title?: string;
  width?: CardWidth;
}

/** Props for Text component in JSX */
export interface TextProps extends TextOptions {
  children?: string | number | (string | number | undefined)[];
}

/** Props for Button component in JSX */
export interface ButtonProps {
  /** Text screen readers announce instead of the visible button label on Slack. */
  accessibilityLabel?: string;
  actionType?: "action" | "modal";
  callbackUrl?: string;
  children?: string | number | (string | number | undefined)[];
  disabled?: boolean;
  id: string;
  label?: string;
  style?: ButtonStyle;
  /** Hover text for the button. Rendered by Teams only; other adapters ignore it */
  tooltip?: string;
  value?: string;
  /** User IDs that can see the button. Rendered by Slack only; other adapters show the button to everyone. Hides the button but does not restrict who can trigger its action */
  visibleTo?: string[];
}

/** Props for LinkButton component in JSX */
export interface LinkButtonProps {
  /** Text screen readers announce instead of the visible button label on Slack. */
  accessibilityLabel?: string;
  children?: string | number | (string | number | undefined)[];
  id?: string;
  label?: string;
  style?: ButtonStyle;
  /** Hover text for the button. Rendered by Teams only; other adapters ignore it */
  tooltip?: string;
  url: string;
  /** User IDs that can see the button. Rendered by Slack only; other adapters show the button to everyone. Hides the button but does not restrict who can trigger its action */
  visibleTo?: string[];
}

/** Props for CardLink component in JSX */
export interface CardLinkProps {
  children?: string | number | (string | number | undefined)[];
  label?: string;
  url: string;
}

/** Props for Image component in JSX */
export interface ImageProps {
  alt?: string;
  url: string;
}

/** Props for Field component in JSX */
export interface FieldProps {
  label: string;
  value: string;
}

/** Props for container components (Section, Actions, Fields) */
export interface ContainerProps {
  children?: unknown;
}

/** Props for a section with an optional portable layout hint. */
export interface SectionProps extends ContainerProps, SectionOptions {}

/** Props for Divider component (no props) */
export type DividerProps = Record<string, never>;

/** Props for Modal component in JSX */
export interface ModalProps {
  callbackId: string;
  callbackUrl?: string;
  children?: unknown;
  closeLabel?: string;
  notifyOnClose?: boolean;
  privateMetadata?: string;
  submitLabel?: string;
  title: string;
}

/** Props for TextInput component in JSX */
export interface TextInputProps {
  id: string;
  initialValue?: string;
  label: string;
  maxLength?: number;
  multiline?: boolean;
  optional?: boolean;
  placeholder?: string;
}

/** Props for DateInput component in JSX */
export interface DateInputProps {
  id: string;
  initialValue?: string;
  label: string;
  optional?: boolean;
  placeholder?: string;
}

/** Props for NumberInput component in JSX */
export interface NumberInputProps {
  decimal?: boolean;
  id: string;
  initialValue?: number;
  label: string;
  max?: number;
  min?: number;
  optional?: boolean;
  placeholder?: string;
}

/** Props for Select component in JSX */
export interface SelectProps {
  children?: unknown;
  dispatchAction?: boolean;
  id: string;
  initialOption?: string;
  label: string;
  optional?: boolean;
  placeholder?: string;
}

/** Props for ExternalSelect component in JSX */
export interface ExternalSelectProps {
  id: string;
  initialOption?: { label: string; value: string };
  label: string;
  minQueryLength?: number;
  optional?: boolean;
  placeholder?: string;
}

export type CheckboxesProps = Omit<CheckboxesOptions, "options"> &
  ContainerProps;
export type MultiSelectProps = Omit<MultiSelectOptions, "options"> &
  ContainerProps;

/** Props for SelectOption component in JSX */
export interface SelectOptionProps {
  description?: string;
  label: string;
  value: string;
}

/** Props for Table component in JSX (a Table has no children, so its props are its options) */
export type TableProps = TableOptions;

/** Props for Chart component in JSX */
export interface ChartProps {
  chart: ChartDefinition;
  title: string;
}

/** Union of all valid JSX props */
export type CardJSXProps =
  | CardProps
  | TextProps
  | ButtonProps
  | LinkButtonProps
  | CardLinkProps
  | ImageProps
  | FieldProps
  | ContainerProps
  | DividerProps
  | ModalProps
  | TextInputProps
  | DateInputProps
  | NumberInputProps
  | SelectProps
  | ExternalSelectProps
  | CheckboxesProps
  | MultiSelectProps
  | SelectOptionProps
  | TableProps
  | ChartProps
  | SectionProps;

/** Component function type with proper overloads */
type CardComponentFunction =
  | typeof Card
  | typeof Text
  | typeof Button
  | typeof LinkButton
  | typeof CardLink
  | typeof Image
  | typeof Field
  | typeof Divider
  | typeof Section
  | typeof Actions
  | typeof Fields
  | typeof Modal
  | typeof TextInput
  | typeof DateInput
  | typeof NumberInput
  | typeof Select
  | typeof ExternalSelect
  | typeof RadioSelect
  | typeof Checkboxes
  | typeof MultiSelect
  | typeof SelectOption
  | typeof Table
  | typeof Chart;

/**
 * Represents a JSX element from the chat JSX runtime.
 * This is the type returned when using JSX syntax with chat components.
 */
export interface CardJSXElement<P extends CardJSXProps = CardJSXProps> {
  $$typeof: typeof JSX_ELEMENT;
  children: unknown[];
  props: P;
  type: CardComponentFunction;
}

/** Union of all element types that can be produced by chat components */
export type ChatElement =
  | CardJSXElement
  | CardElement
  | TextElement
  | ButtonElement
  | LinkButtonElement
  | LinkElement
  | ImageElement
  | DividerElement
  | ActionsElement
  | SectionElement
  | FieldsElement
  | FieldElement
  | ModalElement
  | TextInputElement
  | DateInputElement
  | NumberInputElement
  | SelectElement
  | ExternalSelectElement
  | SelectOptionElement
  | RadioSelectElement
  | CheckboxesElement
  | MultiSelectElement
  | TableElement
  | ChartElement;

// ============================================================================
// JSX Component Function Types
// ============================================================================

export interface CardComponent {
  (options?: CardOptions): CardElement;
  (props: CardProps): ChatElement;
}

export interface TextComponent {
  (content: string, options?: TextOptions): TextElement;
  (props: TextProps): ChatElement;
}

export interface ButtonComponent {
  (options: ButtonOptions): ButtonElement;
  (props: ButtonProps): ChatElement;
}

export interface LinkButtonComponent {
  (options: LinkButtonOptions): LinkButtonElement;
  (props: LinkButtonProps): ChatElement;
}

export interface CardLinkComponent {
  (options: { url: string; label: string }): LinkElement;
  (props: CardLinkProps): ChatElement;
}

export interface ImageComponent {
  (options: { url: string; alt?: string }): ImageElement;
  (props: ImageProps): ChatElement;
}

export interface FieldComponent {
  (options: { label: string; value: string }): FieldElement;
  (props: FieldProps): ChatElement;
}

export interface DividerComponent {
  (): DividerElement;
  (props: DividerProps): ChatElement;
}

export interface SectionComponent {
  // biome-ignore lint/style/useUnifiedTypeSignatures: Retain compatibility with groups.map(Section).
  (children: CardChild[]): SectionElement;
  (children: CardChild[], options?: SectionOptions): SectionElement;
  (props: SectionProps): ChatElement;
}

export interface ActionsComponent {
  (
    children: (
      | ButtonElement
      | LinkButtonElement
      | SelectElement
      | RadioSelectElement
    )[]
  ): ActionsElement;
  (props: ContainerProps): ChatElement;
}

export interface FieldsComponent {
  (children: FieldElement[]): FieldsElement;
  (props: ContainerProps): ChatElement;
}

export interface ModalComponent {
  (options: ModalOptions): ModalElement;
  (props: ModalProps): ChatElement;
}

export interface TextInputComponent {
  (options: TextInputOptions): TextInputElement;
  (props: TextInputProps): ChatElement;
}

export interface DateInputComponent {
  (options: DateInputOptions): DateInputElement;
  (props: DateInputProps): ChatElement;
}

export interface NumberInputComponent {
  (options: NumberInputOptions): NumberInputElement;
  (props: NumberInputProps): ChatElement;
}

export interface SelectComponent {
  (options: SelectOptions): SelectElement;
  (props: SelectProps): ChatElement;
}

export interface ExternalSelectComponent {
  (options: ExternalSelectOptions): ExternalSelectElement;
  (props: ExternalSelectProps): ChatElement;
}

export interface SelectOptionComponent {
  (options: {
    label: string;
    value: string;
    description?: string;
  }): SelectOptionElement;
  (props: SelectOptionProps): ChatElement;
}

export interface RadioSelectComponent {
  (options: RadioSelectOptions): RadioSelectElement;
  (props: SelectProps): ChatElement;
}

export interface CheckboxesComponent {
  (options: CheckboxesOptions): CheckboxesElement;
  (props: CheckboxesProps): ChatElement;
}

export interface MultiSelectComponent {
  (options: MultiSelectOptions): MultiSelectElement;
  (props: MultiSelectProps): ChatElement;
}

export interface TableComponent {
  (options: TableOptions): TableElement;
  (props: TableProps): ChatElement;
}

export interface ChartComponent {
  (options: { chart: ChartDefinition; title: string }): ChartElement;
  (props: ChartProps): ChatElement;
}

// Internal alias for backwards compatibility
type JSXElement = CardJSXElement;

/**
 * Check if a value is a JSX element from our runtime.
 */
function isJSXElement(value: unknown): value is JSXElement {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as JSXElement).$$typeof === JSX_ELEMENT
  );
}

/** Non-null card element for children arrays */
type CardChildOrNested =
  | CardChild
  | ButtonElement
  | LinkButtonElement
  | LinkElement
  | FieldElement
  | SelectElement
  | ExternalSelectElement
  | SelectOptionElement
  | RadioSelectElement
  | CheckboxesElement
  | MultiSelectElement;

/**
 * Process children, converting JSX elements to card elements.
 */
function processChildren(children: unknown): CardChildOrNested[] {
  if (children == null) {
    return [];
  }

  if (Array.isArray(children)) {
    return children.flatMap(processChildren);
  }

  // If it's a JSX element, resolve it
  if (isJSXElement(children)) {
    const resolved = resolveJSXElement(children);
    if (resolved) {
      return [resolved as CardChildOrNested];
    }
    return [];
  }

  // If it's already a card element, return it
  if (typeof children === "object" && "type" in children) {
    return [children as CardChildOrNested];
  }

  // If it's a string or number, it might be text content for a Button or Text
  if (typeof children === "string" || typeof children === "number") {
    // Return as string, the component will handle it
    return [String(children) as unknown as CardChildOrNested];
  }

  return [];
}

/** Any card element type that can be created */
type AnyCardElement =
  | CardElement
  | CardChild
  | ButtonElement
  | LinkButtonElement
  | FieldElement
  | ModalElement
  | ModalChild
  | ExternalSelectElement
  | SelectOptionElement
  | null;

/**
 * Type guard to check if props match TextProps
 */
function isTextProps(props: CardJSXProps): props is TextProps {
  return !("id" in props || "url" in props || "label" in props);
}

/**
 * Type guard to check if props match ButtonProps
 */
function isButtonProps(props: CardJSXProps): props is ButtonProps {
  return "id" in props && typeof props.id === "string" && !("url" in props);
}

/**
 * Type guard to check if props match LinkButtonProps
 */
function isLinkButtonProps(props: CardJSXProps): props is LinkButtonProps {
  return "url" in props && typeof props.url === "string";
}

/**
 * Type guard to check if props match CardLinkProps
 */
export function isCardLinkProps(props: CardJSXProps): props is CardLinkProps {
  return (
    "url" in props &&
    typeof props.url === "string" &&
    !("id" in props) &&
    !("alt" in props) &&
    !("style" in props)
  );
}

/**
 * Type guard to check if props match ImageProps
 */
function isImageProps(props: CardJSXProps): props is ImageProps {
  return "url" in props && typeof props.url === "string";
}

/**
 * Type guard to check if props match FieldProps
 */
function isFieldProps(props: CardJSXProps): props is FieldProps {
  return (
    "label" in props &&
    "value" in props &&
    typeof props.label === "string" &&
    typeof props.value === "string"
  );
}

/**
 * Type guard to check if props match ModalProps
 */
function isModalProps(props: CardJSXProps): props is ModalProps {
  return "callbackId" in props && "title" in props;
}

/**
 * Type guard to check if props match TextInputProps
 */
function isTextInputProps(props: CardJSXProps): props is TextInputProps {
  return (
    "id" in props &&
    "label" in props &&
    !("options" in props) &&
    !("value" in props)
  );
}

/**
 * DateInput and NumberInput carry no discriminating prop beyond the id/label every input has — they are
 * told apart by the component identity already matched in `resolveJSXElement`, so both guards share one
 * predicate and differ only in the type they narrow to.
 */
function hasIdAndLabel(props: CardJSXProps): boolean {
  return "id" in props && "label" in props;
}

/**
 * Type guard to check if props match DateInputProps
 */
function isDateInputProps(props: CardJSXProps): props is DateInputProps {
  return hasIdAndLabel(props);
}

/**
 * Type guard to check if props match NumberInputProps
 */
function isNumberInputProps(props: CardJSXProps): props is NumberInputProps {
  return hasIdAndLabel(props);
}

/**
 * Type guard to check if props match SelectProps
 */
function isSelectProps(props: CardJSXProps): props is SelectProps {
  return "id" in props && "label" in props && !("value" in props);
}

/**
 * Type guard to check if props match ExternalSelectProps
 */
function isExternalSelectProps(
  props: CardJSXProps
): props is ExternalSelectProps {
  return (
    "id" in props &&
    "label" in props &&
    !("value" in props) &&
    !("children" in props)
  );
}

/**
 * Type guard to check if props match SelectOptionProps
 */
function isSelectOptionProps(props: CardJSXProps): props is SelectOptionProps {
  return "label" in props && "value" in props && !("id" in props);
}

/**
 * Resolve a JSX element by calling its component function.
 * Transforms JSX props into the format each builder function expects.
 */
function resolveJSXElement(element: JSXElement): AnyCardElement {
  const { type, props, children } = element;

  // Process children first
  const processedChildren = processChildren(children);
  if (
    type !== Modal &&
    processedChildren.some(
      (child) =>
        typeof child === "object" &&
        "type" in child &&
        (child.type === "checkboxes" || child.type === "multi_select")
    )
  ) {
    throw new Error("Checkboxes and MultiSelect must be children of Modal");
  }

  // Use identity comparison to determine which builder function this is
  // This is necessary because function names get minified in production builds
  if (type === Text) {
    // Text(content: string, options?: TextOptions)
    // JSX children become the content string
    const textProps: TextProps = isTextProps(props) ? props : {};
    const content =
      processedChildren.length > 0
        ? processedChildren.map(String).join("")
        : String(textProps.children ?? "");
    return Text(content, textProps);
  }

  if (type === Section) {
    // Section takes array as first argument
    return Section(processedChildren as CardChild[], {
      layout: "layout" in props ? props.layout : undefined,
    });
  }

  if (type === Actions) {
    // Actions takes array of ButtonElements, LinkButtonElements, SelectElements, and RadioSelectElements
    return Actions(
      processedChildren as (
        | ButtonElement
        | LinkButtonElement
        | SelectElement
        | RadioSelectElement
      )[]
    );
  }

  if (type === Fields) {
    // Fields takes array of FieldElements
    return Fields(processedChildren as FieldElement[]);
  }

  if (type === Button) {
    // Button({ id, label, style, value })
    // JSX children become the label
    if (!isButtonProps(props)) {
      throw new Error("Button requires an 'id' prop");
    }
    const label =
      processedChildren.length > 0
        ? processedChildren.map(String).join("")
        : (props.label ?? "");
    return Button({
      id: props.id,
      label,
      style: props.style,
      value: props.value,
      actionType: props.actionType,
      callbackUrl: props.callbackUrl,
      disabled: props.disabled,
      accessibilityLabel: props.accessibilityLabel,
      tooltip: props.tooltip,
      visibleTo: props.visibleTo,
    });
  }

  if (type === LinkButton) {
    // LinkButton({ url, label, style })
    // JSX children become the label
    if (!isLinkButtonProps(props)) {
      throw new Error("LinkButton requires a 'url' prop");
    }
    const label =
      processedChildren.length > 0
        ? processedChildren.map(String).join("")
        : (props.label ?? "");
    return LinkButton({
      id: props.id,
      url: props.url,
      label,
      style: props.style,
      accessibilityLabel: props.accessibilityLabel,
      tooltip: props.tooltip,
      visibleTo: props.visibleTo,
    });
  }

  if (type === CardLink) {
    // CardLink({ url, label })
    // JSX children become the label
    if (!isCardLinkProps(props)) {
      throw new Error("CardLink requires a 'url' prop");
    }
    const label =
      processedChildren.length > 0
        ? processedChildren.map(String).join("")
        : (props.label ?? "");
    return CardLink({
      url: props.url,
      label,
    });
  }

  if (type === Image) {
    // Image({ url, alt })
    if (!isImageProps(props)) {
      throw new Error("Image requires a 'url' prop");
    }
    return Image({ url: props.url, alt: props.alt });
  }

  if (type === Field) {
    // Field({ label, value })
    if (!isFieldProps(props)) {
      throw new Error("Field requires 'label' and 'value' props");
    }
    return Field({
      label: props.label,
      value: props.value,
    });
  }

  if (type === Divider) {
    // Divider() - no args
    return Divider();
  }

  // Modal components
  if (type === Modal) {
    if (!isModalProps(props)) {
      throw new Error("Modal requires 'callbackId' and 'title' props");
    }
    return Modal({
      callbackId: props.callbackId,
      callbackUrl: props.callbackUrl,
      title: props.title,
      submitLabel: props.submitLabel,
      closeLabel: props.closeLabel,
      notifyOnClose: props.notifyOnClose,
      privateMetadata: props.privateMetadata,
      children: filterModalChildren(processedChildren),
    });
  }

  if (type === TextInput) {
    if (!isTextInputProps(props)) {
      throw new Error("TextInput requires 'id' and 'label' props");
    }
    return TextInput({
      id: props.id,
      label: props.label,
      placeholder: props.placeholder,
      initialValue: props.initialValue,
      multiline: props.multiline,
      optional: props.optional,
      maxLength: props.maxLength,
    });
  }

  if (type === DateInput) {
    if (!isDateInputProps(props)) {
      throw new Error("DateInput requires 'id' and 'label' props");
    }
    return DateInput({
      id: props.id,
      label: props.label,
      placeholder: props.placeholder,
      initialValue: props.initialValue,
      optional: props.optional,
    });
  }

  if (type === NumberInput) {
    if (!isNumberInputProps(props)) {
      throw new Error("NumberInput requires 'id' and 'label' props");
    }
    return NumberInput({
      id: props.id,
      label: props.label,
      placeholder: props.placeholder,
      initialValue: props.initialValue,
      optional: props.optional,
      min: props.min,
      max: props.max,
      decimal: props.decimal,
    });
  }

  if (type === Select) {
    if (!isSelectProps(props)) {
      throw new Error("Select requires 'id' and 'label' props");
    }
    return Select({
      dispatchAction: props.dispatchAction,
      id: props.id,
      label: props.label,
      placeholder: props.placeholder,
      initialOption: props.initialOption,
      optional: props.optional,
      options: processedChildren as SelectOptionElement[],
    });
  }

  if (type === ExternalSelect) {
    if (!isExternalSelectProps(props)) {
      throw new Error("ExternalSelect requires 'id' and 'label' props");
    }
    return ExternalSelect({
      id: props.id,
      initialOption: props.initialOption,
      label: props.label,
      placeholder: props.placeholder,
      minQueryLength: props.minQueryLength,
      optional: props.optional,
    });
  }

  if (type === RadioSelect) {
    if (!isSelectProps(props)) {
      throw new Error("RadioSelect requires 'id' and 'label' props");
    }
    return RadioSelect({
      dispatchAction: props.dispatchAction,
      id: props.id,
      label: props.label,
      initialOption: props.initialOption,
      optional: props.optional,
      options: processedChildren as SelectOptionElement[],
    });
  }

  if (type === Checkboxes || type === MultiSelect) {
    if (!hasIdAndLabel(props)) {
      const name = type === Checkboxes ? "Checkboxes" : "MultiSelect";
      throw new Error(`${name} requires 'id' and 'label' props`);
    }
    return type({
      ...(props as MultiSelectProps),
      options: processedChildren.filter(isSelectOptionElement),
    });
  }

  if (type === SelectOption) {
    if (!isSelectOptionProps(props)) {
      throw new Error("SelectOption requires 'label' and 'value' props");
    }
    return SelectOption({
      label: props.label,
      value: props.value,
      description: props.description,
    });
  }

  if (type === Table) {
    // Table() copies each option by name, so a new option is added there once
    // and reaches JSX without a second list here.
    return Table(props as TableProps);
  }

  if (type === Chart) {
    const chartProps = props as ChartProps;
    return Chart({
      title: chartProps.title,
      chart: chartProps.chart,
    });
  }

  // Default: Card({ title, subtitle, imageUrl, width, children }).
  // Every other component is dispatched by identity above, so a cast is
  // safe here and avoids a prop-name allowlist that silently drops new props.
  const cardProps = props as CardProps;
  return Card({
    title: cardProps.title,
    subtitle: cardProps.subtitle,
    imageUrl: cardProps.imageUrl,
    width: cardProps.width,
    children: processedChildren as CardChild[],
  });
}

/**
 * JSX factory function (used by the JSX transform).
 * Creates a lazy JSX element that will be resolved when needed.
 */
export function jsx<P extends CardJSXProps>(
  type: CardComponentFunction,
  props: P & { children?: unknown },
  _key?: string
): CardJSXElement<P> {
  const { children, ...restProps } = props;
  return {
    $$typeof: JSX_ELEMENT,
    type,
    props: restProps as P,
    children: children != null ? [children] : [],
  };
}

/**
 * JSX factory for elements with multiple children.
 */
export function jsxs<P extends CardJSXProps>(
  type: CardComponentFunction,
  props: P & { children?: unknown },
  _key?: string
): CardJSXElement<P> {
  const { children, ...restProps } = props;
  let resolvedChildren: unknown[];
  if (Array.isArray(children)) {
    resolvedChildren = children;
  } else if (children != null) {
    resolvedChildren = [children];
  } else {
    resolvedChildren = [];
  }
  return {
    $$typeof: JSX_ELEMENT,
    type,
    props: restProps as P,
    children: resolvedChildren,
  };
}

/**
 * Development JSX factory (same as jsx, but called in dev mode).
 */
export const jsxDEV = jsx;

/**
 * Fragment support (flattens children).
 */
export function Fragment(props: { children?: unknown }): CardChild[] {
  return processChildren(props.children) as CardChild[];
}

/**
 * Convert a JSX element tree to a CardElement.
 * Call this on the root JSX element to get a usable CardElement.
 */
export function toCardElement(jsxElement: unknown): CardElement | null {
  if (isJSXElement(jsxElement)) {
    const resolved = resolveJSXElement(jsxElement);
    if (
      resolved &&
      typeof resolved === "object" &&
      "type" in resolved &&
      resolved.type === "card"
    ) {
      return resolved as CardElement;
    }
  }

  // Already a CardElement
  if (
    typeof jsxElement === "object" &&
    jsxElement !== null &&
    "type" in jsxElement &&
    (jsxElement as CardElement).type === "card"
  ) {
    return jsxElement as CardElement;
  }

  return null;
}

export function toModalElement(jsxElement: unknown): ModalElement | null {
  if (isJSXElement(jsxElement)) {
    const resolved = resolveJSXElement(jsxElement);
    if (
      resolved &&
      typeof resolved === "object" &&
      "type" in resolved &&
      resolved.type === "modal"
    ) {
      return resolved as ModalElement;
    }
  }
  if (isModalElement(jsxElement)) {
    return jsxElement;
  }
  return null;
}

/**
 * Check if a value is a JSX element (from our runtime or React).
 */
export function isJSX(value: unknown): boolean {
  if (isJSXElement(value)) {
    return true;
  }
  // Check for React elements
  if (
    typeof value === "object" &&
    value !== null &&
    "$$typeof" in value &&
    typeof (value as { $$typeof: unknown }).$$typeof === "symbol"
  ) {
    const symbolStr = (value as { $$typeof: symbol }).$$typeof.toString();
    return (
      symbolStr.includes("react.element") ||
      symbolStr.includes("react.transitional.element")
    );
  }
  return false;
}

// biome-ignore lint/style/noNamespace: JSX namespace required by TypeScript JSX transform
export namespace JSX {
  export type Element = ChatElement;
  // biome-ignore lint/complexity/noBannedTypes: Required for JSX namespace
  export type IntrinsicElements = {};
  export interface IntrinsicAttributes {
    key?: string | number;
  }
  export interface ElementChildrenAttribute {
    // biome-ignore lint/complexity/noBannedTypes: Required for JSX children attribute
    children: {};
  }
}
