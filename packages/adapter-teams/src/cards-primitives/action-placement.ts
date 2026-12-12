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
 * always had. Inputs in an `Actions` render in the body either way, so a select
 * after a button counts as content. `rendersBody` says whether any other leaf
 * child emits an element.
 */
export function hasContentAfterButtons<Child extends PlacementNode>(
  children: readonly Child[],
  rendersBody: (leaf: Child) => boolean
): boolean {
  const leaves: Child[] = [];
  const flatten = (nodes: readonly Child[]) => {
    for (const node of nodes) {
      if (node.type === "section") {
        flatten((node.children ?? []) as readonly Child[]);
      } else {
        leaves.push(node);
      }
    }
  };
  flatten(children);

  const first = leaves.findIndex(
    (leaf) => leaf.type === "actions" && (leaf.children ?? []).some(isButton)
  );
  return (
    first !== -1 &&
    leaves
      .slice(first + 1)
      .some((leaf) =>
        leaf.type === "actions"
          ? (leaf.children ?? []).some(isInput)
          : rendersBody(leaf)
      )
  );
}

/**
 * Drops every action with this `actionId` after the first. Every Action.Submit
 * sends every input on the card, so the card needs one auto-injected Submit
 * however many groups of inputs asked for it.
 */
export function keepFirstAction<Action>(
  actions: Action[],
  actionId: string
): Action[] {
  let seen = false;
  return actions.filter((action) => {
    const data = (action as { data?: { actionId?: unknown } }).data;
    if (data?.actionId !== actionId) {
      return true;
    }
    if (seen) {
      return false;
    }
    seen = true;
    return true;
  });
}
