import { convertTeamsEmojiPlaceholders } from "../format";
import type {
  TeamsActionsElement,
  TeamsAdaptiveCard,
  TeamsButtonElement,
  TeamsCardChild,
  TeamsCardElement,
  TeamsFieldsElement,
  TeamsImageElement,
  TeamsLinkButtonElement,
  TeamsLinkElement,
  TeamsRadioSelectElement,
  TeamsSectionElement,
  TeamsSelectElement,
  TeamsTableAlignment,
  TeamsTableElement,
  TeamsTableVerticalAlignment,
  TeamsTextElement,
  TeamsTextInputElement,
} from "./types";

export * from "./input";
export type * from "./types";

export function cardToAdaptiveCard(card: TeamsCardElement): TeamsAdaptiveCard {
  const body: unknown[] = [];
  const actions: unknown[] = [];
  const state: RenderState = {
    autoSubmitAdded: false,
    inlineActions: hasContentAfterButtons(card.children),
  };

  if (card.title) {
    body.push(textBlock(card.title, { size: "Large", weight: "Bolder" }));
  }
  if (card.subtitle) {
    body.push(textBlock(card.subtitle, { isSubtle: true }));
  }
  if (card.imageUrl) {
    body.push({
      size: "Stretch",
      type: "Image",
      url: card.imageUrl,
    });
  }

  for (const child of card.children) {
    const converted = convertChild(child, state);
    body.push(...converted.body);
    actions.push(...converted.actions);
  }

  return {
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    ...(actions.length > 0 ? { actions } : {}),
    body,
    ...(card.width === "full" ? { msteams: { width: "full" as const } } : {}),
    type: "AdaptiveCard",
    version: "1.5",
  };
}

export function cardToTeamsFallbackText(card: TeamsCardElement): string {
  const parts = [
    card.title,
    card.subtitle,
    ...card.children.map(cardChildToFallbackText),
  ].filter(Boolean);
  return parts.join("\n\n");
}

interface ConvertedChild {
  /** Actions for the card's top-level action bar */
  actions: unknown[];
  body: unknown[];
}

// Same rules as `CardRenderState` in the full adapter's cards.ts, so both
// subpaths place buttons the same way.
interface RenderState {
  autoSubmitAdded: boolean;
  inlineActions: boolean;
}

// True once any body content follows a button in document order. The card's
// action bar sits below the whole body, so every Actions then renders in place
// as an ActionSet; a card whose buttons all come last keeps its action bar.
function hasContentAfterButtons(children: TeamsCardChild[]): boolean {
  let seenButton = false;
  const visit = (nodes: TeamsCardChild[]): boolean => {
    for (const child of nodes) {
      if (child.type === "section") {
        if (visit(child.children)) {
          return true;
        }
        continue;
      }
      if (child.type === "actions") {
        if (seenButton && child.children.some(isActionsInput)) {
          return true;
        }
        if (child.children.some((item) => !isActionsInput(item))) {
          seenButton = true;
        }
        continue;
      }
      if (seenButton && rendersBodyContent(child)) {
        return true;
      }
    }
    return false;
  };
  return visit(children);
}

function isActionsInput(
  child: TeamsActionsElement["children"][number]
): child is TeamsRadioSelectElement | TeamsSelectElement {
  return child.type === "select" || child.type === "radio_select";
}

function rendersBodyContent(child: TeamsCardChild): boolean {
  switch (child.type) {
    case "table":
      return tableColumnCount(child.headers, child.rows) > 0;
    case "text":
    case "image":
    case "divider":
    case "fields":
    case "link":
    case "text_input":
      return true;
    default:
      return false;
  }
}

function convertChild(
  child: TeamsCardChild,
  state: RenderState
): ConvertedChild {
  switch (child.type) {
    case "text":
      return { actions: [], body: [convertText(child)] };
    case "image":
      return { actions: [], body: [convertImage(child)] };
    case "divider":
      return { actions: [], body: [{ separator: true, type: "Container" }] };
    case "actions":
      return convertActions(child, state);
    case "section":
      return convertSection(child, state);
    case "fields":
      return { actions: [], body: [convertFields(child)] };
    case "link":
      return { actions: [], body: [convertLink(child)] };
    case "table":
      return { actions: [], body: convertTable(child) };
    case "text_input":
      return { actions: [], body: [convertTextInput(child)] };
    default:
      return { actions: [], body: [] };
  }
}

function convertText(element: TeamsTextElement): unknown {
  return textBlock(element.content, {
    ...(element.style === "bold" ? { weight: "Bolder" } : {}),
    ...(element.style === "muted" ? { isSubtle: true } : {}),
  });
}

