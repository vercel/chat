import type { ActionsElement } from "chat";
import { encodeCallbackData } from "./callback-data";
import { truncateWithEllipsis } from "./card-utils";

const MAX_TEMPLATE_BUTTONS = 3;
const MAX_BUTTON_TITLE_LENGTH = 20;

export interface MetaTemplateButton {
  payload?: string;
  title: string;
  type: "postback" | "web_url";
  url?: string;
}

export interface MetaTemplateElement {
  buttons?: MetaTemplateButton[];
  image_url?: string;
  subtitle?: string;
  title: string;
}

export interface MetaGenericTemplatePayload {
  elements: MetaTemplateElement[];
  template_type: "generic";
}

export interface MetaButtonTemplatePayload {
  buttons: MetaTemplateButton[];
  template_type: "button";
  text: string;
}

export type MetaTemplatePayload =
  | MetaGenericTemplatePayload
  | MetaButtonTemplatePayload;

/** Convert the first three usable actions to Messenger or Instagram template buttons. */
export function extractMetaTemplateButtons(
  actions: ActionsElement
): MetaTemplateButton[] {
  const buttons: MetaTemplateButton[] = [];
  for (const action of actions.children) {
    if (action.type === "button" && action.id) {
      buttons.push({
        type: "postback",
        title: truncateWithEllipsis(action.label, MAX_BUTTON_TITLE_LENGTH),
        payload: encodeCallbackData(action.id, action.value),
      });
    } else if (action.type === "link-button") {
      buttons.push({
        type: "web_url",
        title: truncateWithEllipsis(action.label, MAX_BUTTON_TITLE_LENGTH),
        url: action.url,
      });
    }
    if (buttons.length === MAX_TEMPLATE_BUTTONS) {
      break;
    }
  }
  return buttons;
}
