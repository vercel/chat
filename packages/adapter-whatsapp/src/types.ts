/**
 * Type definitions for the WhatsApp adapter.
 *
 * Based on the WhatsApp Business Cloud API (Meta Graph API).
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api
 */

import type { Logger } from "chat";

// =============================================================================
// Configuration
// =============================================================================

/**
 * WhatsApp adapter configuration.
 *
 * Requires a System User access token for API calls and an App Secret
 * for webhook signature verification.
 *
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/get-started
 */
export interface WhatsAppAdapterConfig {
  /** Access token (System User token) for WhatsApp Cloud API calls. Defaults to WHATSAPP_ACCESS_TOKEN env var. */
  accessToken?: string;
  /** Override the Meta Graph API base URL (e.g. for on-premise deployments). Defaults to "https://graph.facebook.com". */
  apiUrl?: string;
  /** Meta Graph API version (default: "v25.0") */
  apiVersion?: string;
  /** Meta App Secret for webhook HMAC-SHA256 signature verification. Defaults to WHATSAPP_APP_SECRET env var. */
  appSecret?: string;
  /** Logger instance for error reporting */
  logger?: Logger;
  /**
   * Called for each `account_update` change, such as `PARTNER_REMOVED`,
   * `ACCOUNT_OFFBOARDED`, or `ACCOUNT_RECONNECTED`. Runs like the other
   * change callbacks; see `onMessageEcho`. When this callback is not set
   * and `handleAccountUpdate` is not overridden, the change goes to
   * `onUnhandledChange` instead.
   *
   * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/account_update
   */
  onAccountUpdate?: (
    update: WhatsAppAccountUpdate,
    context: WhatsAppChangeContext
  ) => void | Promise<void>;
  /**
   * Called for each contact change in a `smb_app_state_sync` change, which
   * Meta sends for a business that uses the WhatsApp Business app and Cloud
   * API on the same number. Runs like the other change callbacks; see
   * `onMessageEcho`. When this callback is not set and
   * `handleAppStateSync` is not overridden, the change goes to
   * `onUnhandledChange` instead.
   *
   * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_app_state_sync
   */
  onAppStateSync?: (
    item: WhatsAppAppStateSync,
    context: WhatsAppPhoneNumberChangeContext
  ) => void | Promise<void>;
  /**
   * Called for each chunk in a `history` change, which carries the WhatsApp
   * Business app chat history of a business onboarded onto Cloud API. A
   * chunk has either `threads` or, when the business declined to share its
   * history, `errors` with code `2593109`. Runs like the other change
   * callbacks; see `onMessageEcho`. A `history` change goes to
   * `onUnhandledChange` instead when neither this callback nor
   * `onHistoryMedia` (or their overridden `handle*` methods) would receive
   * any part of it.
   *
   * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/history
   */
  onHistory?: (
    chunk: WhatsAppHistoryChunk,
    context: WhatsAppPhoneNumberChangeContext
  ) => void | Promise<void>;
  /**
   * Called for each media message that a `history` change delivers after
   * the chat history, carrying the media asset ID that the
   * `media_placeholder` entries in the history lack. Meta sends a message
   * from the user under `messages` and one from the business under
   * `message_echoes`; `media.direction` tells them apart. Runs like the
   * other change callbacks; see `onMessageEcho`.
   *
   * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users
   */
  onHistoryMedia?: (
    media: WhatsAppHistoryMedia,
    context: WhatsAppPhoneNumberChangeContext
  ) => void | Promise<void>;
  /**
   * Called for each message in a `smb_message_echoes` change, which Meta
   * sends when the business sends a message from the WhatsApp Business app
   * on a number that also uses Cloud API. The context carries the
   * matching entry of the change's `contacts`. Echoes are never passed to
   * the chat handlers as incoming messages. When this callback is not set
   * and `handleMessageEcho` is not overridden, the change goes to
   * `onUnhandledChange` instead.
   *
   * Like `onStatus`, the change callbacks run after the webhook signature is
   * verified. The changes of one webhook are passed in payload order, each
   * after the previous call settles, in one task that the adapter does not
   * await before responding. It registers the task with `waitUntil` when the
   * webhook options provide one. Errors are logged. No task is created when
   * no change callback is set and no `handle*` method is overridden.
   *
   * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_message_echoes
   */
  onMessageEcho?: (
    echo: WhatsAppMessageEcho,
    context: WhatsAppMessageEchoContext
  ) => void | Promise<void>;
  /**
   * Called for each status update (sent, delivered, read, played, failed)
   * on a sent message, after the webhook signature is verified. The second
   * argument carries the business phone number the status belongs to, and
   * statuses are not filtered by the configured `phoneNumberId`. The
   * statuses of one webhook are passed in payload order, each after the
   * previous call settles. The adapter does not await the calls
   * before responding, though synchronous work in the callback can still
   * run before the response. It registers the calls with `waitUntil` when
   * the webhook options provide one. Errors are logged.
   */
  onStatus?: (
    status: WhatsAppStatus,
    context: WhatsAppStatusContext
  ) => void | Promise<void>;
  /**
   * Called for each change whose `field` the adapter does not handle, with
   * Meta's `value` unchecked, so a field Meta adds later needs no adapter
   * release. The adapter consumes `messages` and `user_id_update` itself.
   * A `smb_message_echoes`, `history`, `smb_app_state_sync`, or
   * `account_update` change also comes here when no typed callback or
   * overridden `handle*` method would receive it. Runs like the other
   * change callbacks; see `onMessageEcho`.
   */
  onUnhandledChange?: (
    field: string,
    value: unknown,
    context: WhatsAppChangeContext
  ) => void | Promise<void>;
  /** WhatsApp Business phone number ID (not the phone number itself). Defaults to WHATSAPP_PHONE_NUMBER_ID env var. */
  phoneNumberId?: string;
  /** Bot display name used for identification */
  userName?: string;
  /** Verify token for webhook challenge-response verification. Defaults to WHATSAPP_VERIFY_TOKEN env var. */
  verifyToken?: string;
}

