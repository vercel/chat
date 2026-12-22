// Where a card's buttons go, shared by `cards.ts` and the dependency-free
// `cards-primitives` converter so both subpaths place them the same way.

/** What the placement rule reads: a type, and children on sections and Actions. */
interface PlacementNode {
  children?: readonly unknown[];
  type: string;
}

const childType = (child: unknown): unknown =>
  (child as { type?: unknown }).type;

// Checked by type rather than as "not an input", so an unknown child in
// untyped card JSON doesn't count as a button.
const isButton = (child: unknown): boolean =>
  childType(child) === "button" || childType(child) === "link-button";

const isInput = (child: unknown): boolean =>
  childType(child) === "select" || childType(child) === "radio_select";

/**
 * Whether any body content follows a button in document order, descending into
 * sections.
 *
 * The card's action bar sits below the whole body, so once content follows a
 * button, the bar would pull that button away from what it acts on. Every
 * `Actions` then renders in place as an `ActionSet`, the way Slack places an
 * actions block, and a card whose buttons all come last keeps the action bar it
 * always had. Probe sections as a whole after the first button: a native
 * ColumnSet can emit body content even if it contains only buttons. A section
 * that falls back to footer actions emits no body in the non-inline probe.
 */
export function hasContentAfterButtons<Child extends PlacementNode>(
  children: readonly Child[],
  rendersBody: (node: Child) => boolean
): boolean {
  let sawButton = false;
  const visit = (nodes: readonly Child[]): boolean => {
    for (const node of nodes) {
      if (sawButton) {
        const hasBody =
          node.type === "actions"
            ? (node.children ?? []).some(isInput)
            : rendersBody(node);
        if (hasBody) {
          return true;
        }
      } else if (node.type === "section") {
        if (visit((node.children ?? []) as readonly Child[])) {
          return true;
        }
      } else {
        sawButton =
          node.type === "actions" && (node.children ?? []).some(isButton);
      }
    }
    return false;
  };

  return visit(children);
}

/**
 * Per-card placement state, passed down through sections to every `Actions`.
 * `inline` comes from `hasContentAfterButtons`. Every Action.Submit sends every
 * input on the card, so the card needs one auto-injected Submit however many
 * groups of inputs ask for it; `autoSubmitAdded` records that the first one
 * has. Tracking it here, rather than filtering by `actionId`, leaves a caller's
 * button alone whatever its `id`.
 */
export interface CardPlacement {
  autoSubmitAdded: boolean;
  readonly inline: boolean;
}

/** True for the first group that asks for the auto-injected Submit. */
export function claimAutoSubmit(placement: CardPlacement): boolean {
  if (placement.autoSubmitAdded) {
    return false;
  }
  placement.autoSubmitAdded = true;
  return true;
}
