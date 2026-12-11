import {
  Actions,
  type ActionsElement,
  Button,
  Card,
  type CardChild,
  type CardElement,
  isCardElement,
  Text,
} from "../cards";
import { type ChatElement, isJSX, toCardElement } from "../jsx-runtime";

export const APPROVE_ACTION_ID = "approve";
export const DENY_ACTION_ID = "deny";

/** Options describing the approval card posted by `requestApproval`. */
export interface ApprovalCardOptions {
  /** Label for the approve button. Default: "Approve" */
  approveLabel?: string;
  /** Label for the deny button. Default: "Deny" */
  denyLabel?: string;
  /** Optional body text (markdown) rendered above the fields */
  description?: string;
  /** Key/value pairs rendered as a bold-label list on the card */
  fields?: Record<string, string>;
  /** Optional subtitle rendered under the title */
  subtitle?: string;
  /** Card title, e.g. "Deploy v1.2.3?" */
  title: string;
}

/**
 * Custom card options for `requestApproval`, letting agents and handlers post
 * any `CardElement` (such as charts, tables, selects, or inputs).
 */
export interface CustomApprovalCardOptions {
  /** Label for the auto-appended approve button when `card` has no approve/deny buttons. Default: "Approve" */
  approveLabel?: string;
  /**
   * Custom `CardElement` (or Chat JSX `<Card>`) to post for approval.
   *
   * When the card already includes `Button` elements with `id: "approve"` or
   * `id: "deny"`, their `callbackUrl` is wired to the workflow webhook in
   * place. Otherwise, an `Actions` row with Approve and Deny buttons is
   * appended automatically.
   */
  card: CardElement | ChatElement;
  /** Label for the auto-appended deny button when `card` has no approve/deny buttons. Default: "Deny" */
  denyLabel?: string;
  description?: never;
  fields?: never;
  subtitle?: never;
  /** Optional label for unauthorized-click notices. Overrides `card.title` when set. */
  title?: string;
}

/** Standard or custom card options accepted by the approval card builders. */
export type AnyApprovalCardOptions =
  | ApprovalCardOptions
  | CustomApprovalCardOptions;

function isCustomCardOptions(
  options: AnyApprovalCardOptions
): options is CustomApprovalCardOptions {
  return "card" in options && options.card !== undefined;
}

function normalizeApprovalCard(card: unknown): CardElement {
  if (isCardElement(card) && Array.isArray(card.children)) {
    return card;
  }
  if (isJSX(card)) {
    const converted = toCardElement(card);
    if (converted && Array.isArray(converted.children)) {
      return converted;
    }
  }
  throw new Error(
    "requestApproval() requires `card` to be a CardElement created with Card() or a Chat JSX <Card> element"
  );
}

function isApprovalActionId(id: string): boolean {
  return id === APPROVE_ACTION_ID || id === DENY_ACTION_ID;
}

interface WireResult {
  children: CardChild[];
  enabledApprovalButtons: number;
  foundApprovalButtons: number;
}

function wireApprovalButtons(
  children: CardChild[],
  webhookUrl: string
): WireResult {
  let foundApprovalButtons = 0;
  let enabledApprovalButtons = 0;
  const nextChildren: CardChild[] = [];

  for (const child of children) {
    if (child.type === "actions") {
      const seenDecisionIds = new Set<string>();
      const nextActionChildren = child.children.map((el) => {
        if (el.type === "button" && isApprovalActionId(el.id)) {
          if (el.actionType === "modal") {
            throw new Error(
              `Approval card "${el.id}" button cannot use actionType: "modal"`
            );
          }
          if (seenDecisionIds.has(el.id)) {
            throw new Error(
              `Approval card cannot have multiple "${el.id}" buttons in the same Actions row; place each in its own Actions row`
            );
          }
          seenDecisionIds.add(el.id);
          foundApprovalButtons++;
          if (!el.disabled) {
            enabledApprovalButtons++;
            return { ...el, callbackUrl: webhookUrl };
          }
          return el;
        }
        return el;
      });
      nextChildren.push({ type: "actions", children: nextActionChildren });
    } else if (child.type === "section") {
      const nested = wireApprovalButtons(child.children, webhookUrl);
      foundApprovalButtons += nested.foundApprovalButtons;
      enabledApprovalButtons += nested.enabledApprovalButtons;
      nextChildren.push({ ...child, children: nested.children });
    } else {
      nextChildren.push(child);
    }
  }

  return {
    children: nextChildren,
    foundApprovalButtons,
    enabledApprovalButtons,
  };
}

