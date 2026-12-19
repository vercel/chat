import { convertTeamsEmojiPlaceholders } from "../format";
import { MAX_SECTION_COLUMNS } from "../section-layout";
import {
  type CardPlacement,
  claimAutoSubmit,
  hasContentAfterButtons,
} from "./action-placement";
import { textBlockStyle } from "./text-color";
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
  const placement: CardPlacement = {
    autoSubmitAdded: false,
    inline: hasContentAfterButtons(
      card.children,
      (leaf) =>
        convertChild(leaf, { autoSubmitAdded: false, inline: false }).body
          .length > 0
    ),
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
    const converted = convertChild(child, placement);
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

// With `placement.inline`, each Actions renders in place as an ActionSet; same
// rule as `convertChildToAdaptive` in the full adapter's cards.ts.
function convertChild(
  child: TeamsCardChild,
  placement: CardPlacement
): ConvertedChild {
  switch (child.type) {
    case "text":
      return { actions: [], body: [convertText(child)] };
    case "image":
      return { actions: [], body: [convertImage(child)] };
    case "divider":
      return { actions: [], body: [{ separator: true, type: "Container" }] };
    case "actions":
      return convertActions(child, placement);
    case "section":
      return convertSection(child, placement);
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
  return textBlock(element.content, textBlockStyle(element));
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
  placement: CardPlacement
): ConvertedChild {
  const body: unknown[] = [];
  const buttons: unknown[] = [];
  let hasSubmitAction = false;
  let hasInputs = false;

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
        hasInputs = true;
        body.push(convertSelect(child, "compact"));
        break;
      case "radio_select":
        hasInputs = true;
        body.push(convertSelect(child, "expanded"));
        break;
      default:
        break;
    }
  }

  const actions: unknown[] = [];
  if (!placement.inline) {
    actions.push(...buttons);
  } else if (buttons.length > 0) {
    body.push({ actions: buttons, type: "ActionSet" });
  }

  // One auto-injected Submit per card; see `CardPlacement`.
  if (hasInputs && !hasSubmitAction && claimAutoSubmit(placement)) {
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
    ...(select.initialOption === undefined
      ? {}
      : { value: select.initialOption }),
    style,
    type: "Input.ChoiceSet",
  };
}

function convertSection(
  section: TeamsSectionElement,
  placement: CardPlacement
): ConvertedChild {
  const columns = section.children.filter(
    (child): child is TeamsSectionElement => child.type === "section"
  );
  if (
    section.layout === "columns" &&
    columns.length > 0 &&
    columns.length <= MAX_SECTION_COLUMNS &&
    columns.length === section.children.length
  ) {
    // Probe with a copy: a column that renders empty must not consume the
    // card's auto-submit before the vertical fallback is converted.
    const columnPlacement: CardPlacement = { ...placement, inline: true };
    const columnResults = columns.map((column) =>
      convertColumnItems(column, columnPlacement)
    );
    if (columnResults.every((result) => result.body.length > 0)) {
      placement.autoSubmitAdded = columnPlacement.autoSubmitAdded;
      return {
        actions: columnResults.flatMap((result) => result.actions),
        body: [
          {
            type: "ColumnSet",
            columns: columnResults.map(({ body: items }) => ({
              type: "Column",
              width: "stretch",
              items,
            })),
          },
        ],
      };
    }
  }
  const body: unknown[] = [];
  const actions: unknown[] = [];
  for (const child of section.children) {
    const converted = convertChild(child, placement);
    body.push(...converted.body);
    actions.push(...converted.actions);
  }
  return {
    actions,
    body: body.length > 0 ? [{ items: body, type: "Container" }] : [],
  };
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

function convertColumnItems(
  section: TeamsSectionElement,
  placement: CardPlacement
): ConvertedChild {
  const body: unknown[] = [];
  const actions: unknown[] = [];
  for (const child of section.children) {
    const result =
      child.type === "section"
        ? convertColumnItems(child, placement)
        : convertChild(child, placement);
    body.push(...result.body);
    actions.push(...result.actions);
  }
  return { body, actions };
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