// =============================================================================
// Thread ID
// =============================================================================

/**
 * Decoded thread ID for WhatsApp.
 *
 * WhatsApp conversations are always 1:1 between a business phone number
 * and a user. There is no concept of threads or channels.
 *
 * Format: whatsapp:{phoneNumberId}:{userWaId}
 */
export interface WhatsAppThreadId {
  /** Business phone number ID */
  phoneNumberId: string;
  /** User routing identifier, which may be a phone number or BSUID */
  userWaId: string;
}

// =============================================================================
// Webhook Payloads
// =============================================================================

/**
 * Top-level webhook notification envelope from Meta.
 *
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/components
 */
export interface WhatsAppWebhookPayload {
  entry: WhatsAppWebhookEntry[];
  object: "whatsapp_business_account";
}

/**
 * A single entry in the webhook notification.
 */
export interface WhatsAppWebhookEntry {
  changes: WhatsAppWebhookChange[];
  id: string;
  /** Unix timestamp of the webhook, present on some fields */
  time?: number;
}

/**
 * A change object containing the actual event data.
 *
 * `messages` and `user_id_update` changes are consumed by the adapter.
 * `smb_message_echoes`, `history`, `smb_app_state_sync`, and
 * `account_update` are passed to their config callbacks, and any other
 * field to `onUnhandledChange`. An `account_update` value has its own
 * shape, `WhatsAppAccountUpdate`.
 */
export interface WhatsAppWebhookChange {
  field: string;
  value: WhatsAppWebhookValue;
}

/**
 * The value payload containing messages, contacts, and statuses.
 */
export interface WhatsAppWebhookValue {
  contacts?: WhatsAppContact[];
  /** Chat history chunks; `history` changes only */
  history?: WhatsAppHistoryChunk[];
  /** Messages the business sent from the WhatsApp Business app */
  message_echoes?: WhatsAppMessageEcho[];
  messages?: WhatsAppInboundMessage[];
  messaging_product: "whatsapp";
  metadata: {
    display_phone_number: string;
    phone_number_id: string;
  };
  /** Contact changes; `smb_app_state_sync` changes only */
  state_sync?: WhatsAppAppStateSync[];
  statuses?: WhatsAppStatus[];
  user_id_update?: WhatsAppUserIdUpdate[];
}

// =============================================================================
// WhatsApp Business app (Coexistence) and account webhooks
// =============================================================================

/**
 * Context passed to `onAccountUpdate` and `onUnhandledChange`.
 */
