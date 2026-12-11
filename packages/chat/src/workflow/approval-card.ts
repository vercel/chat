import {
  Actions,
  Button,
  Card,
  type CardChild,
  type CardElement,
  Text,
} from "../cards";

export const APPROVE_ACTION_ID = "approve";
export const DENY_ACTION_ID = "deny";
// Slack enforces a 10-item cap on `visible_to_user_ids`; omit the display hint
// above that so approvals with >10 approvers still post while server-side
// `approvers` enforcement applies to the full list.
const MAX_APPROVAL_VISIBLE_TO_USERS = 10;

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

/** Options for `buildApprovalCard`, extending `ApprovalCardOptions` with optional button visibility. */
export interface BuildApprovalCardOptions extends ApprovalCardOptions {
  /**
   * User IDs allowed to decide. In `buildApprovalCard()`, sets `visibleTo` on
   * the Approve and Deny buttons so platforms like Slack hide them from other
   * users (up to Slack's 10-user limit). This only affects visibility; your
   * webhook receiver (or `requestApproval()`) must still verify the user.
   */
  approvers?: string[];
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
 * Build the pending approval card: body content plus Approve/Deny buttons
 * that POST the click to `webhookUrl`. When `approvers` is non-empty, sets
 * `visibleTo` on the buttons (deduplicated) so platforms that support button
 * visibility (such as Slack via `visible_to_user_ids`) hide them from other
 * users.
 */
export function buildApprovalCard(
  options: BuildApprovalCardOptions,
  webhookUrl: string
): CardElement {
  const uniqueApprovers = options.approvers?.length
    ? [...new Set(options.approvers)]
    : undefined;
  const visibleTo =
    uniqueApprovers && uniqueApprovers.length <= MAX_APPROVAL_VISIBLE_TO_USERS
      ? uniqueApprovers
      : undefined;
  return Card({
    title: options.title,
    subtitle: options.subtitle,
    children: [
      ...buildBody(options),
      Actions([
        Button({
          id: APPROVE_ACTION_ID,
          label: options.approveLabel ?? "Approve",
          style: "primary",
          callbackUrl: webhookUrl,
          ...(visibleTo ? { visibleTo: [...visibleTo] } : {}),
        }),
        Button({
          id: DENY_ACTION_ID,
          label: options.denyLabel ?? "Deny",
          style: "danger",
          callbackUrl: webhookUrl,
          ...(visibleTo ? { visibleTo: [...visibleTo] } : {}),
        }),
      ]),
    ],
  });
}

/**
 * Build the resolved approval card: same body with the buttons replaced by
 * a static outcome line, leaving an audit trail in the thread.
 */
export function buildResolvedCard(
  options: ApprovalCardOptions,
  outcome: string
): CardElement {
  return Card({
    title: options.title,
    subtitle: options.subtitle,
    children: [...buildBody(options), Text(outcome)],
  });
}
