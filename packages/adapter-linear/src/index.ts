import { AsyncLocalStorage } from "node:async_hooks";
import {
  AdapterError,
  AuthenticationError,
  decodeKey,
  decryptToken,
  downloadAttachment,
  type EncryptedTokenData,
  encryptToken,
  extractFiles,
  isEncryptedTokenData,
  ValidationError,
} from "@chat-adapter/shared";
import type {
  AgentActivity,
  AgentActivityPayload,
  AgentSession,
  Comment,
} from "@linear/sdk";
import {
  AgentActivitySignal,
  AgentActivityType,
  InvalidInputLinearError,
  LinearClient,
} from "@linear/sdk";
import {
  type AgentSessionEventWebhookPayload,
  type EntityWebhookPayloadWithCommentData as CommentWebhookPayload,
  LinearWebhookClient,
  type OAuthAppWebhookPayload,
  type EntityWebhookPayloadWithReactionData as ReactionWebhookPayload,
} from "@linear/sdk/webhooks";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChannelInfo,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  Logger,
  MessageSubject,
  PlanUpdateChunk,
  RawMessage,
  Root,
  StreamChunk,
  StreamOptions,
  TaskUpdateChunk,
  Thread,
  ThreadInfo,
  UserInfo,
  WebhookOptions,
} from "chat";
import { ConsoleLogger, Message, StreamingMarkdownRenderer } from "chat";
import { fromLinearEmoji, hasKnownLinearName, toLinearEmoji } from "./emoji";
import { findUploads, isLinearUpload, uploadFiles } from "./files";
import {
  canSaveRefresh,
  endInstallation,
  type LifecycleStore,
  readLifecycle,
  saveGrant,
} from "./lifecycle";
import { LinearFormatConverter } from "./markdown";
import {
  abortableStream,
  normalizeAuthOrigin,
  questionActivity,
  seedSteps,
  thought,
} from "./session-activities";
import {
  delay,
  readStop,
  recordStop,
  type SessionStore,
  StaleTurnError,
} from "./session-state";
import { firstReceipt, SessionWriter, type WriteTurn } from "./session-writer";
import type {
  LinearActorData,
  LinearAdapterAutoConfig,
  LinearAdapterConfig,
  LinearAdapterMode,
  LinearAdapterMultiTenantConfig,
  LinearAgentSessionThreadId,
  LinearClientCredentialsConfig,
  LinearCommentData,
  LinearInstallation,
  LinearOAuthCallbackOptions,
  LinearOAuthTokenResponse,
  LinearProgressOptions,
  LinearRawMessage,
  LinearSessionQuestion,
  LinearSessionTurn,
  LinearThreadId,
  LinearWebhookVerifier,
} from "./types";
import {
  assertAgentSessionThread,
  calculateExpiry,
  getUserNameFromProfileUrl,
  linearPageArgs,
  nextLinearCursor,
  renderMessageToLinearMarkdown,
} from "./utils";

const COMMENT_SESSION_THREAD_PATTERN = /^([^:]+):c:([^:]+):s:([^:]+)$/;
const COMMENT_THREAD_PATTERN = /^([^:]+):c:([^:]+)$/;
const ISSUE_SESSION_THREAD_PATTERN = /^([^:]+):s:([^:]+)$/;
const ISSUE_IDENTIFIER_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/;
const ALREADY_EXISTS_PATTERN = /already exists/i;
const ENTITY_NOT_FOUND_PATTERN = /entity not found|could not find referenced/i;
// Linear's last webhook retry arrives just over seven hours after the first attempt.
const WEBHOOK_DEDUPE_TTL_MS = 8 * 60 * 60 * 1000;
const INSTALLATION_KEY_PREFIX = "linear:installation";
const INSTALLATION_REFRESH_BUFFER_MS = 5 * 60 * 1000;

// The issue and ID of the message an event becomes, if it can become one.
// Parsing and pre-upgrade delivery claims must agree on both.
function sessionMessageIds({
  action,
  agentSession,
  agentActivity,
  createdAt,
}: AgentSessionEventWebhookPayload): { id?: string; issueId?: string } {
  const issueId = agentSession.issueId ?? agentSession.issue?.id;
  // Never substitute the receipt clock for a missing or invalid Linear event
  // time. That could turn an old prompt into a new one after Stop.
  const eventTime =
    action === "prompted" && agentActivity
      ? agentActivity.createdAt
      : createdAt;
  if (
    !(issueId && eventTime && Number.isFinite(new Date(eventTime).getTime()))
  ) {
    return {};
  }
  if (action === "created") {
    return {
      issueId,
      id: agentSession.comment?.id ?? `agent-session-${agentSession.id}`,
    };
  }
  if (action === "prompted") {
    return { issueId, id: agentActivity?.sourceCommentId ?? agentActivity?.id };
  }
  return { issueId };
}

// Without setMax a Stop is still routed and deduplicated as an ordinary prompt.
function isCancellableStop(
  payload: AgentSessionEventWebhookPayload,
  chat: ChatInstance
) {
  return Boolean(
    payload.action === "prompted" &&
      payload.agentActivity?.signal === AgentActivitySignal.Stop &&
      chat.abortScope &&
      chat.getState().setMax
  );
}

function isEntityNotFoundError(error: unknown): boolean {
  return (
    error instanceof InvalidInputLinearError &&
    ENTITY_NOT_FOUND_PATTERN.test(error.message)
  );
}

function renderActivity(activity: AgentActivity): string {
  const { content } = activity;
  if ("body" in content) {
    return content.body;
  }

  const action = content.action.trim() || "Action";
  const parameter = content.parameter.trim();
  const result = content.result?.trim();
  const text = parameter ? `${action}: ${parameter}` : action;
  return result ? `${text}\n${result}` : text;
}

function activityToCommentData(
  activity: AgentActivity,
  issueId: string,
  user: LinearActorData,
  url?: string
): LinearCommentData {
  return {
    id: activity.sourceCommentId ?? activity.id,
    body: renderActivity(activity),
    issueId,
    user,
    parentId: undefined,
    createdAt: activity.createdAt.toISOString(),
    updatedAt: activity.updatedAt.toISOString(),
    url,
  };
}

function parseEnvClientCredentialScopes(value?: string): string[] | undefined {
  if (!value) {
    return undefined;
  }

  return value
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
}

interface LinearRequestContext {
  client: LinearClient;
  installation: LinearInstallation;
}

/**
 * Persisted form of LinearInstallation. accessToken / refreshToken may be
 * either a plaintext string (legacy / no encryption configured) or an
 * EncryptedTokenData envelope (when an encryption key is set).
 */
type StoredLinearInstallation = Omit<
  LinearInstallation,
  "accessToken" | "refreshToken"
> & {
  accessToken: string | EncryptedTokenData;
  refreshToken?: string | EncryptedTokenData;
};

// Re-export types
export type {
  LinearAdapterAPIKeyConfig,
  LinearAdapterClientCredentialsConfig,
  LinearAdapterConfig,
  LinearAdapterConnectConfig,
  LinearAdapterMode,
  LinearAdapterMultiTenantConfig,
  LinearAdapterOAuthConfig,
  LinearAgentSessionCommentRawMessage,
  LinearClientCredentialsConfig,
  LinearCommentRawMessage,
  LinearInstallation,
  LinearOAuthCallbackOptions,
  LinearProgressOptions,
  LinearRawMessage,
  LinearSessionQuestion,
  LinearSessionTurn,
  LinearThreadId,
  LinearWebhookVerifier,
} from "./types";
export { assertAgentSessionThread } from "./utils";

/**
 * Normalize an `accessToken` config value (string or resolver) to an async
 * resolver invoked per API call.
 */
function normalizeAccessTokenProvider(
  value: string | (() => string | Promise<string>)
): () => Promise<string> {
  if (typeof value === "function") {
    return async () => await value();
  }
  return () => Promise.resolve(value);
}

/**
 * Linear adapter for chat SDK.
 *
 * Supports comment threads on Linear issues.
 * Authentication via personal API key or OAuth access token.
 *
 * @example API Key auth
 * ```typescript
 * import { Chat } from "chat";
 * import { createLinearAdapter } from "@chat-adapter/linear";
 * import { MemoryState } from "@chat-adapter/state-memory";
 *
 * const chat = new Chat({
 *   userName: "my-bot",
 *   adapters: {
 *     linear: createLinearAdapter({
 *       apiKey: process.env.LINEAR_API_KEY!,
 *       webhookSecret: process.env.LINEAR_WEBHOOK_SECRET!,
 *       userName: "my-bot",
 *       logger: console,
 *     }),
 *   },
 *   state: new MemoryState(),
 *   logger: "info",
 * });
 * ```
 *
 * @example OAuth auth
 * ```typescript
 * const chat = new Chat({
 *   userName: "my-bot",
 *   adapters: {
 *     linear: createLinearAdapter({
 *       accessToken: process.env.LINEAR_ACCESS_TOKEN!,
 *       webhookSecret: process.env.LINEAR_WEBHOOK_SECRET!,
 *       userName: "my-bot",
 *       logger: console,
 *     }),
 *   },
 *   state: new MemoryState(),
 *   logger: "info",
 * });
 * ```
 */