export interface WhatsAppChangeContext {
  /**
   * Business display phone number from the change's `metadata`, when the
   * field carries one
   */
  displayPhoneNumber?: string;
  /**
   * `entry[].id`. This is the WhatsApp Business Account ID for most fields.
   * For partner events in `account_update`, such as `PARTNER_REMOVED`, it is
   * the partner's business ID, and the account ID is in
   * `update.waba_info.waba_id`.
   */
  entryId: string;
  /** The change's `field` */
  field: string;
  /**
   * Business phone number ID from the change's `metadata`, when the field
   * carries one
   */
  phoneNumberId?: string;
  /** `entry[].time`, when Meta sends it */
  time?: number;
}

/**
 * Context passed to the callbacks for fields that belong to one business
 * phone number: `onHistory`, `onHistoryMedia`, and `onAppStateSync`.
 */
export interface WhatsAppPhoneNumberChangeContext
  extends WhatsAppChangeContext {
  displayPhoneNumber: string;
  /** Business phone number ID. It is the second segment of the thread ID. */
  phoneNumberId: string;
}

/**
 * A contact in a `smb_message_echoes` change. Meta omits `profile` or
 * sends only `profile.username`.
 */
export interface WhatsAppEchoContact {
  parent_user_id?: string;
  profile?: { name?: string; username?: string };
  user_id?: string;
  /** Omitted when the user's phone number is unavailable */
  wa_id?: string;
}

/**
 * Context passed to `onMessageEcho`.
 */
export interface WhatsAppMessageEchoContext
  extends WhatsAppPhoneNumberChangeContext {
  /**
   * The entry of the change's `contacts` whose `user_id` or `wa_id` matches
   * the echo's recipient, or the first entry when none matches
   */
  contact?: WhatsAppEchoContact;
}

/**
 * The type-named content of a message. `type` names the field that holds
 * the content, for example `text` or `image`. Common types are typed; read
 * any other content from the raw object.
 */
export interface WhatsAppMessageContent
  extends Partial<
    Pick<
      WhatsAppInboundMessage,
      | "audio"
      | "document"
      | "image"
      | "location"
      | "reaction"
      | "sticker"
      | "text"
      | "video"
      | "voice"
    >
  > {
  /** Present when `type` is `edit` */
  edit?: { message: WhatsAppEditedMessage; original_message_id: string };
  /** Present when `type` is `revoke` */
  revoke?: { original_message_id: string };
  type: string;
}

/**
 * Body of an edited message, as carried by an `edit` message.
 */
export interface WhatsAppEditedMessage extends WhatsAppMessageContent {
  context?: { id?: string };
  image?: NonNullable<WhatsAppInboundMessage["image"]> & { url?: string };
}

/**
 * A message the business sent from the WhatsApp Business app, delivered
 * under `field: "smb_message_echoes"`, and a business media message in a
 * `history` change.
 *
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_message_echoes
 */
export interface WhatsAppMessageEcho extends WhatsAppMessageContent {
  /** Business phone number that sent the message */
  from: string;
  id: string;
  /** Unix timestamp string */
  timestamp: string;
  /** User's phone number, omitted when it is unavailable */
  to?: string;
  /** Present when parent BSUIDs are enabled */
  to_parent_user_id?: string;
  /** User's business-scoped user ID (BSUID) */
  to_user_id?: string;
}

/**
 * A media message that a `history` change delivers after the chat history,
 * with the media asset ID. `inbound` messages came from the user, under
 * `value.messages`; `outbound` messages came from the business, under
 * `value.message_echoes`.
 */
export type WhatsAppHistoryMedia =
  | { direction: "inbound"; message: WhatsAppInboundMessage }
  | { direction: "outbound"; message: WhatsAppMessageEcho };

/**
 * Error on a `history` chunk. Meta sends code `2593109`
 * (`WHATSAPP_HISTORY_SHARING_DECLINED_ERROR_CODE`) when the business
 * declined to share its chat history. Every field is optional because the
 * payload is passed through unchecked.
 */
export type WhatsAppHistoryError = WhatsAppStatusError;

/**
 * A message in a chat history thread. Business messages carry the business
 * phone number in `from`; user messages carry the user's identifiers.
 * Media messages have `type: "media_placeholder"` and no content.
 */
