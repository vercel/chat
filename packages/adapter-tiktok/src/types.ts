export type TikTokAccessToken = string | (() => string | Promise<string>);

/** Configure one authorized TikTok account per adapter. */
export interface TikTokAdapterConfig {
  /** Token or provider called before each Accounts API request. Defaults to TIKTOK_ACCESS_TOKEN. */
  accessToken?: TikTokAccessToken;
  /** App secret used to verify webhook deliveries. Defaults to TIKTOK_APP_SECRET. */
  appSecret?: string;
  /** The open_id from account authorization. Defaults to TIKTOK_BUSINESS_ID. */
  businessId?: string;
  /** The account's unique_identifier on its own comments. Defaults to TIKTOK_UNIQUE_IDENTIFIER. */
  uniqueIdentifier?: string;
  /** Handle without the @ prefix. Defaults to the Chat user name. */
  userName?: string;
}

export interface TikTokThreadId {
  businessId: string;
  rootCommentId: string;
  videoId: string;
}