export class LinearAdapter
  implements Adapter<LinearThreadId, LinearRawMessage>
{
  readonly name = "linear";
  readonly userName: string;

  /**
   * The underlying [`LinearClient`](https://github.com/linear/linear/tree/master/packages/sdk)
   * from `@linear/sdk`, authenticated with the credentials this adapter was
   * configured with. Use this for any Linear API call that isn't covered by
   * the unified Chat SDK surface.
   *
   * Resolution rules:
   * - **API key**, **access token**, and **single-tenant client-credentials**
   *   modes: always returns the same client instance.
   * - **Multi-tenant OAuth** mode: returns the client for the current
   *   webhook request's organization, resolved from `AsyncLocalStorage`.
   *   Calling this getter outside a webhook handler throws, since there is
   *   no organization token to authenticate as.
   *
   * @throws {ValidationError} In multi-tenant OAuth mode when called outside
   * a webhook handler (no per-org installation is in scope).
   *
   * @example
   * ```ts
   * const linear = bot.getAdapter("linear").linearClient;
   * const issue = await linear.issue("ENG-123");
   * const project = await issue.project;
   * ```
   */
  get linearClient(): LinearClient {
    return this.getClient();
  }

  /**
   * @deprecated Use {@link LinearAdapter.linearClient | `linearClient`}
   * instead. This alias is preserved for backwards compatibility and will be
   * removed in a future major release.
   */
  get client(): LinearClient {
    return this.linearClient;
  }

  protected readonly mode: LinearAdapterMode;
  readonly supportsTurnCancellation: boolean;
  private readonly autoAcknowledge: boolean;
  private readonly authOrigins: readonly string[];
  private warnedAboutAcknowledgement = false;
  private readonly pendingAcknowledgements = new Map<
    string,
    { controller: AbortController; turnStartedAt: number }
  >();
  private readonly webhookReceipt = new AsyncLocalStorage<number>();
  private readonly sessionTurn = new AsyncLocalStorage<{
    threadId: string;
    scope: string | undefined;
    signal?: AbortSignal;
    turn: WriteTurn;
  }>();
  private shouldRecommendAgentSessions: boolean;
  protected readonly webhookSecret?: string;
  protected readonly webhookVerifier?: LinearWebhookVerifier;
  // Vercel Connect access-token resolver (Connect mode only)
  protected readonly accessTokenProvider: (() => Promise<string>) | null = null;
  protected chat: ChatInstance | null = null;
  protected readonly logger: Logger;
  protected defaultBotUserId: string | null = null;
  protected defaultOrganizationId: string | null = null;
  protected readonly formatConverter = new LinearFormatConverter();
  protected readonly requestContext =
    new AsyncLocalStorage<LinearRequestContext>();

  protected defaultClient: LinearClient | null = null;
  /** `Authorization` header for `defaultClient`, which doesn't expose its own. */
  private defaultAuthorization: string | null = null;
  protected readonly oauthClientId: string | null = null;
  protected readonly oauthClientSecret: string | null = null;
  protected readonly clientCredentials: {
    clientId: string;
    clientSecret: string;
    scopes: string[];
  } | null = null;
  protected accessTokenExpiry: number | null = null;
  // Custom API base URL
  protected readonly apiUrl?: string;
  // Optional AES-256-GCM key for encrypting OAuth tokens at rest
  protected readonly encryptionKey: Buffer | undefined;

  constructor(config: LinearAdapterConfig = {} as LinearAdapterAutoConfig) {
    const webhookVerifier = config.webhookVerifier;
    // webhookVerifier takes precedence over webhookSecret (config) and the
    // LINEAR_WEBHOOK_SECRET env var. When a verifier is configured we ignore
    // both so an env-configured deployment can't silently shadow it.
    const webhookSecret = webhookVerifier
      ? undefined
      : (config.webhookSecret ?? process.env.LINEAR_WEBHOOK_SECRET);
    if (!(webhookSecret || webhookVerifier)) {
      throw new ValidationError(
        "linear",
        "webhookSecret or webhookVerifier is required. Set LINEAR_WEBHOOK_SECRET, provide webhookSecret in config, or provide a webhookVerifier."
      );
    }
    this.webhookSecret = webhookSecret;
    this.webhookVerifier = webhookVerifier;
    this.logger = config.logger ?? new ConsoleLogger("info").child("linear");
    const mode = config.mode ?? (process.env.LINEAR_MODE?.trim() || undefined);
    if (
      mode !== undefined &&
      mode !== "comments" &&
      mode !== "agent-sessions"
    ) {
      throw new ValidationError(
        "linear",
        'LINEAR_MODE must be "comments" or "agent-sessions".'
      );
    }
    this.mode = mode ?? "comments";
    this.supportsTurnCancellation = this.mode === "agent-sessions";
    this.autoAcknowledge =
      this.mode === "agent-sessions" && config.autoAcknowledge === true;
    this.authOrigins = config.authOrigins?.map(normalizeAuthOrigin) ?? [];
    this.shouldRecommendAgentSessions =
      mode === undefined &&
      typeof config.accessToken === "function" &&
      Boolean(webhookVerifier);
    this.userName =
      config.userName ?? process.env.LINEAR_BOT_USERNAME ?? "linear-bot";
    this.apiUrl = config.apiUrl ?? process.env.LINEAR_API_URL;
    const encryptionKey =
      config.encryptionKey ?? process.env.LINEAR_ENCRYPTION_KEY;
    if (encryptionKey) {
      this.encryptionKey = decodeKey(encryptionKey);
    }

    if ("apiKey" in config && config.apiKey) {
      this.defaultAuthorization = config.apiKey;
      this.defaultClient = new LinearClient({
        apiKey: config.apiKey,
        ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}),
      });
      return;
    }

    if ("accessToken" in config && config.accessToken) {
      // Function form (e.g. Vercel Connect): resolve a fresh token per call.
      if (typeof config.accessToken === "function") {
        this.accessTokenProvider = normalizeAccessTokenProvider(
          config.accessToken
        );
        return;
      }
      this.defaultAuthorization = `Bearer ${config.accessToken}`;
      this.defaultClient = new LinearClient({
        accessToken: config.accessToken,
        ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}),
      });
      return;
    }

    if ("clientCredentials" in config && config.clientCredentials) {
      const normalized = this.normalizeClientCredentials(
        config.clientCredentials,
        "config"
      );
      this.clientCredentials = normalized;
      return;
    }

    if ("clientId" in config || "clientSecret" in config) {
      const oauthConfig = config as LinearAdapterMultiTenantConfig;
      if (!(oauthConfig.clientId && oauthConfig.clientSecret)) {
        throw new ValidationError(
          "linear",
          "clientId and clientSecret are required together for multi-tenant OAuth."
        );
      }

      this.oauthClientId = oauthConfig.clientId;
      this.oauthClientSecret = oauthConfig.clientSecret;
      return;
    }

    const apiKey = process.env.LINEAR_API_KEY;
    if (apiKey) {
      this.defaultAuthorization = apiKey;
      this.defaultClient = new LinearClient({
        apiKey,
        ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}),
      });
      return;
    }

    const accessToken = process.env.LINEAR_ACCESS_TOKEN;
    if (accessToken) {
      this.defaultAuthorization = `Bearer ${accessToken}`;
      this.defaultClient = new LinearClient({
        accessToken,
        ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}),
      });
      return;
    }

    const clientCredentialsClientId =
      process.env.LINEAR_CLIENT_CREDENTIALS_CLIENT_ID;
    const clientCredentialsClientSecret =
      process.env.LINEAR_CLIENT_CREDENTIALS_CLIENT_SECRET;
    if (clientCredentialsClientId && clientCredentialsClientSecret) {
      this.clientCredentials = this.normalizeClientCredentials(
        {
          clientId: clientCredentialsClientId,
          clientSecret: clientCredentialsClientSecret,
          scopes: parseEnvClientCredentialScopes(
            process.env.LINEAR_CLIENT_CREDENTIALS_SCOPES
          ),
        },
        "env"
      );
      return;
    }

    const oauthClientId = process.env.LINEAR_CLIENT_ID;
    const oauthClientSecret = process.env.LINEAR_CLIENT_SECRET;
    if (oauthClientId && oauthClientSecret) {
      this.oauthClientId = oauthClientId;
      this.oauthClientSecret = oauthClientSecret;
      return;
    }

    throw new ValidationError(
      "linear",
      "Authentication is required. Set LINEAR_API_KEY, LINEAR_ACCESS_TOKEN, LINEAR_CLIENT_CREDENTIALS_CLIENT_ID/LINEAR_CLIENT_CREDENTIALS_CLIENT_SECRET, or LINEAR_CLIENT_ID/LINEAR_CLIENT_SECRET, or provide auth in config."
    );
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;

    if (this.shouldRecommendAgentSessions) {
      this.shouldRecommendAgentSessions = false;
      this.logger.info(
        'Agent sessions are recommended for Linear bots. Set mode: "agent-sessions" to enable them.'
      );
    }

    // For client credentials mode, fetch an access token first
    if (this.clientCredentials) {
      await this.refreshClientCredentialsToken();
    }

    if (this.defaultClient) {
      try {
        const identity = await this.fetchClientIdentity(this.defaultClient);
        this.defaultBotUserId = identity.botUserId;
        this.defaultOrganizationId = identity.organizationId;
        this.logger.info("Linear auth completed", {
          botUserId: this.defaultBotUserId,
          displayName: identity.displayName,
          organizationId: this.defaultOrganizationId,
        });
      } catch (error) {
        this.logger.warn("Could not fetch Linear bot user ID", { error });
      }
    } else if (this.accessTokenProvider) {
      // Vercel Connect mode: resolve a token once to detect the bot identity
      // so self-message detection works. If this fails (e.g. transient network
      // error at startup), it is retried lazily on the first webhook.
      try {
        await this.resolveConnectIdentity();
        this.logger.info("Linear auth completed (Vercel Connect)", {
          botUserId: this.defaultBotUserId,
          organizationId: this.defaultOrganizationId,
        });
      } catch (error) {
        this.logger.warn(
          "Could not fetch Linear bot user ID (Vercel Connect); will retry on first webhook",
          { error }
        );
      }
    } else if (this.isMultiTenantMode()) {
      this.logger.info("Linear adapter initialized in multi-tenant mode");
    }
  }

  /** Whether the adapter sources tokens from Vercel Connect (function form). */
  protected isConnectMode(): boolean {
    return this.accessTokenProvider !== null;
  }

  /**
   * Build a LinearClient for a resolved Connect token. Not cached: Connect
   * tokens are short-lived and rotate, and the `@vercel/connect` SDK already
   * caches the underlying token fetch, so a fresh client per call is cheap and
   * avoids unbounded growth from accumulating per-token clients.
   */
  protected getConnectClient(token: string): LinearClient {
    return new LinearClient({
      accessToken: token,
      ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}),
    });
  }

  /**
   * Resolve and cache the bot identity (user id + organization id) for Vercel
   * Connect mode by minting a token and querying the viewer. Idempotent-ish:
   * callers gate on {@link defaultBotUserId} being unset.
   */
  protected async resolveConnectIdentity(): Promise<void> {
    const provider = this.accessTokenProvider;
    if (!provider) {
      return;
    }
    const token = await provider();
    const identity = await this.fetchClientIdentity(
      this.getConnectClient(token)
    );
    this.defaultBotUserId = identity.botUserId;
    this.defaultOrganizationId = identity.organizationId;
  }

  /**
   * Run a function with a freshly-resolved Connect client bound to the request
   * context, so getClient()/organizationId/botUserId resolve correctly.
   */
  protected async withConnectClient<T>(
    organizationId: string | undefined,
    fn: () => Promise<T> | T
  ): Promise<T> {
    const provider = this.accessTokenProvider;
    if (!provider) {
      return await fn();
    }

    // Lazily (re)resolve the bot identity if a prior attempt (e.g. at init)
    // failed, so we never bind an empty botUserId (which would disable
    // self-message detection or throw in the botUserId getter).
    if (this.defaultBotUserId === null) {
      try {
        await this.resolveConnectIdentity();
      } catch (error) {
        this.logger.warn(
          "Could not resolve Linear bot identity for Vercel Connect webhook",
          { error }
        );
      }
    }

    if (!this.defaultBotUserId) {
      throw new AuthenticationError(
        "linear",
        "No Linear bot identity available in Vercel Connect mode. The viewer lookup failed — check the connector token and its scopes."
      );
    }

    const token = await provider();
    const client = this.getConnectClient(token);
    const installation: LinearInstallation = {
      accessToken: token,
      botUserId: this.defaultBotUserId,
      expiresAt: null,
      organizationId: organizationId ?? this.defaultOrganizationId ?? "",
    };
    return await this.requestContext.run(
      { client, installation },
      async () => await fn()
    );
  }

  protected normalizeClientCredentials(
    clientCredentials: LinearClientCredentialsConfig,
    source: "config" | "env"
  ) {
    if (!(clientCredentials.clientId && clientCredentials.clientSecret)) {
      throw new ValidationError(
        "linear",
        `clientCredentials.clientId and clientCredentials.clientSecret are required in ${source}.`
      );
    }

    return {
      clientId: clientCredentials.clientId,
      clientSecret: clientCredentials.clientSecret,
      scopes: clientCredentials.scopes ?? [
        "read",
        "write",
        "comments:create",
        "issues:create",
        ...(this.mode === "agent-sessions" ? ["app:mentionable"] : []),
      ],
    };
  }

  /**
   * Get a Linear client for the current request context, or the default client in single-tenant mode.
   */
  protected getClient(): LinearClient {
    const context = this.requestContext.getStore();
    if (context?.client) {
      return context.client;
    }

    if (this.defaultClient) {
      return this.defaultClient;
    }

    throw new AuthenticationError(
      "linear",
      "No Linear access token available. In multi-tenant or Vercel Connect mode, ensure the webhook is being processed, or wrap the call in withInstallation() for out-of-webhook operations (cron jobs, workflows)."
    );
  }

  /**
   * Get the organization ID for the current request context, or the default organization ID in single-tenant mode.
   */
  protected get organizationId(): string {
    const organizationId =
      this.requestContext.getStore()?.installation.organizationId ??
      this.defaultOrganizationId;

    if (!organizationId) {
      throw new AuthenticationError(
        "linear",
        "No Linear organization ID available. Ensure the adapter has been initialized or use withInstallation()."
      );
    }

    return organizationId;
  }

  /**
   * Get the user ID of the chat bot.
   */
  get botUserId(): string {
    const id =
      this.requestContext.getStore()?.installation.botUserId ??
      this.defaultBotUserId;

    if (!id) {
      throw new AdapterError(
        "No bot user ID available in context. Ensure the adapter has been initialized and authenticated properly.",
        "linear"
      );
    }

    return id;
  }

  /** Namespace Chat's delivery, queue and cancellation keys without changing thread IDs. */
  getConcurrencyScope(): string | undefined {
    if (this.mode !== "agent-sessions") {
      return;
    }
    const installation = this.requestContext.getStore()?.installation;
    const org = installation?.organizationId ?? this.defaultOrganizationId;
    const bot = installation?.botUserId ?? this.defaultBotUserId;
    return org && bot ? JSON.stringify([org, bot]) : undefined;
  }

  protected isMultiTenantMode(): boolean {
    return Boolean(this.oauthClientId && this.oauthClientSecret);
  }

  protected installationKey(organizationId: string): string {
    return `${INSTALLATION_KEY_PREFIX}:${organizationId}`;
  }

  /**
   * Save a Linear installation for a given organization ID. Used in multi-tenant mode after successful OAuth exchange.
   */
  async setInstallation(
    organizationId: string,
    installation: LinearInstallation
  ): Promise<void> {
    if (!this.chat) {
      throw new ValidationError(
        "linear",
        "Adapter not initialized. Ensure chat.initialize() has been called first."
      );
    }

    const dataToStore = this.encryptInstallation(installation);
    await this.chat
      .getState()
      .set(this.installationKey(organizationId), dataToStore);
    this.logger.info("Linear installation saved", { organizationId });
  }

  /**
   * Get a Linear installation for a given organization ID in multi-tenant mode.
   */
  async getInstallation(
    organizationId: string
  ): Promise<LinearInstallation | null> {
    if (!this.chat) {
      throw new ValidationError(
        "linear",
        "Adapter not initialized. Ensure chat.initialize() has been called first."
      );
    }

    const contextInstallation = this.requestContext.getStore();
    if (
      contextInstallation &&
      contextInstallation.installation.organizationId === organizationId
    ) {
      // Optimization to avoid fetching from state if we already have the installation in the request context (e.g. in webhook handlers)
      return contextInstallation.installation;
    }

    const stored = await this.chat
      .getState()
      .get<StoredLinearInstallation>(this.installationKey(organizationId));

    if (!stored) {
      return null;
    }

    return this.decryptInstallation(stored);
  }

  /**
   * Encrypt installation tokens before persisting to the state store, if an
   * encryption key is configured. Without a key, the installation is stored
   * as-is (legacy behavior, with a warning logged at construction time
   * elsewhere is left to the deployer's discretion).
   */
  protected encryptInstallation(
    installation: LinearInstallation
  ): StoredLinearInstallation {
    if (!this.encryptionKey) {
      return installation;
    }
    return {
      ...installation,
      accessToken: encryptToken(installation.accessToken, this.encryptionKey),
      ...(installation.refreshToken
        ? {
            refreshToken: encryptToken(
              installation.refreshToken,
              this.encryptionKey
            ),
          }
        : {}),
    };
  }

  /**
   * Decrypt installation tokens from the state store. Tolerates plaintext
   * values (legacy installs from before encryption was enabled) so rotating
   * keys in is non-breaking.
   */
  protected decryptInstallation(
    stored: StoredLinearInstallation
  ): LinearInstallation {
    const accessToken = this.maybeDecrypt(stored.accessToken);
    const refreshToken =
      stored.refreshToken === undefined
        ? undefined
        : this.maybeDecrypt(stored.refreshToken);
    return {
      botUserId: stored.botUserId,
      expiresAt: stored.expiresAt,
      organizationId: stored.organizationId,
      accessToken,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
    };
  }

  protected maybeDecrypt(value: string | EncryptedTokenData): string {
    if (this.encryptionKey && isEncryptedTokenData(value)) {
      return decryptToken(value, this.encryptionKey);
    }
    return value as string;
  }

  /**
   * Delete a Linear installation for a given organization ID in multi-tenant mode. Used for uninstall handling.
   */
  async deleteInstallation(organizationId: string): Promise<void> {
    if (!this.chat) {
      throw new ValidationError(
        "linear",
        "Adapter not initialized. Ensure chat.initialize() has been called first."
      );
    }

    await this.chat.getState().delete(this.installationKey(organizationId));
    this.logger.info("Linear installation deleted", { organizationId });
  }

  /** Null if this adapter doesn't track installations, and works without events. */
  private installationLifecycle(organizationId: string) {
    const { chat, logger } = this;
    const { deleteInstallation, getInstallation, setInstallation } =
      LinearAdapter.prototype;
    if (
      !(chat && organizationId && this.oauthClientId) ||
      // A subclass can store credentials anywhere.
      this.deleteInstallation !== deleteInstallation ||
      this.getInstallation !== getInstallation ||
      this.setInstallation !== setInstallation
    ) {
      return null;
    }
    const state = chat.getState();
    const credentialsKey = this.installationKey(organizationId);
    const store: LifecycleStore = {
      key: `linear:lifecycle:${this.oauthClientId}:${credentialsKey}`,
      logger,
      readCredentials: () => state.get(credentialsKey),
      state,
    };
    const notify = (
      action: "add" | "remove",
      installationId: string,
      options?: WebhookOptions
    ) => {
      const event = {
        adapter: this,
        conversationId: organizationId,
        id: `linear:${installationId}:${action}`,
        raw: {
          installationId,
          oauthClientId: this.oauthClientId,
          organizationId,
          source: action === "add" ? "oauth_callback" : "OAuthApp.revoked",
        },
      };
      // Handlers must not inherit another workspace's client from the caller.
      this.requestContext.exit(() => {
        if (action === "add") {
          chat.processInstalled?.({ ...event, action }, options);
        } else {
          chat.processUninstalled?.({ ...event, action }, options);
        }
      });
    };
    return { notify, store };
  }

  async getUser(userId: string): Promise<UserInfo | null> {
    try {
      await this.ensureValidToken();
      const user = await this.getClient().user(userId);
      return {
        avatarUrl: user.avatarUrl ?? undefined,
        email: user.email ?? undefined,
        fullName: user.name,
        isBot: false,
        userId: user.id,
        userName: user.displayName,
      };
    } catch {
      return null;
    }
  }

  /**
   * Handle the Linear OAuth callback.
   * Accepts the incoming request, extracts the authorization code,
   * exchanges it for tokens, and saves the installation. Runs `onInstalled`
   * handlers if this installs the app in the workspace.
   */
  async handleOAuthCallback(
    request: Request,
    options: LinearOAuthCallbackOptions
  ): Promise<{ installation: LinearInstallation; organizationId: string }> {
    if (!(this.oauthClientId && this.oauthClientSecret)) {
      throw new ValidationError(
        "linear",
        "clientId and clientSecret are required for OAuth. Pass them in createLinearAdapter()."
      );
    }

    if (!options.redirectUri) {
      throw new ValidationError(
        "linear",
        "redirectUri is required for handleOAuthCallback()."
      );
    }

    const url = new URL(request.url);
    const error = url.searchParams.get("error");
    if (error) {
      const description = url.searchParams.get("error_description");
      throw new AuthenticationError(
        "linear",
        `Linear OAuth failed: ${description ? `${error} - ${description}` : error}`
      );
    }

    const code = url.searchParams.get("code");
    if (!code) {
      throw new ValidationError(
        "linear",
        "Missing 'code' query parameter in OAuth callback request."
      );
    }

    const token = await this.fetchOAuthToken(
      new URLSearchParams({
        code,
        redirect_uri: options.redirectUri,
        client_id: this.oauthClientId,
        client_secret: this.oauthClientSecret,
        grant_type: "authorization_code",
      }),
      "Failed to exchange Linear OAuth code"
    );

    const client = new LinearClient({
      accessToken: token.access_token,
      ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}),
    });
    const identity = await this.fetchClientIdentity(client);
    const installation: LinearInstallation = {
      accessToken: token.access_token,
      botUserId: identity.botUserId,
      expiresAt: calculateExpiry(token.expires_in),
      organizationId: identity.organizationId,
      refreshToken: token.refresh_token,
    };

    const { organizationId } = identity;
    const save = () => this.setInstallation(organizationId, installation);
    const lifecycle = this.installationLifecycle(organizationId);
    if (!lifecycle) {
      await save();
      return { organizationId, installation };
    }

    const installationId = await saveGrant(
      lifecycle.store,
      {
        app: identity.app === true,
        at: identity.serverTime ?? Date.now(),
        botUserId: identity.botUserId,
      },
      save
    );
    if (installationId) {
      lifecycle.notify("add", installationId, options);
    }
    return { organizationId, installation };
  }

  /**
   * Run a function with a specific installation in context.
   * Use this for operations outside webhook handling (cron jobs, workflows).
   */
  async withInstallation<T>(
    organizationId: string | LinearInstallation,
    fn: () => Promise<T> | T
  ): Promise<T> {
    // Vercel Connect mode: resolve a fresh token and bind a request-scoped
    // client so outbound calls work outside webhook handling (cron, workflows).
    if (this.isConnectMode()) {
      const orgId =
        typeof organizationId === "string"
          ? organizationId
          : organizationId.organizationId;
      return await this.withConnectClient(orgId, fn);
    }

    if (!this.isMultiTenantMode()) {
      return await fn();
    }

    const installation =
      typeof organizationId === "string"
        ? await this.requireInstallation(organizationId)
        : await this.refreshInstallation(organizationId);
    const context: LinearRequestContext = {
      installation,
      client: new LinearClient({
        accessToken: installation.accessToken,
        ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}),
      }),
    };

    return await this.requestContext.run(context, async () => await fn());
  }

  /**
   * Get the identity of an authenticated client.
   */
  protected async fetchClientIdentity(client: LinearClient): Promise<{
    app?: boolean;
    botUserId: string;
    displayName: string;
    organizationId: string;
    serverTime?: number;
  }> {
    const result = await client.client.rawRequest<
      {
        viewer: {
          app: boolean;
          id: string;
          displayName: string;
          organization: {
            id: string;
          };
        };
      },
      Record<string, never>
    >(/* GraphQL */ `
        query LinearAdapterViewerOrganization {
          viewer {
            app
            id
            displayName
            organization {
              id
            }
          }
        }
      `);

    if (!result.data) {
      throw new AuthenticationError(
        "linear",
        "Failed to resolve client identity for Linear installation."
      );
    }

    return {
      app: result.data.viewer.app,
      botUserId: result.data.viewer.id,
      displayName: result.data.viewer.displayName,
      organizationId: result.data.viewer.organization.id,
      serverTime: Date.parse(result.headers?.get("date") ?? "") || undefined,
    };
  }

  /**
   * Fetch an OAuth token from Linear.
   */
  protected async fetchOAuthToken(
    body: URLSearchParams,
    errorMessage: string
  ): Promise<LinearOAuthTokenResponse> {
    const response = await fetch("https://api.linear.app/oauth/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new AuthenticationError(
        "linear",
        `${errorMessage}: ${response.status} ${errorBody}`
      );
    }

    return (await response.json()) as LinearOAuthTokenResponse;
  }

  /**
   * Refresh the access token for a given installation if it's close to expiry. Returns the refreshed installation.
   */
  async refreshInstallation(
    installation: LinearInstallation
  ): Promise<LinearInstallation> {
    if (
      !(
        installation.refreshToken &&
        this.oauthClientId &&
        this.oauthClientSecret
      )
    ) {
      return installation;
    }

    if (
      installation.expiresAt !== null &&
      installation.expiresAt > Date.now() + INSTALLATION_REFRESH_BUFFER_MS
    ) {
      return installation;
    }

    const { organizationId } = installation;
    const store = this.installationLifecycle(organizationId)?.store;
    const before = store && (await readLifecycle(store));
    const token = await this.fetchOAuthToken(
      new URLSearchParams({
        refresh_token: installation.refreshToken,
        grant_type: "refresh_token",
        client_id: this.oauthClientId,
        client_secret: this.oauthClientSecret,
      }),
      "Failed to refresh Linear OAuth token"
    );

    const refreshedInstallation: LinearInstallation = {
      ...installation,
      accessToken: token.access_token,
      expiresAt: calculateExpiry(token.expires_in),
      refreshToken: token.refresh_token ?? installation.refreshToken,
    };

    if (store && !(await canSaveRefresh(store, before))) {
      const current = await this.requestContext.exit(() =>
        this.getInstallation(organizationId)
      );
      return current ?? refreshedInstallation;
    }

    await this.setInstallation(organizationId, refreshedInstallation);
    return refreshedInstallation;
  }

  /**
   * Get the current installation for an organization, throwing if not found.
   * Used in multi-tenant mode to ensure a valid installation is available in webhook handlers and withInstallation().
   */
  protected async requireInstallation(
    organizationId: string
  ): Promise<LinearInstallation> {
    const installation = await this.getInstallation(organizationId);
    if (!installation) {
      throw new AuthenticationError(
        "linear",
        `No installation found for organization ${organizationId}`
      );
    }

    return await this.refreshInstallation(installation);
  }

  /**
   * Fetch a new access token using client credentials grant.
   * The token is valid for 30 days. The adapter auto-refreshes on 401.
   *
   * @see https://linear.app/developers/oauth-2-0-authentication#client-credentials-tokens
   */
  protected async refreshClientCredentialsToken(): Promise<void> {
    if (!this.clientCredentials) {
      return;
    }

    const { clientId, clientSecret, scopes } = this.clientCredentials;
    const data = await this.fetchOAuthToken(
      new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: scopes.join(","),
      }),
      "Failed to fetch Linear client credentials token"
    );

    this.defaultAuthorization = `Bearer ${data.access_token}`;
    this.defaultClient = new LinearClient({
      accessToken: data.access_token,
      ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}),
    });

    // Track expiry so we can proactively refresh (with 1 hour buffer)
    this.accessTokenExpiry =
      typeof data.expires_in === "number"
        ? Date.now() + data.expires_in * 1000 - 3600000
        : null;

    this.logger.info("Linear client credentials token obtained", {
      expiresIn:
        typeof data.expires_in === "number"
          ? `${Math.round(data.expires_in / 86400)} days`
          : "unknown",
    });
  }

  /**
   * Ensure the client credentials token is still valid. Refresh if expired.
   */
  protected async ensureValidToken(): Promise<void> {
    if (this.requestContext.getStore()) {
      return;
    }

    if (
      this.clientCredentials &&
      this.accessTokenExpiry &&
      Date.now() > this.accessTokenExpiry
    ) {
      this.logger.info("Linear access token expired, refreshing...");
      await this.refreshClientCredentialsToken();
    }
  }

  /**
   * Parse a comment from the Linear SDK into a chat message.
   */
  protected async parseMessageFromComment(
    comment: Comment,
    issueId: string,
    agentSessionId?: string
  ): Promise<Message<LinearRawMessage>> {
    let user: LinearActorData;
    if (comment.userId) {
      const fetchedUser = await comment.user;
      if (!fetchedUser) {
        throw new AdapterError(
          `User with ID ${comment.userId} not found for comment ${comment.id}`,
          "linear"
        );
      }
      user = {
        type: "user",
        id: fetchedUser.id,
        displayName: fetchedUser.displayName,
        fullName: fetchedUser.name,
        email: fetchedUser.email,
        avatarUrl: fetchedUser.avatarUrl ?? undefined,
      };
    } else {
      // If the comment has no userId, it was likely created by an app. Use the bot user as fallback.
      const botActor = await comment.botActor;
      if (!botActor) {
        throw new AdapterError(
          `Comment ${comment.id} has no userId and no botActor, cannot determine author.`,
          "linear"
        );
      }
      user = {
        type: "bot",
        id: botActor.id ?? this.botUserId,
        displayName: botActor.userDisplayName ?? botActor.name ?? "unknown",
        fullName: botActor.name ?? botActor.userDisplayName ?? "unknown",
        email: undefined,
        avatarUrl: botActor.avatarUrl ?? undefined,
      };
    }

    const commentData: LinearCommentData = {
      id: comment.id,
      body: comment.body,
      issueId,
      user,
      parentId: comment.parentId ?? undefined,
      createdAt: comment.createdAt.toISOString(),
      updatedAt: (comment.editedAt ?? comment.updatedAt).toISOString(),
      url: comment.url ?? undefined,
    };

    return this.parseMessage(
      agentSessionId
        ? {
            kind: "agent_session_comment",
            comment: commentData,
            agentSessionId,
            organizationId: this.organizationId,
          }
        : {
            kind: "comment",
            comment: commentData,
            organizationId: this.organizationId,
          }
    );
  }

  /**
   * Parse an agent session event from a Linear webhook into a chat message, if applicable.
   */
  protected parseMessageFromAgentSessionEvent(
    payload: AgentSessionEventWebhookPayload
  ): Message<LinearRawMessage> | null {
    const { id, issueId } = sessionMessageIds(payload);
    if (!issueId) {
      return null;
    }

    // When a user posts a new message in an agent session thread.
    if (payload.action === "prompted") {
      const { agentActivity } = payload;
      if (!(agentActivity && id)) {
        this.logger.warn("Missing agent activity for prompted action", {
          agentSessionId: payload.agentSession.id,
        });
        return null;
      }

      const content = agentActivity.content as { type: "prompt"; body: string };
      const commentData: LinearCommentData = {
        id,
        body: content.body,
        issueId,
        user: {
          type: "user",
          id: agentActivity.user.id,
          displayName: getUserNameFromProfileUrl(agentActivity.user.url),
          fullName: agentActivity.user.name,
          email: agentActivity.user.email,
          avatarUrl: agentActivity.user.avatarUrl ?? undefined,
        },
        parentId: payload.agentSession.comment?.id,
        createdAt: agentActivity.createdAt,
        updatedAt: agentActivity.createdAt,
        url: payload.agentSession.url ?? undefined,
      };

      return this.parseMessage({
        kind: "agent_session_comment",
        organizationId: payload.organizationId,
        comment: commentData,
        agentSessionId: payload.agentSession.id,
        ...(agentActivity.signal && {
          agentActivitySignal: agentActivity.signal,
        }),
        agentSessionPromptContext: payload.promptContext ?? undefined,
      });
    }

    //
    // When user is mentioning the bot in an issue, creating a new agent session and posting the first message
    //
    if (payload.action === "created" && id) {
      const { agentSession } = payload;
      const commentData: LinearCommentData = {
        id,
        body: agentSession.comment?.body ?? payload.promptContext ?? "",
        issueId,
        user: agentSession.creator
          ? {
              type: "user",
              id: agentSession.creator.id,
              displayName: getUserNameFromProfileUrl(agentSession.creator.url),
              fullName: agentSession.creator.name,
              email: agentSession.creator.email,
              avatarUrl: agentSession.creator.avatarUrl ?? undefined,
            }
          : {
              type: "bot",
              id: "linear-automation",
              displayName: "Linear automation",
              fullName: "Linear automation",
              email: undefined,
              avatarUrl: undefined,
            },
        parentId: undefined,
        // @ts-expect-error - @linear/sdk types are incorrect as they don't transform string dates to Date objects for webhook payloads
        createdAt: payload.createdAt,
        // @ts-expect-error - @linear/sdk types are incorrect as they don't transform string dates to Date objects for webhook payloads
        updatedAt: payload.createdAt,
        url: payload.agentSession.url ?? undefined,
      };

      return this.parseMessage({
        kind: "agent_session_comment",
        organizationId: payload.organizationId,
        comment: commentData,
        agentSessionId: payload.agentSession.id,
        agentSessionPromptContext: payload.promptContext ?? undefined,
      });
    }

    this.logger.warn("Unsupported agent session event action", {
      action: payload.action,
      agentSessionId: payload.agentSession.id,
      issueId,
    });
    return null;
  }

  /**
   * Build a sent message from a Linear agent response.
   */
  protected async parseMessageFromAgentActivity(
    threadId: LinearAgentSessionThreadId,
    result: AgentActivityPayload
  ): Promise<RawMessage<LinearRawMessage>> {
    const activity = result.success && (await result.agentActivity);
    if (!activity) {
      throw new AdapterError(
        `Failed to create Linear agent activity for session ${threadId.agentSessionId}`,
        "linear"
      );
    }

    const sourceComment = await activity.sourceComment;
    if (sourceComment) {
      return this.parseMessageFromComment(
        sourceComment,
        threadId.issueId,
        activity.agentSessionId ?? threadId.agentSessionId
      );
    }

    // Responses in Linear agent chat can exist without a backing comment.
    return this.parseMessage({
      kind: "agent_session_comment",
      organizationId: this.organizationId,
      agentSessionId: threadId.agentSessionId,
      comment: activityToCommentData(activity, threadId.issueId, {
        type: "bot",
        id: this.botUserId,
        displayName: this.userName,
        fullName: this.userName,
        email: undefined,
        avatarUrl: undefined,
      }),
    });
  }

  /**
   * Handle incoming webhook from Linear.
   *
   * @see https://linear.app/developers/webhooks
   */
  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    return await this.webhookReceipt.run(Date.now(), () =>
      this.receiveWebhook(request, options)
    );
  }

  private async receiveWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    // Custom verifier (e.g. Vercel Connect OIDC) takes precedence over the
    // Linear webhook-secret signature check.
    if (this.webhookVerifier) {
      return await this.handleVerifiedWebhook(request, options);
    }

    const webhookHandler = new LinearWebhookClient(
      this.webhookSecret as string
    ).createHandler();

    webhookHandler.on(
      "OAuthApp",
      async (payload) => await this.onOAuthAppEvent(payload, options)
    );
    webhookHandler.on(
      "Comment",
      async (payload) => await this.onCommentEvent(payload, options)
    );
    webhookHandler.on(
      "AgentSessionEvent",
      async (payload) => await this.onAgentSessionEvent(payload, options)
    );
    webhookHandler.on(
      "Reaction",
      async (payload) => await this.onReactionEvent(payload, options)
    );

    return await webhookHandler(request);
  }

  /**
   * Handle a webhook verified by a custom `webhookVerifier` (no Linear
   * signing secret). Parses the body and dispatches the same event handlers
   * the signature path uses.
   */
  protected async handleVerifiedWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    const body = await request.text();

    let verified: unknown;
    try {
      verified = await this.webhookVerifier?.(request, body);
    } catch (error) {
      this.logger.warn("Linear webhook verifier rejected the request", {
        error,
      });
      return new Response("Invalid webhook", { status: 401 });
    }
    if (!verified) {
      return new Response("Invalid webhook", { status: 401 });
    }

    const rawBody = typeof verified === "string" ? verified : body;
    let payload: {
      type?: string;
      action?: string;
      organizationId?: string;
    };
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return new Response("Invalid webhook", { status: 400 });
    }

    // Mirror @linear/sdk's LinearWebhookClient, which wraps dispatch in a
    // try/catch and returns 500 on a throwing handler. Without this, a handler
    // throw on the verifier path would escape as an unhandled rejection.
    try {
      await this.dispatchWebhookEvent(payload, options);
    } catch (error) {
      this.logger.error("Linear webhook handler failed", { error });
      return new Response("Internal server error", { status: 500 });
    }
    return new Response("OK", { status: 200 });
  }

  /**
   * Route a parsed webhook payload to the matching event handler. Used by the
   * custom-verifier path; the signature path dispatches via LinearWebhookClient.
   */
  protected async dispatchWebhookEvent(
    payload: { type?: string },
    options?: WebhookOptions
  ): Promise<void> {
    switch (payload.type) {
      case "OAuthApp":
        await this.onOAuthAppEvent(payload as OAuthAppWebhookPayload, options);
        break;
      case "Comment":
        await this.onCommentEvent(
          payload as unknown as CommentWebhookPayload,
          options
        );
        break;
      case "AgentSessionEvent":
        await this.onAgentSessionEvent(
          payload as unknown as AgentSessionEventWebhookPayload,
          options
        );
        break;
      case "Reaction":
        await this.onReactionEvent(
          payload as unknown as ReactionWebhookPayload,
          options
        );
        break;
      default:
        this.logger.debug("Ignoring unhandled Linear webhook type", {
          type: payload.type,
        });
        break;
    }
  }

  protected async onOAuthAppEvent(
    payload: {
      action: string;
      createdAt?: Date | string;
      oauthClientId?: string;
      organizationId: string;
    },
    options?: WebhookOptions
  ): Promise<void> {
    const { createdAt, oauthClientId, organizationId } = payload;
    if (payload.action !== "revoked") {
      return;
    }
    const lifecycle = this.installationLifecycle(organizationId);
    if (lifecycle && oauthClientId && oauthClientId !== this.oauthClientId) {
      return;
    }

    const remove = () => this.deleteInstallation(organizationId);
    let installationId: string | undefined;
    try {
      if (lifecycle) {
        installationId = await endInstallation(
          lifecycle.store,
          new Date(createdAt ?? Number.NaN).getTime(),
          remove
        );
      } else {
        await remove();
      }
    } catch (error) {
      this.logger.error("Failed to delete Linear installation on revoke", {
        organizationId,
        error,
      });
      if (lifecycle) {
        // The webhook responds with a 500, so Linear retries.
        throw error;
      }
    }
    if (installationId) {
      lifecycle?.notify("remove", installationId, options);
    }
  }

  protected async onCommentEvent(
    payload: CommentWebhookPayload,
    options?: WebhookOptions
  ): Promise<void> {
    await this.withWebhookInstallation(payload.organizationId, () => {
      if (this.mode !== "comments") {
        return;
      }
      if (payload.action === "create") {
        this.handleCommentCreated(payload, options);
      } else if (payload.action === "update" || payload.action === "remove") {
        this.handleCommentChange(payload, options);
      }
    });
  }

  protected async onAgentSessionEvent(
    payload: AgentSessionEventWebhookPayload,
    options?: WebhookOptions
  ): Promise<void> {
    await this.withWebhookInstallation(payload.organizationId, async () => {
      if (this.mode !== "agent-sessions") {
        this.logger.warn(
          "Received AgentSessionEvent webhook but adapter is not in agent-sessions mode, ignoring"
        );
        return;
      }

      // Older workers claimed deliveries without an installation scope. Honor
      // those claims until expiry, before scheduling any work. Events that the
      // handler ignores don't need state. A Stop must record its cutoff even on
      // a retry, so it checks the claim separately.
      const chat = this.chat;
      const key =
        chat &&
        options?.deduplicate !== false &&
        this.getConcurrencyScope() &&
        !isCancellableStop(payload, chat) &&
        !this.sessionEventRejection(payload) &&
        this.sessionMessageDedupeKey(payload);
      if (key && (await chat.getState().get<boolean>(key))) {
        return;
      }
      this.handleAgentSessionEvent(payload, options);
    });
  }

  protected async onReactionEvent(
    payload: ReactionWebhookPayload,
    options?: WebhookOptions
  ): Promise<void> {
    await this.withWebhookInstallation(
      payload.organizationId,
      async () => await this.handleReaction(payload, options)
    );
  }

  /**
   * Run a webhook handler function with the appropriate installation context based on the organization ID in the payload.
   */
  protected async withWebhookInstallation(
    organizationId: string,
    fn: () => Promise<void> | void
  ): Promise<void> {
    if (this.isConnectMode()) {
      await this.withConnectClient(organizationId, fn);
      return;
    }

    if (!this.isMultiTenantMode()) {
      return await fn();
    }

    const installation = await this.getInstallation(organizationId);
    if (!installation) {
      this.logger.warn("No Linear installation found for organization", {
        organizationId,
      });
      return;
    }
    await this.withInstallation(installation, fn);
  }

  /**
   * Handle a new comment created on an issue.
   *
   * Threading logic:
   * - If the comment has a parentId, it's a reply -> thread under the parent (root comment)
   * - If no parentId, this is a root comment -> thread under this comment's own ID
   */
  protected handleCommentCreated(
    payload: CommentWebhookPayload,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring comment");
      return;
    }

    if (!payload.data.user) {
      this.logger.debug("Ignoring comment with no user", {
        commentId: payload.data.id,
      });
      return;
    }
    const message = this.parseCommentWebhook(payload);
    if (message) {
      this.chat.processMessage(this, message.threadId, message, options);
    }
  }

  private handleCommentChange(
    payload: CommentWebhookPayload,
    options?: WebhookOptions
  ): void {
    const { data, updatedFrom } = payload;
    if (!(this.chat && data.issueId && data.id)) {
      return;
    }
    if (payload.action === "remove") {
      const threadId = this.encodeThreadId({
        issueId: data.issueId,
        commentId: data.parentId ?? data.id,
      });
      const deletedAt = new Date(payload.createdAt);
      this.chat.processMessageDeleted(
        {
          adapter: this,
          channelId: this.channelIdFromThreadId(threadId),
          threadId,
          messageId: data.id,
          deletedAt: Number.isNaN(deletedAt.getTime()) ? undefined : deletedAt,
          previousMessage: this.parseCommentWebhook(payload),
          raw: payload,
        },
        options
      );
      return;
    }

    // Resolving a comment or reacting to it can also trigger an update.
    if (
      typeof updatedFrom?.body !== "string" ||
      updatedFrom.body === data.body
    ) {
      return;
    }
    const message = this.parseCommentWebhook(payload);
    if (!message) {
      return;
    }
    const previousMessage = this.parseMessage({
      ...message.raw,
      comment: {
        ...message.raw.comment,
        body: updatedFrom.body,
        // Explicit null means the previous text had never been edited.
        updatedAt:
          updatedFrom.editedAt === null
            ? data.createdAt
            : (updatedFrom.editedAt ?? updatedFrom.updatedAt ?? data.createdAt),
      },
    });
    this.chat.processMessageUpdated(
      { adapter: this, threadId: message.threadId, message, previousMessage },
      options
    );
  }

  private parseCommentWebhook(
    payload: CommentWebhookPayload
  ): Message<LinearRawMessage> | undefined {
    const { data } = payload;
    if (!data.issueId) {
      this.logger.debug("Ignoring non-issue comment", { commentId: data.id });
      return;
    }
    const userId = data.user?.id ?? data.userId;
    if (!userId || typeof data.body !== "string") {
      return;
    }
    return this.parseMessage({
      kind: "comment",
      organizationId: payload.organizationId,
      comment: {
        body: data.body,
        createdAt: data.createdAt,
        id: data.id,
        issueId: data.issueId,
        parentId: data.parentId ?? undefined,
        updatedAt: data.editedAt ?? data.updatedAt,
        url: payload.url ?? undefined,
        user: {
          type: "user",
          id: userId,
          displayName: data.user?.url
            ? getUserNameFromProfileUrl(data.user.url)
            : userId,
          fullName: data.user?.name ?? userId,
          email: data.user?.email,
          avatarUrl: data.user?.avatarUrl ?? undefined,
        },
      },
    });
  }

  /**
   * Handle a new event in an agent session thread. This can be either:
   * - A user posting a new message in an existing agent session thread (prompted action)
   * - A user mentioning the bot in an issue, creating a new agent session and posting the first message (created action)
   */
  protected handleAgentSessionEvent(
    payload: AgentSessionEventWebhookPayload,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn(
        "Chat instance not initialized, ignoring agent session event"
      );
      return;
    }

    const { agentSession } = payload;
    const rejection = this.sessionEventRejection(payload);
    if (rejection) {
      this.logger.warn(rejection, {
        agentSessionId: agentSession.id,
        appUserId: agentSession.appUserId,
      });
      return;
    }

    if (isCancellableStop(payload, this.chat)) {
      this.handleAgentSessionStopped(payload, this.chat, options);
      return;
    }

    const message = this.parseMessageFromAgentSessionEvent(payload);
    if (!message) {
      this.logger.warn(
        "Unable to build message for Linear agent session event",
        {
          agentSessionId: payload.agentSession.id,
        }
      );
      return;
    }
    if (
      this.autoAcknowledge &&
      payload.action === "created" &&
      !message.author.isMe
    ) {
      this.scheduleAcknowledgement(message, agentSession.createdAt, options);
    }
    this.chat.processMessage(this, message.threadId, message, options);
  }

  /** Why a session event must be ignored, if it must. Doesn't use shared state. */
  private sessionEventRejection({
    agentActivity,
    agentSession,
    appUserId,
    organizationId,
  }: AgentSessionEventWebhookPayload) {
    if (
      agentSession.appUserId !== this.botUserId ||
      (appUserId && appUserId !== this.botUserId)
    ) {
      return "Ignoring agent session event from another bot";
    }
    const installation = this.requestContext.getStore()?.installation;
    if (
      !(organizationId && agentSession.id) ||
      (installation && installation.organizationId !== organizationId) ||
      (this.defaultOrganizationId &&
        this.defaultOrganizationId !== organizationId) ||
      (agentSession.organizationId &&
        agentSession.organizationId !== organizationId) ||
      (agentSession.issueId &&
        agentSession.issue &&
        agentSession.issueId !== agentSession.issue.id) ||
      (agentActivity?.agentSessionId &&
        agentActivity.agentSessionId !== agentSession.id)
    ) {
      return "Ignoring inconsistent Linear agent session event";
    }
  }

  private sessionMessageDedupeKey(payload: AgentSessionEventWebhookPayload) {
    const { id } = sessionMessageIds(payload);
    return id ? `dedupe:${this.name}:${id}` : undefined;
  }

  private sessionStore(sessionId: string): SessionStore {
    if (
      this.mode !== "agent-sessions" ||
      !this.chat?.abortScope ||
      !this.chat.getState().setMax
    ) {
      throw new ValidationError(
        "linear",
        "Linear session helpers require agent-sessions mode and an initialized Chat state adapter with setMax"
      );
    }
    return {
      botUserId: this.botUserId,
      key: `linear:session:${JSON.stringify([this.organizationId, this.botUserId, sessionId])}`,
      state: this.chat.getState(),
    };
  }

  private scheduleAcknowledgement(
    message: Message<LinearRawMessage>,
    createdAt: string,
    options?: WebhookOptions
  ) {
    if (
      !(
        options?.waitUntil &&
        this.chat?.abortScope &&
        this.chat.getState().setMax
      )
    ) {
      if (!this.warnedAboutAcknowledgement) {
        this.warnedAboutAcknowledgement = true;
        this.logger.warn(
          "Linear autoAcknowledge requires waitUntil and a state adapter with setMax. Use thread.startTyping() instead."
        );
      }
      return;
    }
    const receivedAt = this.webhookReceipt.getStore() ?? Date.now();
    const turnStartedAt = message.metadata.dateSent.getTime();
    const created = createdAt
      ? Math.min(turnStartedAt, Date.parse(createdAt))
      : turnStartedAt;
    if (!(created + 10_000 > Date.now())) {
      return;
    }
    const thread = this.decodeThreadId(message.threadId);
    assertAgentSessionThread(thread);
    const { organizationId, botUserId } = this;
    const store = this.sessionStore(thread.agentSessionId);
    if (this.pendingAcknowledgements.has(store.key)) {
      return;
    }
    const controller = new AbortController();
    this.pendingAcknowledgements.set(store.key, { controller, turnStartedAt });
    // A webhook's cached installation may have been revoked by the time we wake up.
    const task = this.requestContext
      .exit(async () => {
        const first = await firstReceipt(store, receivedAt);
        if (first === null) {
          return;
        }
        const deadline = Math.min(created, first) + 10_000;
        // Aim for five seconds after receipt, reserving four seconds for Linear's API
        // when the webhook itself was delayed. Don't wait at all on late delivery.
        const target = Math.min(first + 5000, deadline - 4000);
        await delay(target - Date.now(), controller.signal);
        if (controller.signal.aborted || Date.now() >= deadline) {
          return;
        }
        await this.withInstallation(organizationId, async () => {
          if (
            this.botUserId !== botUserId ||
            this.organizationId !== organizationId
          ) {
            return;
          }
          await this.ensureValidToken();
          const writer = this.createSessionWriter(thread, {
            turnStartedAt,
            messageId: message.id,
          });
          await writer.acknowledge(deadline, () => this.ownedSession(thread));
        });
      })
      .finally(() => this.pendingAcknowledgements.delete(store.key));
    options.waitUntil(
      task.catch((error) => {
        if (error instanceof StaleTurnError) {
          return;
        }
        this.logger.warn("Failed to acknowledge a Linear agent session", {
          agentSessionId: thread.agentSessionId,
        });
        if (options.propagateHandlerErrors) {
          throw error;
        }
      })
    );
  }

  /** Let a stop reach this turn, including one drained from a queue. */
  async runMessageTurn(
    thread: Thread<unknown>,
    message: Message,
    _hasMention: boolean,
    dispatch: () => Promise<boolean>
  ): Promise<boolean> {
    const { agentSessionId } = this.decodeThreadId(thread.id);
    if (
      !(agentSessionId && this.chat?.abortScope && this.chat.getState().setMax)
    ) {
      return await dispatch();
    }
    const turnStartedAt = message.metadata.dateSent.getTime();
    if (!Number.isFinite(turnStartedAt)) {
      this.logger.warn("Ignoring a Linear turn with an invalid event time", {
        agentSessionId,
      });
      return true;
    }
    try {
      await this.chat.addCancellationScope?.(
        this,
        agentSessionId,
        turnStartedAt
      );
    } catch (error) {
      // The scope is registered before its first check, and Chat keeps polling it.
      this.logger.warn("Failed to check for a Linear agent session stop", {
        agentSessionId,
        error,
      });
    }
    try {
      thread.signal.throwIfAborted();
      return await this.sessionTurn.run(
        {
          scope: this.getConcurrencyScope(),
          threadId: thread.id,
          signal: thread.signal,
          turn: { turnStartedAt, messageId: message.id },
        },
        dispatch
      );
    } catch (error) {
      // A stopped turn is handled. Let Chat drain later queued messages.
      if (
        error instanceof StaleTurnError ||
        (thread.signal.aborted &&
          error instanceof Error &&
          error.name === "AbortError")
      ) {
        return true;
      }
      throw error;
    }
  }

  protected handleAgentSessionStopped(
    payload: AgentSessionEventWebhookPayload,
    chat: ChatInstance,
    options?: WebhookOptions
  ): void {
    const { agentActivity, agentSession } = payload;
    const issueId = agentSession.issueId ?? agentSession.issue?.id;
    if (
      !(issueId && agentActivity && agentSession.appUserId === this.botUserId)
    ) {
      this.logger.warn("Ignoring Linear agent session stop", {
        agentSessionId: agentSession.id,
        appUserId: agentSession.appUserId,
      });
      return;
    }
    const threadId = this.encodeThreadId({
      issueId,
      agentSessionId: agentSession.id,
    });
    const stoppedAt = Date.parse(agentActivity.createdAt);
    if (!Number.isFinite(stoppedAt)) {
      return;
    }
    const scope = this.getConcurrencyScope();
    const store = this.sessionStore(agentSession.id);
    const pending = this.pendingAcknowledgements.get(store.key);
    if (pending && pending.turnStartedAt <= stoppedAt) {
      pending.controller.abort();
    }
    const task = (async () => {
      // Neither cancellation path waits on a writer. Chat aborts active turns;
      // the adapter cutoff also covers timers, callbacks and queued writes.
      await Promise.all([
        chat.abortScope?.(this, agentSession.id, stoppedAt),
        recordStop(store, stoppedAt, this.logger).catch(() => {
          this.logger.error(
            "Linear Stop persistence failed; background continuations are unsafe",
            { threadId }
          );
        }),
      ]);
      // Match Chat's scoped message claim, including legacy Stop-as-message
      // deliveries. An old worker may already have claimed the unscoped key.
      const key = this.sessionMessageDedupeKey(payload);
      const state = chat.getState();
      if (
        !key ||
        (scope && (await state.get(key))) ||
        !(await state.setIfNotExists(
          scope
            ? `concurrency:${JSON.stringify([this.name, scope, key])}`
            : key,
          true,
          WEBHOOK_DEDUPE_TTL_MS
        ))
      ) {
        return;
      }
      // Hosts may snapshot their tasks, so this one also covers the callback.
      await this.sessionTurn.run(
        {
          scope,
          threadId,
          turn: { turnStartedAt: stoppedAt, confirmation: true },
        },
        async () => {
          let callback: Promise<unknown> | undefined;
          chat.processAgentSessionStopped(
            {
              adapter: this,
              channelId: this.channelIdFromThreadId(threadId),
              streamingMessageTs: [],
              threadId,
              threadTs: "",
              userId: agentActivity.user.id,
            },
            {
              ...options,
              waitUntil: (promise) => {
                callback = promise;
              },
            }
          );
          await callback;
        }
      );
    })().catch((error) => {
      this.logger.error("Failed to process Linear stop event", {
        error,
        threadId,
      });
      if (options?.propagateHandlerErrors && options.waitUntil) {
        throw error;
      }
    });
    options?.waitUntil?.(task);
  }

  /**
   * Handle a reaction added to or removed from an issue comment.
   *
   * Lookup failures throw, so Linear retries the delivery.
   */
  protected async handleReaction(
    payload: ReactionWebhookPayload,
    options?: WebhookOptions
  ): Promise<void> {
    const { chat } = this;
    const { action, data } = payload;
    const commentId = data.commentId;
    const userId = data.userId ?? data.externalUserId;
    if (
      !(chat && commentId && userId) ||
      (action !== "create" && action !== "remove")
    ) {
      this.logger.debug("Ignoring Linear reaction", {
        action,
        commentId,
        reactionId: data.id,
      });
      return;
    }
    // Skip the lookups below for the bot's own reactions.
    if (userId === this.botUserId) {
      return;
    }

    await this.ensureValidToken();
    let comment: Comment;
    try {
      comment = await this.getClient().comment({ id: commentId });
    } catch (error) {
      if (!isEntityNotFoundError(error)) {
        throw error;
      }
      this.logger.debug("Ignoring Linear reaction on a deleted comment", {
        commentId,
      });
      return;
    }
    const { issueId } = comment;
    if (!issueId) {
      this.logger.debug("Ignoring Linear reaction on a non-issue comment", {
        commentId,
      });
      return;
    }

    const agentSessionId =
      this.mode === "agent-sessions"
        ? await this.findOwnSessionId(comment)
        : undefined;
    const message = await this.parseMessageFromComment(
      comment,
      issueId,
      agentSessionId
    ).catch((error) => {
      this.logger.warn("Failed to read the comment a reaction targets", {
        commentId,
        error,
      });
      return undefined;
    });

    let onClaimed: (() => void) | undefined;
    const claimed = new Promise<void>((resolve) => {
      onClaimed = resolve;
    });
    const name = data.user?.name ?? userId;
    const task = chat.processReaction(
      {
        adapter: this,
        added: action === "create",
        emoji: fromLinearEmoji(data.emoji),
        message,
        messageId: comment.id,
        raw: payload,
        rawEmoji: data.emoji,
        threadId: this.encodeThreadId(
          agentSessionId
            ? { issueId, agentSessionId }
            : { issueId, commentId: comment.parentId ?? comment.id }
        ),
        user: {
          userId,
          userName: getUserNameFromProfileUrl(data.user?.url ?? "") || name,
          fullName: name,
          email: data.user?.email,
          isBot: false,
          isMe: false,
        },
      },
      {
        ...options,
        claim: async () => {
          const isFirst =
            options?.deduplicate === false ||
            (await chat
              .getState()
              .setIfNotExists(
                `dedupe:${this.name}:reaction:${data.id}:${action}`,
                true,
                WEBHOOK_DEDUPE_TTL_MS
              ));
          onClaimed?.();
          return isFirst;
        },
      }
    );
    // Failures before the claim reach Linear, so it retries the delivery.
    await Promise.race([claimed, task]);
    if (!options?.waitUntil) {
      try {
        await task;
      } catch {
        // Chat logs handler errors. Linear shouldn't retry them.
      }
    }
  }

  /** Find this app's agent session for a comment or the comment it replies to. */
  private async findOwnSessionId(
    comment: Comment
  ): Promise<string | undefined> {
    const client = this.getClient();
    try {
      const sessionId =
        comment.agentSessionId ??
        (comment.parentId
          ? (await client.comment({ id: comment.parentId })).agentSessionId
          : undefined);
      const session = sessionId && (await client.agentSession(sessionId));
      return session && session.appUserId === this.botUserId
        ? session.id
        : undefined;
    } catch (error) {
      // Another app's session may not be readable.
      if (isEntityNotFoundError(error)) {
        return;
      }
      throw error;
    }
  }

  private createSessionWriter(
    thread: LinearAgentSessionThreadId,
    turn?: WriteTurn,
    signal?: AbortSignal
  ) {
    const plans = this.mode === "agent-sessions";
    const store =
      plans && this.chat?.abortScope && this.chat.getState().setMax
        ? this.sessionStore(thread.agentSessionId)
        : undefined;
    return new SessionWriter({
      client: this.getClient(),
      sessionId: thread.agentSessionId,
      logger: this.logger,
      onActivity: store
        ? () => this.pendingAcknowledgements.get(store.key)?.controller.abort()
        : undefined,
      plans,
      store,
      turn,
      signal,
    });
  }

  private async ownedSession(thread: LinearAgentSessionThreadId) {
    const { agentSession } = await this.sessionForIssue(thread);
    if (
      agentSession.id !== thread.agentSessionId ||
      agentSession.appUserId !== this.botUserId ||
      agentSession.archivedAt
    ) {
      throw new ValidationError(
        "linear",
        "Expected an active session belonging to this Linear app"
      );
    }
    return agentSession;
  }

  private async writerFor(
    thread: LinearAgentSessionThreadId,
    signal?: AbortSignal,
    explicit?: LinearSessionTurn
  ) {
    const context = this.sessionTurn.getStore();
    const active =
      context &&
      context.scope === this.getConcurrencyScope() &&
      this.decodeThreadId(context.threadId).agentSessionId ===
        thread.agentSessionId
        ? context
        : undefined;
    if (
      active &&
      explicit &&
      explicit.turnStartedAt !== active.turn.turnStartedAt
    ) {
      throw new ValidationError(
        "linear",
        "Use the current Linear message's dateSent for turnStartedAt"
      );
    }
    const turn =
      active?.turn ?? (explicit && { turnStartedAt: explicit.turnStartedAt });
    const writer = this.createSessionWriter(
      thread,
      turn,
      active?.signal && signal && active.signal !== signal
        ? AbortSignal.any([active.signal, signal])
        : (active?.signal ?? signal)
    );
    // Only a verified webhook for this exact thread and installation can
    // supply ownership without looking the session up again.
    if (
      this.chat &&
      this.mode === "agent-sessions" &&
      active?.threadId !== this.encodeThreadId(thread)
    ) {
      await writer.checkStop();
      await this.ownedSession(thread);
    }
    return writer;
  }

  private sessionThread(threadId: string, turn: LinearSessionTurn) {
    const thread = this.decodeThreadId(threadId);
    assertAgentSessionThread(thread);
    this.sessionStore(thread.agentSessionId);
    if (!(turn?.signal && Number.isFinite(turn.turnStartedAt))) {
      throw new ValidationError(
        "linear",
        "Expected an AbortSignal and Linear event timestamp"
      );
    }
    turn.signal.throwIfAborted();
    return thread;
  }

  /** Latest Stop event time in Unix milliseconds for this installation and session. */
  async getSessionStopTime(threadId: string): Promise<number | null> {
    const thread = this.decodeThreadId(threadId);
    assertAgentSessionThread(thread);
    const store = this.sessionStore(thread.agentSessionId);
    const context = this.sessionTurn.getStore();
    if (
      context?.turn.confirmation &&
      context.threadId === threadId &&
      context.scope === this.getConcurrencyScope()
    ) {
      // The app can still cancel its pending work when the auxiliary store is down.
      const eventTime = context.turn.turnStartedAt;
      const cutoff = await readStop(store).catch(() => null);
      return Math.max(eventTime, cutoff ?? eventTime);
    }
    return await readStop(store);
  }

  /** Show progress without posting a final response or creating a SentMessage. */
  async streamProgress(
    threadId: string,
    chunks: AsyncIterable<PlanUpdateChunk | TaskUpdateChunk>,
    options: LinearProgressOptions
  ): Promise<void> {
    const thread = this.sessionThread(threadId, options);
    const initial = seedSteps(options.initialTasks);
    await this.ensureValidToken();
    const writer = await this.writerFor(thread, options.signal, options);
    for await (const chunk of abortableStream(
      chunks,
      writer.signal ?? options.signal
    )) {
      if (chunk?.type === "task_update") {
        await writer.update(chunk, "progress", initial);
      } else if (chunk?.type !== "plan_update") {
        throw new ValidationError(
          "linear",
          "streamProgress accepts only task_update and plan_update chunks"
        );
      }
    }
  }

  /** Ask the user and end this turn. Returns the elicitation activity ID, not the answer. */
  async ask(
    threadId: string,
    question: LinearSessionQuestion,
    turn: LinearSessionTurn
  ): Promise<string> {
    const thread = this.sessionThread(threadId, turn);
    const input = questionActivity(question, this.authOrigins);
    await this.ensureValidToken();
    const writer = await this.writerFor(thread, turn.signal, turn);
    return await writer.ask(input);
  }

  /** Resume a saved question after the application has verified and claimed its answer. */
  async resumeSession<T>(
    threadId: string,
    options: LinearSessionTurn & { activityId: string },
    run: () => Promise<T>
  ): Promise<T> {
    const thread = this.sessionThread(threadId, options);
    const turn = {
      turnStartedAt: options.turnStartedAt,
      resumeId: options.activityId,
    };
    const { signal } = options;
    await this.ensureValidToken();
    const writer = this.createSessionWriter(thread, turn, signal);
    await writer.checkStop();
    await this.ownedSession(thread);
    await writer.resume();
    return await this.sessionTurn.run(
      { scope: this.getConcurrencyScope(), threadId, signal, turn },
      run
    );
  }

  /**
   * Post a message to a thread (create a comment on an issue).
   *
   * For comment-level threads, uses parentId to reply under the root comment.
   * For issue-level threads, creates a top-level comment.
   *
   * Uses LinearClient.createComment({ issueId, body, parentId? }).
   * @see https://linear.app/developers/sdk-fetching-and-modifying-data#mutations
   */
  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<LinearRawMessage>> {
    await this.ensureValidToken();
    const client = this.getClient();
    const decoded = this.decodeThreadId(threadId);
    let writer: SessionWriter | undefined;
    if (decoded.agentSessionId) {
      assertAgentSessionThread(decoded);
      writer = await this.writerFor(decoded);
    }
    const body = [
      renderMessageToLinearMarkdown(message, this.formatConverter),
      ...(await uploadFiles(
        client,
        extractFiles(message),
        writer?.checkStop.bind(writer)
      )),
    ]
      .filter(Boolean)
      .join("\n\n");

    if (writer) {
      assertAgentSessionThread(decoded);
      return await this.parseMessageFromAgentActivity(
        decoded,
        await writer.send({
          content: { type: AgentActivityType.Response, body },
        })
      );
    }

    // Create the comment via Linear SDK
    // If commentId is present, reply under that comment (comment-level thread)
    const commentPayload = await client.createComment({
      issueId: decoded.issueId,
      body,
      parentId: decoded.commentId,
    });

    const comment = await commentPayload.comment;
    if (!comment) {
      this.logger.error("Linear comment creation returned no comment", {
        issueId: decoded.issueId,
        threadId,
      });
      throw new AdapterError(
        "Failed to create comment on Linear issue",
        "linear"
      );
    }

    return {
      id: comment.id,
      threadId,
      raw: {
        kind: "comment",
        comment: {
          id: comment.id,
          body: comment.body,
          issueId: decoded.issueId,
          parentId: decoded.commentId,
          user: {
            type: "bot",
            id: this.botUserId,
            displayName: this.userName,
            fullName: this.userName,
            email: undefined,
            avatarUrl: undefined,
          },
          createdAt: comment.createdAt.toISOString(),
          updatedAt: comment.updatedAt.toISOString(),
          url: comment.url,
        },
        organizationId: this.organizationId,
      },
      attachments: this.parseAttachments(
        this.formatConverter.toAst(comment.body),
        this.organizationId
      ),
    };
  }

  /**
   * Edit an existing message (update a comment).
   *
   * Uses LinearClient.updateComment(id, { body }).
   * @see https://linear.app/developers/sdk-fetching-and-modifying-data#mutations
   */
  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<LinearRawMessage>> {
    await this.ensureValidToken();
    const thread = this.decodeThreadId(threadId);
    const current = thread.agentSessionId
      ? undefined
      : await this.validateComment(thread, messageId);
    return await this.updateComment(
      threadId,
      messageId,
      message,
      current?.body
    );
  }

  private async updateComment(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
    currentBody = ""
  ): Promise<RawMessage<LinearRawMessage>> {
    await this.ensureValidToken();
    const client = this.getClient();
    const { issueId, agentSessionId } = this.decodeThreadId(threadId);

    if (agentSessionId) {
      throw new AdapterError(
        "Linear agent session activities are append-only and cannot be edited",
        "linear"
      );
    }

    const text = renderMessageToLinearMarkdown(message, this.formatConverter);
    const replacesFiles =
      typeof message === "object" && "files" in message && message.files;
    const body = [
      text,
      ...(replacesFiles
        ? await uploadFiles(client, extractFiles(message))
        : this.retainedUploads(text, currentBody)),
    ]
      .filter(Boolean)
      .join("\n\n");

    // Update the comment via Linear SDK
    const commentPayload = await client.updateComment(messageId, {
      body,
    });

    const comment = await commentPayload.comment;
    if (!comment) {
      this.logger.error("Linear comment update returned no comment", {
        messageId,
        threadId,
      });
      throw new AdapterError("Failed to update comment on Linear", "linear");
    }

    return {
      id: comment.id,
      threadId,
      raw: {
        kind: "comment",
        comment: {
          id: comment.id,
          body: comment.body,
          issueId,
          parentId: comment.parentId ?? undefined,
          user: {
            type: "bot",
            id: this.botUserId,
            displayName: this.userName,
            fullName: this.userName,
            email: undefined,
            avatarUrl: undefined,
          },
          createdAt: comment.createdAt.toISOString(),
          updatedAt: comment.updatedAt.toISOString(),
          url: comment.url,
        },
        organizationId: this.organizationId,
      },
      attachments: this.parseAttachments(
        this.formatConverter.toAst(comment.body),
        this.organizationId
      ),
    };
  }

  /** Uploads to keep when `text` replaces `currentBody`: all of them, unless `text` has its own. */
  private retainedUploads(text: string, currentBody: string): string[] {
    const uploads = (body: string) =>
      findUploads(this.formatConverter.toAst(body));
    return uploads(text).length > 0
      ? []
      : uploads(currentBody).map(({ markdown }) => markdown);
  }

  private parseAttachments(ast: Root, organizationId: string): Attachment[] {
    return findUploads(ast).map(({ attachment }) =>
      this.rehydrateAttachment({
        ...attachment,
        fetchMetadata: { organizationId },
      })
    );
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const { fetchMetadata, url } = attachment;
    const organizationId = fetchMetadata?.organizationId;
    if (!(url && organizationId && isLinearUpload(url))) {
      return attachment;
    }
    const restored: Attachment = {
      ...attachment,
      fetchData: async () => {
        const authorization = await this.fileAuthorization(organizationId);
        return await downloadAttachment(url, {
          adapter: "linear",
          headers: { authorization },
          redirects: 0,
          onResponse: ({ headers }) => {
            // Linear knows the real type. A pasted image often has no extension.
            const type = headers["content-type"]?.split(";")[0].trim();
            if (type && type !== "application/octet-stream") {
              restored.mimeType = type;
            }
          },
        });
      },
    };
    return restored;
  }

  /** Current credentials for an organization's files, which can outlive the webhook. */
  private async fileAuthorization(organizationId: string): Promise<string> {
    if (this.isMultiTenantMode() || this.isConnectMode()) {
      return await this.withInstallation(organizationId, () => {
        const token = this.requestContext.getStore()?.installation.accessToken;
        return `Bearer ${token}`;
      });
    }
    await this.ensureValidToken();
    if (!this.defaultAuthorization) {
      throw new AuthenticationError(
        "linear",
        "No Linear credentials available to download the file"
      );
    }
    return this.defaultAuthorization;
  }

  /**
   * Delete a message (delete a comment).
   *
   * Uses LinearClient.deleteComment(id).
   */
  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const thread = this.decodeThreadId(threadId);
    const { agentSessionId } = thread;
    if (agentSessionId) {
      throw new AdapterError(
        "Linear agent session activities are append-only and cannot be deleted",
        "linear"
      );
    }

    await this.ensureValidToken();
    await this.validateComment(thread, messageId);
    await this.getClient().deleteComment(messageId);
  }

  /**
   * Add a reaction to a comment. Does nothing if the bot already added it.
   */
  async addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    await this.ensureValidToken();
    await this.validateReactionTarget(threadId, messageId);
    try {
      const { success } = await this.getClient().createReaction({
        commentId: messageId,
        emoji: this.resolveEmoji(emoji),
      });
      if (!success) {
        throw new AdapterError("Failed to add Linear reaction", "linear");
      }
    } catch (error) {
      if (
        !(
          error instanceof InvalidInputLinearError &&
          ALREADY_EXISTS_PATTERN.test(error.message)
        )
      ) {
        throw error;
      }
    }
  }

  private async validateComment(
    thread: LinearThreadId,
    messageId: string
  ): Promise<Comment> {
    const error = new ValidationError(
      "linear",
      "Comment does not belong to this thread"
    );
    const comment = await this.findComment(messageId, error);
    const rootId = thread.commentId?.toLowerCase();
    if (
      !(await this.isSameIssue(thread.issueId, comment.issueId, error)) ||
      (rootId &&
        comment.id.toLowerCase() !== rootId &&
        comment.parentId?.toLowerCase() !== rootId)
    ) {
      throw error;
    }
    return comment;
  }

  private async findComment(
    commentId: string,
    notFoundError: ValidationError
  ): Promise<Comment> {
    try {
      return await this.getClient().comment({ id: commentId });
    } catch (error) {
      throw isEntityNotFoundError(error) ? notFoundError : error;
    }
  }

  private async isSameIssue(
    threadIssueId: string,
    issueId: string | null | undefined,
    notFoundError: ValidationError
  ): Promise<boolean> {
    if (!issueId) {
      return false;
    }
    if (threadIssueId.toLowerCase() === issueId.toLowerCase()) {
      return true;
    }
    if (!ISSUE_IDENTIFIER_PATTERN.test(threadIssueId)) {
      return false;
    }
    try {
      const issue = await this.getClient().issue(threadIssueId);
      return issue.id.toLowerCase() === issueId.toLowerCase();
    } catch (error) {
      throw isEntityNotFoundError(error) ? notFoundError : error;
    }
  }

  /**
   * Remove the bot's own reaction from a comment. Does nothing if it's absent.
   */
  async removeReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    await this.ensureValidToken();
    const comment = await this.validateReactionTarget(threadId, messageId);
    const { botUserId } = this;
    const own = comment.reactions.filter(({ userId }) => userId === botUserId);
    const name = this.resolveEmoji(emoji);
    const reaction = own.find((item) => item.emoji === name);
    if (!reaction) {
      if (own.length > 0 && !hasKnownLinearName(emoji)) {
        throw new ValidationError(
          "linear",
          `Can't match ${name} to one of the bot's reactions. Use the name Linear stores, in colons, such as :tada:.`
        );
      }
      return;
    }
    try {
      const { success } = await this.getClient().deleteReaction(reaction.id);
      if (!success) {
        throw new AdapterError("Failed to remove Linear reaction", "linear");
      }
    } catch (error) {
      // Another worker may have removed it first.
      if (!isEntityNotFoundError(error)) {
        throw error;
      }
    }
  }

  /** Check that a comment belongs to the thread, including its agent session. */
  private async validateReactionTarget(
    threadId: string,
    messageId: string
  ): Promise<Comment> {
    const thread = this.decodeThreadId(threadId);
    const comment = await this.validateComment(thread, messageId);
    const { agentSessionId } = thread;
    if (agentSessionId && comment.agentSessionId !== agentSessionId) {
      const session = await this.getClient().agentSession(agentSessionId);
      if (session.commentId !== (comment.parentId ?? comment.id)) {
        throw new ValidationError(
          "linear",
          "Comment does not belong to this agent session"
        );
      }
    }
    return comment;
  }

  /**
   * Start typing indicator.
   * For agent-session threads this emits an ephemeral thought activity.
   * For standard comment threads this remains a no-op.
   */
  async startTyping(threadId: string, status?: string): Promise<void> {
    await this.ensureValidToken();
    const decoded = this.decodeThreadId(threadId);

    if (decoded.agentSessionId) {
      assertAgentSessionThread(decoded);
      const writer = await this.writerFor(decoded);
      await writer.send(thought(status));
      return;
    }

    this.logger.warn(
      "startTyping is only supported in agent session threads. Ignoring for comment thread."
    );
  }

  /**
   * Stream text/chunk to a thread.
   */
  async stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<RawMessage<LinearRawMessage>> {
    await this.ensureValidToken();
    const decoded = this.decodeThreadId(threadId);

    if (decoded.agentSessionId) {
      assertAgentSessionThread(decoded);
      return this.streamInAgentSession(decoded, textStream, options);
    }
    return this.streamAsComment(threadId, textStream, options);
  }

  /**
   * Stream text/chunk in an agent session.
   */
  protected async streamInAgentSession(
    decoded: LinearAgentSessionThreadId,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<RawMessage<LinearRawMessage>> {
    // Linear renders tables, and code fences would offset `lastAppended`
    // from the text returned by `finish()`.
    const renderer = new StreamingMarkdownRenderer({
      wrapTablesForAppend: false,
    });
    const writer = await this.writerFor(decoded, options?.signal);
    const chunks = writer.signal
      ? abortableStream(textStream, writer.signal)
      : textStream;
    let lastAppended = 0;
    for await (const chunk of chunks) {
      if (typeof chunk === "string") {
        renderer.push(chunk);
      } else if (chunk.type === "markdown_text") {
        renderer.push(chunk.text);
      } else if (chunk.type === "task_update") {
        // Flush only committable Markdown before the task. A plan_update title
        // supplies no task ID or status and must not replace the checklist.
        const markdown = renderer.getCommittableText();
        const body = markdown.slice(lastAppended).trim();
        if (body) {
          await writer.send({
            content: { type: AgentActivityType.Thought, body },
          });
          lastAppended = markdown.length;
        }
        await writer.update(chunk, "ordinary");
      }
    }
    const body = renderer.finish().slice(lastAppended).trim();
    const response = await writer.send({
      content: { type: AgentActivityType.Response, body },
    });
    return await this.parseMessageFromAgentActivity(decoded, response);
  }

  /**
   * Stream text/chunk as a comment.
   * Post a placeholder or wait for text, then edit the same comment.
   */
  protected async streamAsComment(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions
  ): Promise<RawMessage<LinearRawMessage>> {
    const intervalMs = options?.updateIntervalMs ?? 500;
    const { fallbackStreamingPlaceholderText: placeholder = "..." } =
      options ?? {};
    let rawMessage =
      placeholder === null
        ? null
        : await this.postMessage(threadId, placeholder);
    const renderer = new StreamingMarkdownRenderer();
    let lastEditContent = placeholder ?? "";
    let stopped = false;
    let pendingEdit: Promise<void> | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const scheduleNextEdit = (): void => {
      timerId = setTimeout(() => {
        pendingEdit = doEditAndReschedule();
      }, intervalMs);
    };

    const doEditAndReschedule = async (): Promise<void> => {
      if (stopped || !rawMessage) {
        return;
      }

      const content = renderer.render();
      if (content.trim() && content !== lastEditContent) {
        try {
          rawMessage = await this.updateComment(
            rawMessage.threadId || threadId,
            rawMessage.id,
            { markdown: content }
          );
          lastEditContent = content;
        } catch (error) {
          this.logger.warn("Linear fallback stream edit failed", { error });
        }
      }

      if (!stopped) {
        scheduleNextEdit();
      }
    };

    if (rawMessage) {
      scheduleNextEdit();
    }

    try {
      for await (const chunk of textStream) {
        if (typeof chunk === "string") {
          renderer.push(chunk);
        } else if (chunk.type === "markdown_text") {
          renderer.push(chunk.text);
        } else {
          continue;
        }

        if (!rawMessage) {
          const content = renderer.render();
          if (content.trim()) {
            rawMessage = await this.postMessage(threadId, {
              markdown: content,
            });
            lastEditContent = content;
            scheduleNextEdit();
          }
        }
      }
    } finally {
      stopped = true;
      if (timerId) {
        clearTimeout(timerId);
      }
    }

    if (pendingEdit) {
      await pendingEdit;
    }

    const finalContent = renderer.finish();
    if (!rawMessage) {
      if (!finalContent.trim()) {
        throw new ValidationError(
          "linear",
          "Linear comment streaming requires text content"
        );
      }
      return await this.postMessage(threadId, { markdown: finalContent });
    }
    if (finalContent.trim() && finalContent !== lastEditContent) {
      return await this.updateComment(
        rawMessage.threadId || threadId,
        rawMessage.id,
        {
          markdown: finalContent,
        }
      );
    }

    return rawMessage;
  }

  /** Fetch a single issue comment. Session activity IDs aren't comment IDs. */
  async fetchMessage(
    threadId: string,
    messageId: string
  ): Promise<Message<LinearRawMessage> | null> {
    const thread = this.decodeThreadId(threadId);
    if (thread.agentSessionId) {
      return null;
    }
    await this.ensureValidToken();
    let comment: Comment;
    try {
      comment = await this.validateComment(thread, messageId);
    } catch (error) {
      if (error instanceof ValidationError) {
        return null;
      }
      throw error;
    }
    return await this.parseMessageFromComment(
      comment,
      comment.issueId ?? thread.issueId
    );
  }

  /**
   * Fetch messages from a thread.
   *
   * For issue-level threads: fetches all top-level issue comments.
   * For comment-level threads: fetches the root comment and its children (replies).
   */
  async fetchMessages(
    threadId: string,
    options?: FetchOptions
  ): Promise<FetchResult<LinearRawMessage>> {
    await this.ensureValidToken();
    const decoded = this.decodeThreadId(threadId);

    if (decoded.agentSessionId) {
      assertAgentSessionThread(decoded);
      return await this.fetchAgentSessionMessages(decoded, options);
    }

    if (decoded.commentId) {
      // Comment-level thread: fetch root comment's children
      return await this.fetchCommentThread(
        decoded.issueId,
        decoded.commentId,
        options
      );
    }

    // Issue-level thread: fetch all top-level comments
    return await this.fetchIssueComments(decoded.issueId, options);
  }

  private async sessionForIssue(thread: LinearAgentSessionThreadId) {
    const agentSession = await this.getClient().agentSession(
      thread.agentSessionId
    );
    const issueId = agentSession.issueId;
    const ownershipError = new ValidationError(
      "linear",
      "Agent session does not belong to this issue"
    );
    if (
      !(
        issueId &&
        (await this.isSameIssue(thread.issueId, issueId, ownershipError))
      )
    ) {
      throw ownershipError;
    }
    return { agentSession, issueId };
  }

  /** Fetch the visible comment thread associated with an agent session. */
  protected async fetchAgentSessionMessages(
    thread: LinearAgentSessionThreadId,
    options?: FetchOptions
  ): Promise<FetchResult<LinearRawMessage>> {
    const { agentSession, issueId } = await this.sessionForIssue(thread);
    const rootComment = await agentSession.comment;
    if (!rootComment) {
      return await this.fetchAgentSessionActivities(
        agentSession,
        issueId,
        options
      );
    }

    return await this.fetchCommentPage(
      issueId,
      rootComment.id,
      options,
      agentSession.id
    );
  }

  protected async fetchAgentSessionActivities(
    agentSession: AgentSession,
    issueId: string,
    options?: FetchOptions
  ): Promise<FetchResult<LinearRawMessage>> {
    const activitiesConnection = await agentSession.activities(
      linearPageArgs(options)
    );
    const activities = [...activitiesConnection.nodes].sort(
      (first, second) => first.createdAt.getTime() - second.createdAt.getTime()
    );
    const messages = await Promise.all(
      activities.map(async (activity) => {
        const user = await activity.user;
        const isBot = activity.content.type !== AgentActivityType.Prompt;
        const fallback = isBot ? this.userName : "unknown";
        const actor: LinearActorData = {
          type: isBot ? "bot" : "user",
          id:
            user?.id ?? activity.userId ?? (isBot ? this.botUserId : "unknown"),
          displayName: user?.displayName ?? user?.name ?? fallback,
          fullName: user?.name ?? user?.displayName ?? fallback,
          email: user?.email ?? undefined,
          avatarUrl: user?.avatarUrl ?? undefined,
        };

        return this.parseMessage({
          kind: "agent_session_comment",
          organizationId: this.organizationId,
          agentSessionId: agentSession.id,
          comment: activityToCommentData(
            activity,
            issueId,
            actor,
            agentSession.url ?? undefined
          ),
        });
      })
    );
    return {
      messages,
      nextCursor: nextLinearCursor(activitiesConnection.pageInfo, options),
    };
  }

  /**
   * Fetch top-level comments on an issue.
   */
  protected async fetchIssueComments(
    issueId: string,
    options?: FetchOptions
  ): Promise<FetchResult<LinearRawMessage>> {
    const issue = await this.getClient().issue(issueId);
    const connection = await issue.comments({
      filter: { parent: { null: true } },
      ...linearPageArgs(options),
    });
    return {
      messages: await this.commentsToMessages(
        connection.nodes,
        issueId,
        undefined
      ),
      nextCursor: nextLinearCursor(connection.pageInfo, options),
    };
  }

  /**
   * Fetch a comment thread (root comment + its children/replies).
   */
  protected async fetchCommentThread(
    issueId: string,
    commentId: string,
    options?: FetchOptions
  ): Promise<FetchResult<LinearRawMessage>> {
    const ownershipError = new ValidationError(
      "linear",
      "Comment does not belong to this issue"
    );
    const rootComment = await this.findComment(commentId, ownershipError);
    if (
      !(
        rootComment.issueId &&
        (await this.isSameIssue(issueId, rootComment.issueId, ownershipError))
      )
    ) {
      throw ownershipError;
    }

    return await this.fetchCommentPage(
      rootComment.issueId,
      rootComment.id,
      options
    );
  }

  private async fetchCommentPage(
    issueId: string,
    rootId: string,
    options?: FetchOptions,
    agentSessionId?: string
  ): Promise<FetchResult<LinearRawMessage>> {
    // Page the root and replies together so the root counts toward the limit
    // and appears only once, even for one-message pages.
    const connection = await this.getClient().comments({
      filter: {
        or: [{ id: { eq: rootId } }, { parent: { id: { eq: rootId } } }],
      },
      ...linearPageArgs(options),
    });
    return {
      messages: await this.commentsToMessages(
        connection.nodes,
        issueId,
        agentSessionId
      ),
      nextCursor: nextLinearCursor(connection.pageInfo, options),
    };
  }

  /**
   * Convert an array of Linear SDK Comment objects to Message instances.
   */
  protected async commentsToMessages(
    comments: Comment[],
    issueId: string,
    agentSessionId: string | undefined
  ): Promise<Message<LinearRawMessage>[]> {
    const messages: Message<LinearRawMessage>[] = [];

    for (const comment of [...comments].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime()
    )) {
      messages.push(
        await this.parseMessageFromComment(comment, issueId, agentSessionId)
      );
    }

    return messages;
  }

  /** Fetch top-level issue comments without their replies. */
  async fetchChannelMessages(
    channelId: string,
    options?: FetchOptions
  ): Promise<FetchResult<LinearRawMessage>> {
    const { issueId, commentId, agentSessionId } =
      this.decodeThreadId(channelId);
    if (commentId || agentSessionId) {
      throw new ValidationError("linear", "Expected a Linear issue channel ID");
    }
    await this.ensureValidToken();
    return await this.fetchIssueComments(issueId, options);
  }

  /** Linear uses the issue as the channel for all its comment threads. */
  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    // fetchThread exposes the bare issue ID, while Channel.id is prefixed.
    const thread = await this.fetchThread(
      channelId.includes(":")
        ? channelId
        : this.encodeThreadId({ issueId: channelId })
    );
    return {
      id: channelId,
      name: thread.channelName,
      isDM: false,
      metadata: thread.metadata,
    };
  }

  /**
   * Fetch thread info for a Linear issue.
   */
  async fetchThread(threadId: string): Promise<ThreadInfo> {
    await this.ensureValidToken();
    const { issueId, agentSessionId } = this.decodeThreadId(threadId);

    const issue = await this.getClient().issue(issueId);

    return {
      id: threadId,
      channelId: issueId,
      channelName: `${issue.identifier}: ${issue.title}`,
      isDM: false,
      metadata: {
        issueId,
        agentSessionId,
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
      },
    };
  }

  /**
   * Encode a Linear thread ID.
   *
   * Formats:
   * - Issue-level: linear:{issueId}
   * - Comment thread: linear:{issueId}:c:{commentId}
   */
  encodeThreadId(platformData: LinearThreadId): string {
    if (platformData.agentSessionId) {
      if (platformData.commentId) {
        return `linear:${platformData.issueId}:c:${platformData.commentId}:s:${platformData.agentSessionId}`;
      }

      return `linear:${platformData.issueId}:s:${platformData.agentSessionId}`;
    }

    if (platformData.commentId) {
      return `linear:${platformData.issueId}:c:${platformData.commentId}`;
    }
    return `linear:${platformData.issueId}`;
  }

  /**
   * Decode a Linear thread ID.
   *
   * Formats:
   * - Issue-level: linear:{issueId}
   * - Comment thread: linear:{issueId}:c:{commentId}
   */
  decodeThreadId(threadId: string): LinearThreadId {
    if (!threadId.startsWith("linear:")) {
      throw new ValidationError(
        "linear",
        `Invalid Linear thread ID: ${threadId}`
      );
    }

    const withoutPrefix = threadId.slice(7);
    if (!withoutPrefix) {
      throw new ValidationError(
        "linear",
        `Invalid Linear thread ID format: ${threadId}`
      );
    }

    const commentSessionMatch = withoutPrefix.match(
      COMMENT_SESSION_THREAD_PATTERN
    );
    if (commentSessionMatch) {
      return {
        issueId: commentSessionMatch[1],
        commentId: commentSessionMatch[2],
        agentSessionId: commentSessionMatch[3],
      };
    }

    const issueSessionMatch = withoutPrefix.match(ISSUE_SESSION_THREAD_PATTERN);
    if (issueSessionMatch) {
      return {
        issueId: issueSessionMatch[1],
        agentSessionId: issueSessionMatch[2],
      };
    }

    // Check for comment thread format: {issueId}:c:{commentId}
    const commentMatch = withoutPrefix.match(COMMENT_THREAD_PATTERN);
    if (commentMatch) {
      return {
        issueId: commentMatch[1],
        commentId: commentMatch[2],
      };
    }

    // Issue-level format: {issueId}
    return { issueId: withoutPrefix };
  }

  /**
   * Derive channel ID from a Linear thread ID.
   * linear:{issueId}:c:{commentId} -> linear:{issueId}
   * linear:{issueId} -> linear:{issueId}
   */
  channelIdFromThreadId(threadId: string): string {
    const { issueId } = this.decodeThreadId(threadId);
    return `linear:${issueId}`;
  }

  /**
   * Parse platform message format to normalized format.
   */
  parseMessage(raw: LinearRawMessage): Message<LinearRawMessage> {
    const text = raw.comment.body;
    const formatted: FormattedContent =
      this.formatConverter.parseIncoming(text).formatted;

    return new Message<LinearRawMessage>({
      id: raw.comment.id,
      // Agent session comments directly target the bot. Ordinary comments are
      // left undetermined so the SDK can still detect an @mention in the body.
      isMention: raw.kind === "agent_session_comment" ? true : undefined,
      threadId:
        raw.kind === "agent_session_comment"
          ? this.encodeThreadId({
              issueId: raw.comment.issueId,
              agentSessionId: raw.agentSessionId,
            })
          : this.encodeThreadId({
              issueId: raw.comment.issueId,
              commentId: raw.comment.parentId ?? raw.comment.id,
            }),
      text,
      formatted,
      author: {
        userId: raw.comment.user.id,
        userName: raw.comment.user.displayName,
        fullName: raw.comment.user.fullName,
        email: raw.comment.user.email ?? undefined,
        isBot: raw.comment.user.type === "bot",
        isMe: raw.comment.user.id === this.botUserId,
      },
      metadata: {
        dateSent: raw.comment.createdAt
          ? new Date(raw.comment.createdAt)
          : new Date(),
        edited: raw.comment.createdAt !== raw.comment.updatedAt,
        editedAt:
          raw.comment.createdAt !== raw.comment.updatedAt &&
          raw.comment.updatedAt
            ? new Date(raw.comment.updatedAt)
            : undefined,
      },
      attachments: this.parseAttachments(formatted, raw.organizationId),
      raw,
    });
  }

  /**
   * Render formatted content to Linear markdown.
   */
  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  /** Resolve an emoji value to the name Linear stores. */
  protected resolveEmoji(emoji: EmojiValue | string): string {
    return toLinearEmoji(emoji);
  }

  async fetchSubject(raw: LinearRawMessage): Promise<MessageSubject | null> {
    const linearRaw = raw;
    const issueId = linearRaw.comment?.issueId;
    if (!issueId) {
      return null;
    }

    try {
      await this.ensureValidToken();
      const issue = await this.getClient().issue(issueId);
      const [state, assignee, labelsConnection] = await Promise.all([
        issue.state,
        issue.assignee,
        issue.labels(),
      ]);

      return {
        type: "issue",
        id: issue.identifier,
        title: issue.title,
        description: issue.description ?? undefined,
        status: state?.name,
        url: issue.url,
        assignee: assignee
          ? { id: assignee.id, name: assignee.displayName }
          : undefined,
        labels: labelsConnection.nodes.map((l) => l.name),
        raw: issue,
      };
    } catch (error) {
      this.logger.debug("Failed to fetch subject", { issueId, error });
      return null;
    }
  }
}

/**
 * Factory function to create a Linear adapter.
 *
 * @example
 * ```typescript
 * const adapter = createLinearAdapter({
 *   apiKey: process.env.LINEAR_API_KEY!,
 *   webhookSecret: process.env.LINEAR_WEBHOOK_SECRET!,
 *   userName: "my-bot",
 *   logger: console,
 * });
 * ```
 */
export function createLinearAdapter(
  config?: LinearAdapterConfig
): LinearAdapter {
  return new LinearAdapter(config);
}