function stripInteractiveChildren(children: CardChild[]): CardChild[] {
  const nextChildren: CardChild[] = [];
  for (const child of children) {
    if (child.type === "text_input") {
      continue;
    }
    if (child.type === "actions") {
      const linksOnly = child.children.filter(
        (
          el
        ): el is Extract<
          ActionsElement["children"][number],
          { type: "link-button" }
        > => el.type === "link-button"
      );
      if (linksOnly.length > 0) {
        nextChildren.push({ type: "actions", children: linksOnly });
      }
      continue;
    }
    if (child.type === "section") {
      const nested = stripInteractiveChildren(child.children);
      if (nested.length > 0) {
        nextChildren.push({ ...child, children: nested });
      }
      continue;
    }
    nextChildren.push(child);
  }
  return nextChildren;
}

function defaultApprovalButtons(
  options: Pick<ApprovalCardOptions, "approveLabel" | "denyLabel">,
  webhookUrl: string
): ActionsElement["children"] {
  return [
    Button({
      id: APPROVE_ACTION_ID,
      label: options.approveLabel ?? "Approve",
      style: "primary",
      callbackUrl: webhookUrl,
    }),
    Button({
      id: DENY_ACTION_ID,
      label: options.denyLabel ?? "Deny",
      style: "danger",
      callbackUrl: webhookUrl,
    }),
  ];
}

function defaultApprovalActions(
  options: Pick<ApprovalCardOptions, "approveLabel" | "denyLabel">,
  webhookUrl: string
): ActionsElement {
  return Actions(defaultApprovalButtons(options, webhookUrl));
}

/**
 * Append default Approve/Deny buttons to a custom card. If the card ends with
 * an input-only `Actions` row (`Select` / `RadioSelect` with no buttons), merge
 * the buttons into that row so Teams does not inject an extra auto-submit
 * button for the select row.
 */
function appendDefaultApprovalActions(
  children: CardChild[],
  options: Pick<ApprovalCardOptions, "approveLabel" | "denyLabel">,
  webhookUrl: string
): CardChild[] {
  const buttons = defaultApprovalButtons(options, webhookUrl);
  const last = children.at(-1);
  if (
    last?.type === "actions" &&
    last.children.some(
      (el) => el.type === "select" || el.type === "radio_select"
    ) &&
    !last.children.some((el) => el.type === "button")
  ) {
    return [
      ...children.slice(0, -1),
      { type: "actions", children: [...last.children, ...buttons] },
    ];
  }
  return [...children, Actions(buttons)];
}

function buildBody(options: ApprovalCardOptions): CardChild[] {
  const children: CardChild[] = [];
  if (options.description) {
    children.push(Text(options.description));
  }
  if (options.fields) {
    const lines = Object.entries(options.fields).map(
      ([key, value]) => `**${key}:** ${value}`
    );
    if (lines.length > 0) {
      children.push(Text(lines.join("\n")));
    }
  }
  return children;
}

/**
 * Resolve a human-readable label for notices (such as unauthorized clicks).
 * `options.title` takes precedence over `card.title`.
 */
export function getApprovalCardLabel(
  options: AnyApprovalCardOptions
): string | undefined {
  const fromOption = options.title?.trim();
  if (fromOption) {
    return fromOption;
  }
  if (isCustomCardOptions(options)) {
    const normalized = normalizeApprovalCard(options.card);
    const fromCard = normalized.title?.trim();
    if (fromCard) {
      return fromCard;
    }
  }
  return undefined;
}

/**
 * Build the pending approval card: body content (or custom `CardElement`) plus
 * Approve/Deny buttons that POST the click to `webhookUrl`.
 */
export function buildApprovalCard(
  options: AnyApprovalCardOptions,
  webhookUrl: string
): CardElement {
  if (isCustomCardOptions(options)) {
    const card = normalizeApprovalCard(options.card);
    const wired = wireApprovalButtons(card.children, webhookUrl);
    if (wired.foundApprovalButtons > 0 && wired.enabledApprovalButtons === 0) {
      throw new Error(
        "Custom approval card must include at least one enabled approve or deny button"
      );
    }
    const children =
      wired.foundApprovalButtons > 0
        ? wired.children
        : appendDefaultApprovalActions(wired.children, options, webhookUrl);
    return {
      ...card,
      children,
    };
  }

  return Card({
    title: options.title,
    subtitle: options.subtitle,
    children: [
      ...buildBody(options),
      defaultApprovalActions(options, webhookUrl),
    ],
  });
}

/**
 * Build the resolved approval card: same body (or custom card with interactive
 * controls removed) plus a static outcome line, leaving an audit trail in the
 * thread.
 */
export function buildResolvedCard(
  options: AnyApprovalCardOptions,
  outcome: string
): CardElement {
  if (isCustomCardOptions(options)) {
    const card = normalizeApprovalCard(options.card);
    return {
      ...card,
      children: [...stripInteractiveChildren(card.children), Text(outcome)],
    };
  }

  return Card({
    title: options.title,
    subtitle: options.subtitle,
    children: [...buildBody(options), Text(outcome)],
  });
}