function convertImage(element: TeamsImageElement): unknown {
  return {
    ...(element.alt ? { altText: element.alt } : {}),
    size: "Auto",
    type: "Image",
    url: element.url,
  };
}

// Input IDs that would collide with a button's own `Action.Submit` data. Teams
// merges the card's inputs into that data, so an input named `actionId` would
// replace the clicked button's ID with whatever the user typed.
const RESERVED_INPUT_IDS: ReadonlySet<string> = new Set([
  "actionId",
  "msteams",
  "value",
]);

// Same mapping as `textInputToAdaptive` in the full adapter's cards.ts, so both
// subpaths emit the same element. An input is required unless `optional` is
// set, and Teams validates every input on the card before it lets an
// Action.Submit through.
function convertTextInput(input: TeamsTextInputElement): unknown {
  if (RESERVED_INPUT_IDS.has(input.id)) {
    throw new Error(
      `A card TextInput can't use the ID "${input.id}", which is reserved for the button's own submit data`
    );
  }

  return {
    id: input.id,
    isMultiline: input.multiline ?? false,
    isRequired: !(input.optional ?? false),
    label: convertTeamsEmojiPlaceholders(input.label),
    ...(input.maxLength === undefined ? {} : { maxLength: input.maxLength }),
    ...(input.placeholder === undefined
      ? {}
      : { placeholder: input.placeholder }),
    ...(input.initialValue === undefined ? {} : { value: input.initialValue }),
    type: "Input.Text",
  };
}

function convertActions(
  element: TeamsActionsElement,
  state: RenderState
): ConvertedChild {
  const body: unknown[] = [];
  const buttons: unknown[] = [];
  let hasSubmitAction = false;

  for (const child of element.children) {
    switch (child.type) {
      case "button":
        hasSubmitAction = true;
        buttons.push(convertButton(child));
        break;
      case "link-button":
        buttons.push(convertLinkButton(child));
        break;
      case "select":
        body.push(convertSelect(child, "compact"));
        break;
      case "radio_select":
        body.push(convertSelect(child, "expanded"));
        break;
      default:
        break;
    }
  }

  const actions: unknown[] = [];
  if (!state.inlineActions) {
    actions.push(...buttons);
  } else if (buttons.length > 0) {
    body.push({ actions: buttons, type: "ActionSet" });
  }

  // One auto-injected Submit per card: every Action.Submit sends every input
  // on the card, so a second group of inputs reuses the first group's Submit.
  const hasInputs = element.children.some(isActionsInput);
  if (hasInputs && !hasSubmitAction && !state.autoSubmitAdded) {
    state.autoSubmitAdded = true;
    actions.push({
      data: { actionId: "__auto_submit" },
      title: "Submit",
      type: "Action.Submit",
    });
  }

  return { actions, body };
}

function convertButton(button: TeamsButtonElement): unknown {
  return {
    data: { actionId: button.id, value: button.value },
    ...(button.style === "danger" ? { style: "destructive" } : {}),
    ...(button.style === "primary" ? { style: "positive" } : {}),
    title: button.label,
    ...(button.tooltip
      ? { tooltip: convertTeamsEmojiPlaceholders(button.tooltip) }
      : {}),
    type: "Action.Submit",
  };
}

function convertLinkButton(button: TeamsLinkButtonElement): unknown {
  return {
    ...(button.style === "primary" ? { style: "positive" } : {}),
    title: button.label,
    ...(button.tooltip
      ? { tooltip: convertTeamsEmojiPlaceholders(button.tooltip) }
      : {}),
    type: "Action.OpenUrl",
    url: button.url,
  };
}

function convertSelect(
  select: TeamsRadioSelectElement | TeamsSelectElement,
  style: "compact" | "expanded"
): unknown {
  return {
    choices: select.options.map((option) => ({
      title: option.label,
      value: option.value,
    })),
    id: select.id,
    isRequired: !(select.optional ?? false),
    label: select.label,
    ...(select.placeholder ? { placeholder: select.placeholder } : {}),
    style,
    type: "Input.ChoiceSet",
  };
}

function convertSection(
  section: TeamsSectionElement,
  state: RenderState
): ConvertedChild {
  const body: unknown[] = [];
  const actions: unknown[] = [];
  for (const child of section.children) {
    const converted = convertChild(child, state);
    body.push(...converted.body);
    actions.push(...converted.actions);
  }
  return { actions, body: [{ items: body, type: "Container" }] };
}