export interface WhatsAppHistoryMessage extends WhatsAppMessageContent {
  /** Business or user phone number, omitted when the user's is unavailable */
  from?: string;
  from_parent_user_id?: string;
  /** Present when the user sent the message */
  from_user_id?: string;
  history_context?: {
    /**
     * Message status. Meta's guide lists `delivered`, `error`, `pending`,
     * `played`, `read`, and `sent`, and its reference examples use upper
     * case, so compare without case.
     */
    status: string;
  };
  id: string;
  /** Device timestamp, a Unix timestamp string */
  timestamp: string;
}

/**
 * A chat history thread between the business and one user.
 */
export interface WhatsAppHistoryThread {
  context?: {
    parent_user_id?: string;
    user_id?: string;
    username?: string;
    wa_id?: string;
  };
  /** User's phone number, omitted when it is unavailable */
  id?: string;
  messages: WhatsAppHistoryMessage[];
}

/**
 * One entry of `value.history` in a `history` change.
 *
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/history
 */
export interface WhatsAppHistoryChunk {
  /** Present when history sharing failed or was declined */
  errors?: WhatsAppHistoryError[];
  metadata?: {
    /** Order of this chunk within its phase. Chunks may arrive out of order. */
    chunk_order: number;
    /** `0`: day 0 to 1, `1`: day 1 to 90, `2`: day 90 to 180 */
    phase: number;
    /** Overall progress from 0 to 100. `100` means the sync is complete. */
    progress: number;
  };
  threads?: WhatsAppHistoryThread[];
}

/**
 * A contact change from the WhatsApp Business app, delivered under
 * `field: "smb_app_state_sync"`.
 *
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_app_state_sync
 */
export interface WhatsAppAppStateSync {
  /** `add` for an added or edited contact, `remove` for a removed one */
  action: "add" | "remove" | (string & {});
  contact?: {
    first_name?: string;
    full_name?: string;
    parent_user_id?: string;
    /** Omitted when the user's phone number is unavailable */
    phone_number?: string;
    user_id?: string;
    username?: string;
  };
  /** Meta's examples send the timestamp as a string */
  metadata?: { timestamp: string | number };
  type: "contact" | (string & {});
}

/**
 * The `value` of an `account_update` change. Fields other than `event` are
 * present only for some events. Meta's payload is passed through
 * unchecked, so an event or field not listed here can still arrive.
 *
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/account_update
 */
