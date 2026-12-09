import { isTwilioChatCallback } from "../callback";
import { parseChannelMetadata } from "../channel";
import type { TwilioMediaPayload, TwilioWebhookPayload } from "./types";

const INBOUND_STATUSES = new Set(["received", "receiving"]);

export function parseTwilioWebhookBody(
  params: URLSearchParams
): TwilioWebhookPayload {
  const status = value(params, "MessageStatus") ?? value(params, "SmsStatus");
  const body = value(params, "Body");
  const from = value(params, "From");
  const to = value(params, "To");
  const messageSid =
    value(params, "MessageSid") ?? value(params, "SmsMessageSid");
  const messagingServiceSid = value(params, "MessagingServiceSid");
  const channelMetadata = parseChannelMetadata(
    value(params, "ChannelMetadata")
  );
  const hasLocation =
    value(params, "Latitude") !== undefined &&
    value(params, "Longitude") !== undefined;

  // Inbound messages carry SmsStatus=received, so the status value, not its
  // presence, separates a delivery status callback from a message.
  if (status && !INBOUND_STATUSES.has(status)) {
    return {
      accountSid: value(params, "AccountSid"),
      channelPrefix: value(params, "ChannelPrefix"),
      eventType: value(params, "EventType"),
      from,
      kind: "status",
      messageSid,
      messageStatus: status,
      raw: params,
      to,
    };
  }

  // WhatsApp quick-reply taps deliver ButtonPayload alongside Body (the
  // visible button text). Only taps of buttons this SDK rendered (payloads
  // with the chat: prefix) become actions; foreign button taps that carry a
  // Body keep flowing to message handlers like they did before RCS support.
  const buttonPayload = value(params, "ButtonPayload");
  if (
    from &&
    to &&
    buttonPayload &&
    (isTwilioChatCallback(buttonPayload) || body === undefined)
  ) {
    return {
      accountSid: value(params, "AccountSid"),
      buttonPayload,
      buttonText: value(params, "ButtonText"),
      channelMetadata,
      from,
      kind: "action",
      messageSid,
      messagingServiceSid,
      raw: params,
      to,
    };
  }

  const media = mediaPayloads(params);
  if (from && to && (body !== undefined || media.length > 0 || hasLocation)) {
    return {
      accountSid: value(params, "AccountSid"),
      address: value(params, "Address"),
      body: body ?? "",
      channelMetadata,
      from,
      kind: "text",
      label: value(params, "Label"),
      latitude: value(params, "Latitude"),
      longitude: value(params, "Longitude"),
      media,
      messageSid,
      messagingServiceSid,
      raw: params,
      to,
    };
  }

  return { kind: "unsupported", raw: params };
}

function mediaPayloads(params: URLSearchParams): TwilioMediaPayload[] {
  const count = Number(value(params, "NumMedia") ?? 0);
  const media: TwilioMediaPayload[] = [];
  for (let index = 0; index < count; index++) {
    const url = value(params, `MediaUrl${index}`);
    if (!url) {
      continue;
    }
    media.push({
      contentType: value(params, `MediaContentType${index}`),
      url,
    });
  }
  return media;
}

function value(params: URLSearchParams, name: string): string | undefined {
  const result = params.get(name);
  return result === null || result.length === 0 ? undefined : result;
}