function convertFields(fields: TeamsFieldsElement): unknown {
  return {
    facts: fields.children.map((field) => ({
      title: field.label,
      value: field.value,
    })),
    type: "FactSet",
  };
}

function convertLink(link: TeamsLinkElement): unknown {
  return textBlock(`[${link.label}](${link.url})`);
}

const TABLE_HORIZONTAL_ALIGNMENT: Record<
  TeamsTableAlignment,
  "Center" | "Left" | "Right"
> = {
  center: "Center",
  left: "Left",
  right: "Right",
};

const TABLE_VERTICAL_ALIGNMENT: Record<
  TeamsTableVerticalAlignment,
  "Bottom" | "Center" | "Top"
> = {
  bottom: "Bottom",
  center: "Center",
  top: "Top",
};

// Adaptive Cards treats a column width as a relative weight only when it is a
// positive integer; Teams desktop and mobile disagree on anything else, so an
// invalid weight falls back to the default instead of reaching the wire.
function columnWeight(width: number | undefined): number {
  return width !== undefined && Number.isInteger(width) && width > 0
    ? width
    : 1;
}

// The widest row sets the column count, so a short row is padded with empty
// cells instead of shifting the grid. Accumulated in a loop rather than
// `Math.max(...rows.map(...))`, which spreads one argument per row and blows
// the call-argument limit on a large table.
function tableColumnCount(headers: string[], rows: string[][]): number {
  let count = headers.length;
  for (const row of rows) {
    if (row.length > count) {
      count = row.length;
    }
  }
  return count;
}

// Returns an array so "no columns means nothing to draw" needs no null check at
// the call site, matching what the empty ASCII fallback says.
function convertTable(table: TeamsTableElement): unknown[] {
  const columnCount = tableColumnCount(table.headers, table.rows);
  if (columnCount === 0) {
    return [];
  }
  const toRow = (cells: string[], options: Record<string, unknown> = {}) => ({
    cells: Array.from({ length: columnCount }, (_, index) => ({
      items: [textBlock(cells[index] ?? "", options)],
      type: "TableCell",
    })),
    type: "TableRow",
  });
  const hasHeader = table.headers.length > 0;
  const rows = table.rows.map((row) => toRow(row));
  if (hasHeader) {
    rows.unshift(toRow(table.headers, { weight: "Bolder" }));
  }

  return [
    {
      columns: Array.from({ length: columnCount }, (_, index) => {
        const align = table.align?.[index];
        return {
          ...(align
            ? {
                horizontalCellContentAlignment:
                  TABLE_HORIZONTAL_ALIGNMENT[align],
              }
            : {}),
          width: columnWeight(table.widths?.[index]),
        };
      }),
      // Plural on purpose — see the matching note in `cards.ts`. The prose
      // property table on Microsoft's Table reference page says
      // `firstRowAsHeader`, but the plural is what renderers read, and the
      // property defaults to `true` when absent, so emitting the singular
      // would give a headerless table a header row.
      firstRowAsHeaders: hasHeader,
      ...(table.gridStyle ? { gridStyle: table.gridStyle } : {}),
      rows,
      showGridLines: table.gridLines ?? true,
      type: "Table",
      ...(table.verticalAlign
        ? {
            verticalCellContentAlignment:
              TABLE_VERTICAL_ALIGNMENT[table.verticalAlign],
          }
        : {}),
    },
  ];
}

function textBlock(
  text: string,
  options: Record<string, unknown> = {}
): unknown {
  return {
    text: convertTeamsEmojiPlaceholders(text),
    type: "TextBlock",
    wrap: true,
    ...options,
  };
}

function cardChildToFallbackText(child: TeamsCardChild): string {
  switch (child.type) {
    case "text":
      return child.content;
    case "image":
      return child.alt ?? child.url;
    case "divider":
      return "---";
    case "actions":
      return child.children
        .map((action) => ("label" in action ? action.label : ""))
        .filter(Boolean)
        .join(" ");
    case "section":
      return child.children
        .map(cardChildToFallbackText)
        .filter(Boolean)
        .join("\n");
    case "fields":
      return child.children
        .map((field) => `${field.label}: ${field.value}`)
        .join("\n");
    case "link":
      return `${child.label}: ${child.url}`;
    case "table":
      return [
        child.headers.join(" | "),
        ...child.rows.map((row) => row.join(" | ")),
      ].join("\n");
    case "text_input":
      // An empty box carries nothing; its label is what the reader needs.
      return child.label;
    default:
      return "";
  }
}