export interface WhatsAppAccountUpdate {
  /** `AUTH_INTL_PRICE_ELIGIBILITY_UPDATE` only */
  auth_international_rate_eligibility?: {
    exception_countries?: Array<{ country_code: string; start_time: number }>;
    start_time?: number;
  };
  /** `DISABLED_UPDATE` only */
  ban_info?: { waba_ban_date?: string; waba_ban_state?: string };
  /** `CALLING_TIER_UPDATE` only */
  calling_limit_info?: { current_limit: string; previous_limit?: string };
  /** `CALLING_QUALITY_UPDATE` only */
  calling_quality_info?: { current_rating: string; previous_rating?: string };
  /** ISO 3166-1 alpha-2 code; `BUSINESS_PRIMARY_LOCATION_COUNTRY_UPDATE` only */
  country?: string;
  /** Present on some `PARTNER_REMOVED` events of WhatsApp Business app users */
  disconnection_info?: {
    initiated_by: "SYSTEM" | "USER" | (string & {});
    reason:
      | "ACCOUNT_DISCONNECTED"
      | "BUSINESS_DOWNGRADE"
      | "CHANGE_NUMBER"
      | "COMPANION_INACTIVITY"
      | "PRIMARY_INACTIVITY"
      | "USER_RE_REGISTERED"
      | (string & {});
  };
  event:
    | "ACCOUNT_DELETED"
    | "ACCOUNT_OFFBOARDED"
    | "ACCOUNT_RECONNECTED"
    | "ACCOUNT_RESTRICTION"
    | "ACCOUNT_VIOLATION"
    | "AD_ACCOUNT_LINKED"
    | "AUTH_INTL_PRICE_ELIGIBILITY_UPDATE"
    | "BUSINESS_PRIMARY_LOCATION_COUNTRY_UPDATE"
    | "CALLING_QUALITY_UPDATE"
    | "CALLING_TIER_UPDATE"
    | "CALLING_VOICEMAIL_AUTO_ENABLED"
    | "DISABLED_UPDATE"
    | "MM_LITE_TERMS_SIGNED"
    | "PARTNER_ADDED"
    | "PARTNER_APP_INSTALLED"
    | "PARTNER_APP_UNINSTALLED"
    | "PARTNER_CLIENT_CERTIFICATION_STATUS_UPDATE"
    | "PARTNER_REMOVED"
    | "SERVICE_PRICING_POLICY_UPDATE"
    | "VOLUME_BASED_PRICING_TIER_UPDATE"
    | (string & {});
  /** `PARTNER_CLIENT_CERTIFICATION_STATUS_UPDATE` only */
  partner_client_certification_info?: {
    client_business_id: string;
    rejection_reasons?: string[];
    status: string;
  };
  /** Business phone number, on the `CALLING_*` events */
  phone_number?: string;
  /** `ACCOUNT_RESTRICTION` only */
  restriction_info?: Array<{
    expiration?: number;
    remediation?: string;
    restriction_type: string;
  }>;
  /** `SERVICE_PRICING_POLICY_UPDATE` only */
  service_pricing_policy_info?: { effective_time: number; policy: string };
  /** `ACCOUNT_VIOLATION` only */
  violation_info?: { violation_type: string };
  /** `VOLUME_BASED_PRICING_TIER_UPDATE` only */
  volume_tier_info?: {
    effective_month?: string;
    pricing_category?: string;
    region?: string;
    tier?: string;
    tier_update_time?: number;
  };
  waba_info?: {
    ad_account_linked?: string;
    owner_business_id?: string;
    partner_app_id?: string;
    solution_id?: string;
    solution_partner_business_ids?: string[];
    waba_id?: string;
  };
}

/**
 * A business-scoped user ID rotation delivered under
 * `field: "user_id_update"`. Meta sends it when a phone number change
 * regenerates a user's BSUID, carrying the previous and current values
 * so existing records can be re-linked.
 *
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
 */
export interface WhatsAppUserIdUpdate {
  /** Human-readable description of the update */
  detail?: string;
  /** Previous and current parent BSUID, when parent BSUIDs are enabled */
  parent_user_id?: { current?: string; previous?: string };
  timestamp?: string;
  /** Previous and current BSUID */
  user_id?: { current?: string; previous?: string };
  /** User's phone number, omitted when sharing conditions aren't met */
  wa_id?: string;
}

/**
 * Contact information from an inbound message.
 */
export interface WhatsAppContact {
  parent_user_id?: string;
  profile: { name: string; username?: string };
  user_id?: string;
  wa_id?: string;
}

/**
 * Inbound message from a user.
 *
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples
 */
