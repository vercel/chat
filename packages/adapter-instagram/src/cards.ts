import {
  decodeCallbackData,
  encodeCallbackData,
  findCardActions,
  formatPlainTextLink,
  toPlainTextWithLinks,
  truncateTextWithLinks,
  truncateWithEllipsis,
} from "@chat-adapter/shared";
import type {
  ActionsElement,
  ButtonElement,
  CardChild,
  CardElement,
  LinkButtonElement,
} from "chat";
import { cardChildToFallbackText, parseMarkdown } from "chat";
import type {
  InstagramButton,
  InstagramQuickReply,
  InstagramTemplatePayload,
} from "./types";

const MAX_TEMPLATE_BUTTONS = 3;
const MAX_QUICK_REPLIES = 13;
const MAX_BUTTON_TITLE_LENGTH = 20;
const MAX_QUICK_REPLY_TITLE_LENGTH = 20;
const MAX_TITLE_LENGTH = 80;
const MAX_SUBTITLE_LENGTH = 80;
const MAX_BUTTON_TEMPLATE_TEXT_LENGTH = 640;

export type InstagramCardResult =
  | {
      quickReplies: InstagramQuickReply[];
      text: string;
      type: "quick_replies";
    }
  | { payload: InstagramTemplatePayload; type: "template" }
  | { text: string; type: "text" };

export function encodeInstagramCallbackData(
  actionId: string,
  value?: string
): string {
  return encodeCallbackData(actionId, value);
}

export function decodeInstagramCallbackData(data?: string): {
  actionId: string;
  value: string | undefined;
} {
  return decodeCallbackData(data, "instagram_callback");
}

export function cardToInstagram(card: CardElement): InstagramCardResult {
  const text = cardToInstagramText(card);
  const actions = findCardActions(card.children);

  if (actions) {
    const quickReplies = extractQuickReplies(actions);
    if (
      quickReplies.length > 0 &&
      quickReplies.length === actions.children.length &&
      quickReplies.length <= MAX_QUICK_REPLIES
    ) {
      return {
        type: "quick_replies",
        text: text || "Choose an option",
        quickReplies,
      };
    }

    const buttons = extractTemplateButtons(actions);
    if (buttons.length > 0 && buttons.length <= MAX_TEMPLATE_BUTTONS) {
      if (card.title || card.imageUrl) {
        const title =
          (card.title && markdownToPlainText(card.title)) || text || "Message";
        const subtitle = card.subtitle && markdownToPlainText(card.subtitle);
        return {
          type: "template",
          payload: {
            template_type: "generic",
            elements: [
              {
                title: truncateTextWithLinks(title, MAX_TITLE_LENGTH),
                ...(subtitle
                  ? {
                      subtitle: truncateTextWithLinks(
                        subtitle,
                        MAX_SUBTITLE_LENGTH
                      ),
                    }
                  : {}),
                ...(card.imageUrl ? { image_url: card.imageUrl } : {}),
                buttons,
              },
            ],
          },
        };
      }

      if (text) {
        return {
          type: "template",
          payload: {
            template_type: "button",
            text: truncateTextWithLinks(text, MAX_BUTTON_TEMPLATE_TEXT_LENGTH),
            buttons,
          },
        };
      }
    }
  }

  return { type: "text", text };
}

export function cardToInstagramText(card: CardElement): string {
  const parts = [
    card.title && markdownToPlainText(card.title),
    card.subtitle && markdownToPlainText(card.subtitle),
    ...card.children.map((child) => cardChildToInstagramText(child)),
  ];
  return parts.filter(Boolean).join("\n");
}

function cardChildToInstagramText(child: CardChild): string {
  switch (child.type) {
    case "link":
      return formatPlainTextLink(markdownToPlainText(child.label), child.url);
    case "section":
      return child.children
        .map((nested) => cardChildToInstagramText(nested))
        .filter(Boolean)
        .join("\n");
    default: {
      const text = cardChildToFallbackText(child);
      return text ? markdownToPlainText(text) : "";
    }
  }
}

function markdownToPlainText(text: string): string {
  return toPlainTextWithLinks(parseMarkdown(text)).trim();
}

function extractQuickReplies(actions: ActionsElement): InstagramQuickReply[] {
  const replies: InstagramQuickReply[] = [];
  for (const action of actions.children) {
    if (action.type !== "button" || !action.id) {
      continue;
    }
    replies.push({
      content_type: "text",
      title: truncateWithEllipsis(action.label, MAX_QUICK_REPLY_TITLE_LENGTH),
      payload: encodeInstagramCallbackData(action.id, action.value),
    });
  }
  return replies.slice(0, MAX_QUICK_REPLIES);
}

function extractTemplateButtons(actions: ActionsElement): InstagramButton[] {
  const buttons: InstagramButton[] = [];
  for (const action of actions.children) {
    if (action.type === "button" && action.id) {
      buttons.push(buttonToPostback(action));
    } else if (action.type === "link-button") {
      buttons.push(linkButtonToWebUrl(action));
    }
  }
  return buttons.slice(0, MAX_TEMPLATE_BUTTONS);
}

function buttonToPostback(button: ButtonElement): InstagramButton {
  return {
    type: "postback",
    title: truncateWithEllipsis(button.label, MAX_BUTTON_TITLE_LENGTH),
    payload: encodeInstagramCallbackData(button.id, button.value),
  };
}

function linkButtonToWebUrl(button: LinkButtonElement): InstagramButton {
  return {
    type: "web_url",
    title: truncateWithEllipsis(button.label, MAX_BUTTON_TITLE_LENGTH),
    url: button.url,
  };
}