export interface WhatsAppInboundMessage {
  /** Audio message content */
  audio?: {
    id: string;
    mime_type: string;
    sha256: string;
    voice?: boolean;
  };
  /** Legacy button response (from template quick replies) */
  button?: {
    payload: string;
    text: string;
  };
  /**
   * Context accompanying quoted replies, forwarded messages, and catalog
   * product inquiries. The shape depends on the message origin: replies (and
   * interactions with a business message) carry `from` and `id`, forwarded
   * messages carry only `forwarded` or `frequently_forwarded`, and catalog
   * product inquiries add `referred_product`. No field is present in every
   * variant.
   *
   * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/text
   */
  context?: {
    /** True when the message was forwarded five or fewer times; forwards only */
    forwarded?: boolean;
    /** True when the message was forwarded more than five times; forwards only */
    frequently_forwarded?: boolean;
    /**
     * Sender of the quoted message on a reply, or the business display phone
     * number when the message came from a "Message business" button. Absent on
     * forwards.
     */
    from?: string;
    /**
     * ID of the quoted message on a reply, or of the message the user tapped
     * "Message business" from. Absent on forwards.
     */
    id?: string;
    /** Product the customer is asking about; catalog inquiries only */
    referred_product?: {
      catalog_id: string;
      product_retailer_id: string;
    };
  };
  /** Document message content */
  document?: {
    caption?: string;
    filename?: string;
    id: string;
    mime_type: string;
    sha256: string;
  };
  /** Sender's WhatsApp ID */
  from?: string;
  from_parent_user_id?: string;
  from_user_id?: string;
  /** Unique message ID */
  id: string;
  /** Image message content */
  image?: {
    caption?: string;
    id: string;
    mime_type: string;
    sha256: string;
  };
  /** Interactive message reply */
  interactive?: {
    button_reply?: {
      id: string;
      title: string;
    };
    list_reply?: {
      description?: string;
      id: string;
      title: string;
    };
    type: "button_reply" | "list_reply";
  };
  /** Location message content */
  location?: {
    address?: string;
    latitude: number;
    longitude: number;
    name?: string;
    url?: string;
  };
  /** Reaction to a message */
  reaction?: {
    emoji: string;
    message_id: string;
  };
  /** Sticker message content */
  sticker?: {
    animated: boolean;
    id: string;
    mime_type: string;
    sha256: string;
  };
  system?: {
    body: string;
    parent_user_id?: string;
    type: "user_changed_number" | "user_changed_user_id";
    user_id: string;
    wa_id?: string;
  };
  /** Text message content */
  text?: {
    body: string;
  };
  /** Unix timestamp string */
  timestamp: string;
  /** Message type */
  type:
    | "text"
    | "image"
    | "document"
    | "audio"
    | "video"
    | "voice"
    | "sticker"
    | "location"
    | "contacts"
    | "interactive"
    | "button"
    | "reaction"
    | "order"
    | "system"
    | "template";
  /** Video message content */
  video?: {
    caption?: string;
    id: string;
    mime_type: string;
    sha256: string;
  };
  /** Voice message content */
  voice?: {
    id: string;
    mime_type: string;
    sha256: string;
  };
}

/**
 * Response from the media URL endpoint.
 *
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media#get-media-url
 */
export interface WhatsAppMediaResponse {
  file_size: number;
  id: string;
  messaging_product: "whatsapp";
  mime_type: string;
  sha256: string;
  url: string;
}

/**
 * Response from uploading media via the Cloud API.
 *
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media#upload-media
 */
export interface WhatsAppMediaUploadResponse {
  id: string;
}

/**
 * An error on a `failed` status update. The adapter passes Meta's payload
 * through unchecked, so every field is optional. Meta recommends handling
 * errors by `code` and `error_data.details`, not by `title`.
 *
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes/
 */
export interface WhatsAppStatusError {
  code?: number;
  error_data?: { details?: string };
  href?: string;
  message?: string;
  title?: string;
}

/**
 * Context passed to the `onStatus` callback with each status update.
 */
export interface WhatsAppStatusContext {
  /**
   * ID of the business phone number that sent the message, from the
   * webhook `metadata`. It is the second segment of the thread ID.
   */
  phoneNumberId: string;
}

/**
 * Status update for a message the bot sent.
 *
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status
 */
export interface WhatsAppStatus {
  /** Present when the message was sent with `biz_opaque_callback_data` */
  biz_opaque_callback_data?: string;
  conversation?: {
    expiration_timestamp?: string;
    id: string;
    origin: { type: string };
  };
  /** Present when `status` is `failed` */
  errors?: WhatsAppStatusError[];
  /** WhatsApp message ID of the sent message */
  id: string;
  pricing?: {
    billable: boolean;
    category: string;
    pricing_model: string;
    subtype?: string;
    type?: string;
  };
  /** The user's phone number, or the group ID for a group message */
  recipient_id?: string;
  /** Present when identity change checks are enabled */
  recipient_identity_key_hash?: string;
  recipient_parent_user_id?: string;
  /** The user's phone number. Present for a group message */
  recipient_participant_id?: string;
  /** `group` for a group message, otherwise absent */
  recipient_type?: string;
  recipient_user_id?: string;
  /**
   * `played` is sent the first time a voice message is played. Meta's value
   * is passed through unchecked and may be one not listed here.
   */
  status: "sent" | "delivered" | "read" | "played" | "failed" | (string & {});
  timestamp: string;
}

// =============================================================================
// API Response Types
// =============================================================================

/**
 * Response from sending a message via the Cloud API.
 */
export interface WhatsAppSendResponse {
  contacts: Array<{ input: string; user_id?: string; wa_id?: string }>;
  messages: Array<{ id: string }>;
  messaging_product: "whatsapp";
}

/**
 * Response from sending a typing indicator via the Cloud API.
 */
export interface WhatsAppTypingIndicatorResponse {
  success: boolean;
}

/**
 * Error object returned by the Meta Graph API on a failed request.
 *
 * @see https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes/
 */
export interface WhatsAppGraphError {
  code?: number;
  error_data?: {
    details?: string;
    messaging_product?: string;
  };
  /** Optional and deprecated in the Cloud API. */
  error_subcode?: number;
  fbtrace_id?: string;
  message?: string;
  type?: string;
}

/**
 * Body of a failed Meta Graph API response.
 */
export interface WhatsAppGraphErrorBody {
  error?: WhatsAppGraphError;
}

/**
 * Fields shared by every interactive message shape.
 */
interface WhatsAppInteractiveBase {
  body: { text: string };
  footer?: { text: string };
  header?: {
    text: string;
    type: "text";
  };
}

/**
 * Interactive message payload for sending buttons, lists, or CTA URLs.
 *
 * Discriminated on `type` so each interactive shape can only carry its
 * legal action — a `button` message with a `cta_url` action is a Cloud
 * API 400, and this union makes it a compile error instead.
 */
export type WhatsAppInteractiveMessage =
  | (WhatsAppInteractiveBase & {
      action: {
        buttons: Array<{
          reply: {
            id: string;
            title: string;
          };
          type: "reply";
        }>;
      };
      type: "button";
    })
  | (WhatsAppInteractiveBase & {
      action: {
        button: string;
        sections: Array<{
          rows: Array<{
            description?: string;
            id: string;
            title: string;
          }>;
          title: string;
        }>;
      };
      type: "list";
    })
  | (WhatsAppInteractiveBase & {
      action: {
        name: "cta_url";
        parameters: {
          display_text: string;
          url: string;
        };
      };
      type: "cta_url";
    });

// =============================================================================
// Template Messages
// =============================================================================

/**
 * Parameter for a template header or body component.
 *
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages#parameter-object
 */
export type WhatsAppTemplateParameter =
  | { text: string; type: "text" }
  | {
      currency: {
        amount_1000: number;
        code: string;
        fallback_value: string;
      };
      type: "currency";
    }
  | {
      date_time: { fallback_value: string };
      type: "date_time";
    }
  | { image: { id?: string; link?: string }; type: "image" }
  | {
      document: { filename?: string; id?: string; link?: string };
      type: "document";
    }
  | { type: "video"; video: { id?: string; link?: string } };

/**
 * Parameter for a template button component.
 *
 * URL buttons take a text parameter substituted into the button's URL;
 * quick reply buttons take a payload echoed back in the button response.
 */
export type WhatsAppTemplateButtonParameter =
  | { text: string; type: "text" }
  | { payload: string; type: "payload" };

/**
 * A component of a template message carrying variable substitutions.
 */
export type WhatsAppTemplateComponent =
  | { parameters: WhatsAppTemplateParameter[]; type: "header" }
  | { parameters: WhatsAppTemplateParameter[]; type: "body" }
  | {
      index: number;
      parameters: WhatsAppTemplateButtonParameter[];
      sub_type: "url" | "quick_reply";
      type: "button";
    };

/**
 * A pre-approved template message.
 *
 * Templates are the only message type the Cloud API accepts outside the
 * 24-hour customer service window, so they are required for
 * business-initiated conversations.
 *
 * @see https://developers.facebook.com/docs/whatsapp/cloud-api/guides/send-message-templates
 */
export interface WhatsAppTemplateMessage {
  /** Variable substitutions for the template's components. Omit for templates without variables. */
  components?: WhatsAppTemplateComponent[];
  /** Template language code (e.g. "en", "en_US") */
  language: string;
  /** Name of the approved template */
  name: string;
}

// =============================================================================
// Raw Message Type
// =============================================================================

/**
 * Platform-specific raw message type for WhatsApp.
 */
export interface WhatsAppRawMessage {
  /** Contact info from the webhook */
  contact?: WhatsAppContact;
  /** The raw inbound message data */
  message: WhatsAppInboundMessage;
  /** Phone number ID that received the message */
  phoneNumberId: string;
  userId?: string;
}
