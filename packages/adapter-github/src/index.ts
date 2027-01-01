import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  AuthenticationError,
  collectStreamText,
  markdownMentionsUser,
  ValidationError,
} from "@chat-adapter/shared";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit, type RestEndpointMethodTypes } from "@octokit/rest";
import type {
  Adapter,
  AdapterPostableMessage,
  Author,
  ChannelInfo,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  ListThreadsOptions,
  ListThreadsResult,
  Logger,
  MessageSubject,
  RawMessage,
  StreamChunk,
  StreamOptions,
  Thread,
  ThreadInfo,
  UserInfo,
  WebhookOptions,
} from "chat";
import { ConsoleLogger, Message } from "chat";
import { renderGitHubComment } from "./cards";
import { GitHubFormatConverter } from "./markdown";
import type {
  GitHubAdapterAutoConfig,
  GitHubAdapterConfig,
  GitHubArtifact,
  GitHubArtifactInput,
  GitHubIssue,
  GitHubIssueComment,
  GitHubRawMessage,
  GitHubReactionContent,
  GitHubRepository,
  GitHubReviewComment,
  GitHubThreadId,
  GitHubUser,
  GitHubWebhookVerifier,
  IssueCommentWebhookPayload,
  IssueOpenedWebhookPayload,
  PullRequestReviewCommentWebhookPayload,
} from "./types";

const UNICODE_REACTION = /^(\p{Emoji})\uFE0F?\p{Emoji_Modifier}?$/u;
const COMMENT_ID_PATTERN = /^[1-9]\d*$/;
const REVIEW_COMMENT_THREAD_PATTERN = /^([^/]+)\/([^:]+):(\d+):rc:(\d+)$/;
const ISSUE_THREAD_PATTERN = /^([^/]+)\/([^:]+):issue:(\d+)$/;
const PR_THREAD_PATTERN = /^([^/]+)\/([^:]+):(\d+)$/;

const ARTIFACTS_URL = "/repos/{owner}/{repo}/pulls/{pull_number}/artifacts";
const ARTIFACT_URL = `${ARTIFACTS_URL}/{identifier}`;
const ARTIFACT_NAME =
  /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{M} ._-]{0,229}[\p{L}\p{N}\p{M}])?$/u;
const DIGITS = /^\d+$/;

// Octokit doesn't yet generate types for the preview artifact endpoints.
type PullRequestParams = Pick<
  RestEndpointMethodTypes["pulls"]["get"]["parameters"],
  "owner" | "repo" | "pull_number"
>;

function artifactName(name: string): string {
  if (
    typeof name !== "string" ||
    !ARTIFACT_NAME.test(name) ||
    DIGITS.test(name)
  ) {
    throw new ValidationError("github", "Invalid GitHub artifact name");
  }
  return name;
}

function artifactNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ValidationError(
      "github",
      "Expected a positive GitHub artifact number"
    );
  }
  return value;
}

// Re-export types
export type {
  GitHubAdapterAppConfig,
  GitHubAdapterConfig,
  GitHubAdapterConnectConfig,
  GitHubAdapterMultiTenantAppConfig,
  GitHubAdapterPATConfig,
  GitHubArtifact,
  GitHubArtifactInput,
  GitHubRawMessage,
  GitHubThreadId,
  GitHubWebhookVerifier,
} from "./types";

/**
 * Normalize an `installationToken` config value (string or resolver) to an
 * async resolver invoked per API call.
 */
function normalizeInstallationTokenProvider(
  value: string | (() => string | Promise<string>)
): () => Promise<string> {
  if (typeof value === "function") {
    return async () => await value();
  }
  return () => Promise.resolve(value);
}

function parseCommentId(messageId: string): number {
  const id = Number(messageId);
  if (!(COMMENT_ID_PATTERN.test(messageId) && Number.isSafeInteger(id))) {
    throw new ValidationError("github", "Expected a numeric GitHub comment ID");
  }
  return id;
}

function isValidInstallationId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/**
 * GitHub adapter for chat SDK.
 *
 * Supports PR-level comments (Conversation tab), review comment threads
 * (Files Changed tab - line-specific), new issues, and issue comments.
 *
 * @example Single-tenant (your own org)
 * ```typescript
 * import { Chat } from "chat";
 * import { GitHubAdapter } from "@chat-adapter/github";
 * import { MemoryState } from "@chat-adapter/state-memory";
 *
 * const chat = new Chat({
 *   userName: "my-bot",
 *   adapters: {
 *     github: new GitHubAdapter({
 *       token: process.env.GITHUB_TOKEN!,
 *       webhookSecret: process.env.GITHUB_WEBHOOK_SECRET!,
 *       userName: "my-bot",
 *       logger: console,
 *     }),
 *   },
 *   state: new MemoryState(),
 *   logger: "info",
 * });
 * ```
 *
 * @example Multi-tenant (public app anyone can install)
 * ```typescript
 * const chat = new Chat({
 *   userName: "my-bot[bot]",
 *   adapters: {
 *     github: new GitHubAdapter({
 *       appId: process.env.GITHUB_APP_ID!,
 *       privateKey: process.env.GITHUB_PRIVATE_KEY!,
 *       // No installationId - automatically extracted from webhooks
 *       webhookSecret: process.env.GITHUB_WEBHOOK_SECRET!,
 *       userName: "my-bot[bot]",
 *       logger: console,
 *     }),
 *   },
 *   state: new MemoryState(),
 *   logger: "info",
 * });
 * ```
 */
export class GitHubAdapter
  implements Adapter<GitHubThreadId, GitHubRawMessage>
{
  readonly name = "github";
  readonly userName: string;

  protected readonly requestContext = new AsyncLocalStorage<{
    installationId?: number;
  }>();

  /**
   * The underlying [Octokit](https://github.com/octokit/octokit.js) REST
   * client, authenticated with the credentials this adapter was configured
   * with. Use this for any GitHub API call that isn't covered by the unified
   * Chat SDK surface.
   *
   * Resolution rules:
   * - **PAT mode** and **single-tenant GitHub App mode** (with a fixed
   *   `installationId`): always returns the same client instance.
   * - **Multi-tenant GitHub App mode**: returns the client for the current
   *   webhook request's installation, resolved from `AsyncLocalStorage`.
   *   Calling this getter outside a webhook handler throws, since there is
   *   no installation to authenticate as.
   *
   * @throws {ValidationError} In multi-tenant mode when called outside a
   * webhook handler (no installation ID is available).
   *
   * @example
   * ```ts
   * const github = bot.getAdapter("github").octokit;
   * const { data: pulls } = await github.rest.pulls.list({
   *   owner: "vercel",
   *   repo: "chat",
   *   state: "open",
   * });
   * ```
   */
  get octokit(): Octokit {
    const ctx = this.requestContext.getStore();
    return this.getOctokit(
      ctx?.installationId ?? this.fixedInstallationId ?? undefined
    );
  }

  /**
   * @deprecated Use {@link GitHubAdapter.octokit | `octokit`} instead. This
   * alias is preserved for backwards compatibility and will be removed in a
   * future major release.
   */
  get client(): Octokit {
    return this.octokit;
  }

  // Single Octokit instance for PAT or single-tenant app mode
  protected readonly defaultOctokit: Octokit | null = null;
  // App credentials for multi-tenant mode
  protected readonly appCredentials: {
    appId: string;
    privateKey: string;
  } | null = null;
  // Fixed installation for single-tenant GitHub App mode
  protected readonly fixedInstallationId: number | null;
  // Cache of Octokit instances per installation (for multi-tenant)
  private readonly installationClients = new Map<number, Octokit>();
  // Custom API base URL (e.g. for GitHub Enterprise)
  protected readonly apiUrl?: string;
  // Vercel Connect installation-token resolver (Connect mode only)
  protected readonly installationTokenProvider: (() => Promise<string>) | null =
    null;

  protected readonly webhookSecret?: string;
  protected readonly webhookVerifier?: GitHubWebhookVerifier;
  protected chat: ChatInstance | null = null;
  protected readonly logger: Logger;
  protected _botUserId: number | null = null;
  protected readonly formatConverter = new GitHubFormatConverter();

  /** Bot user ID (numeric) used for self-message detection */
  get botUserId(): string | undefined {
    return this._botUserId?.toString();
  }

  /** Whether this adapter is in multi-tenant mode (no fixed installation ID) */
  get isMultiTenant(): boolean {
    return this.appCredentials !== null && this.defaultOctokit === null;
  }

  constructor(config: GitHubAdapterConfig = {} as GitHubAdapterAutoConfig) {
    const webhookVerifier = config.webhookVerifier;
    // webhookVerifier takes precedence over webhookSecret (config) and the
    // GITHUB_WEBHOOK_SECRET env var. When a verifier is configured we ignore
    // both so an env-configured deployment can't silently shadow it.
    const webhookSecret = webhookVerifier
      ? undefined
      : (config.webhookSecret ?? process.env.GITHUB_WEBHOOK_SECRET);
    if (!(webhookSecret || webhookVerifier)) {
      throw new ValidationError(
        "github",
        "webhookSecret or webhookVerifier is required. Set GITHUB_WEBHOOK_SECRET, provide webhookSecret in config, or provide a webhookVerifier."
      );
    }
    this.webhookSecret = webhookSecret;
    this.webhookVerifier = webhookVerifier;
    this.logger = config.logger ?? new ConsoleLogger("info").child("github");
    this.userName =
      config.userName ?? process.env.GITHUB_BOT_USERNAME ?? "github-bot";
    const envBotUserId = process.env.GITHUB_BOT_USER_ID
      ? Number.parseInt(process.env.GITHUB_BOT_USER_ID, 10)
      : undefined;
    this._botUserId =
      config.botUserId ??
      (envBotUserId !== undefined && !Number.isNaN(envBotUserId)
        ? envBotUserId
        : null);
    this.apiUrl = config.apiUrl ?? process.env.GITHUB_API_URL;
    let fixedInstallationId: number | null = null;

    // Vercel Connect mode: a resolver supplies installation access tokens
    // directly, so we skip the GitHub App JWT / PAT setup. A single Octokit
    // instance resolves a fresh token per request via a before-hook, so all
    // existing call sites (sync and async) keep working unchanged.
    if ("installationToken" in config && config.installationToken) {
      this.installationTokenProvider = normalizeInstallationTokenProvider(
        config.installationToken
      );
      const octokit = new Octokit({
        ...(this.apiUrl ? { baseUrl: this.apiUrl } : {}),
      });
      octokit.hook.before("request", async (options) => {
        const token = await this.installationTokenProvider?.();
        if (!token) {
          throw new AuthenticationError(
            "github",
            "Vercel Connect returned an empty installation token. Check the connector configuration and its scopes."
          );
        }
        options.headers = options.headers ?? {};
        options.headers.authorization = `token ${token}`;
      });
      this.defaultOctokit = octokit;
      this.fixedInstallationId = null;
      return;
    }

    // Create Octokit instance based on auth method.
    // Only fall back to env vars when NO auth field was explicitly provided,
    // so we don't mix auth modes.
    const hasExplicitAuth = !!(
      ("token" in config && config.token) ||
      ("appId" in config && config.appId) ||
      ("privateKey" in config && config.privateKey)
    );

    if ("token" in config && config.token) {
      // PAT mode - single Octokit instance
      this.defaultOctokit = new Octokit({
        auth: config.token,
        ...(this.apiUrl ? { baseUrl: this.apiUrl } : {}),
      });
    } else if (
      "appId" in config &&
      config.appId &&
      "privateKey" in config &&
      config.privateKey
    ) {
      if ("installationId" in config && config.installationId) {
        // Single-tenant app mode - fixed installation
        const installationId = Number(config.installationId);
        if (!isValidInstallationId(installationId)) {
          throw new ValidationError(
            "github",
            `Invalid installationId: expected a positive integer, received ${String(config.installationId)}.`
          );
        }
        fixedInstallationId = installationId;
        this.defaultOctokit = new Octokit({
          authStrategy: createAppAuth,
          auth: {
            appId: config.appId,
            privateKey: config.privateKey,
            installationId,
          },
          ...(this.apiUrl ? { baseUrl: this.apiUrl } : {}),
        });
      } else {
        // Multi-tenant app mode - create clients per installation
        this.appCredentials = {
          appId: config.appId,
          privateKey: config.privateKey,
        };
        this.logger.info(
          "GitHub adapter initialized in multi-tenant mode (installation ID will be extracted from webhooks)"
        );
      }
    } else if (hasExplicitAuth) {
      // Some auth fields were provided but not enough to configure
      throw new ValidationError(
        "github",
        "Authentication is required. Set GITHUB_TOKEN or GITHUB_APP_ID/GITHUB_PRIVATE_KEY, or provide token/appId+privateKey in config."
      );
    } else {
      // Auto-detect from env vars
      const token = process.env.GITHUB_TOKEN;
      if (token) {
        this.defaultOctokit = new Octokit({
          auth: token,
          ...(this.apiUrl ? { baseUrl: this.apiUrl } : {}),
        });
      } else {
        const appId = process.env.GITHUB_APP_ID;
        const privateKey = process.env.GITHUB_PRIVATE_KEY;
        if (appId && privateKey) {
          const installationIdRaw = process.env.GITHUB_INSTALLATION_ID
            ? Number.parseInt(process.env.GITHUB_INSTALLATION_ID, 10)
            : undefined;
          if (installationIdRaw) {
            fixedInstallationId = installationIdRaw;
            this.defaultOctokit = new Octokit({
              authStrategy: createAppAuth,
              auth: { appId, privateKey, installationId: installationIdRaw },
              ...(this.apiUrl ? { baseUrl: this.apiUrl } : {}),
            });
          } else {
            this.appCredentials = { appId, privateKey };
            this.logger.info(
              "GitHub adapter initialized in multi-tenant mode (installation ID will be extracted from webhooks)"
            );
          }
        } else {
          throw new ValidationError(
            "github",
            "Authentication is required. Set GITHUB_TOKEN or GITHUB_APP_ID/GITHUB_PRIVATE_KEY, or provide token/appId+privateKey in config."
          );
        }
      }
    }

    this.fixedInstallationId = fixedInstallationId;
  }

  /**
   * Get or create an Octokit instance for a specific installation.
   * For single-tenant mode, returns the single instance.
   * For multi-tenant mode, creates/caches instances per installation.
   */
  protected getOctokit(installationId?: number): Octokit {
    // Single-tenant mode - return the single instance
    if (this.defaultOctokit) {
      return this.defaultOctokit;
    }

    // Multi-tenant mode - need an installation ID
    if (!this.appCredentials) {
      throw new ValidationError("github", "Adapter not properly configured");
    }

    if (!installationId) {
      throw new ValidationError(
        "github",
        "Installation ID required for multi-tenant mode. " +
          "This usually means you're trying to make an API call outside of a webhook context. " +
          "For proactive messages, use thread IDs from previous webhook interactions."
      );
    }

    // Check cache
    let client = this.installationClients.get(installationId);
    if (!client) {
      // Create new client for this installation
      client = new Octokit({
        authStrategy: createAppAuth,
        auth: {
          appId: this.appCredentials.appId,
          privateKey: this.appCredentials.privateKey,
          installationId,
        },
        ...(this.apiUrl ? { baseUrl: this.apiUrl } : {}),
      });
      this.installationClients.set(installationId, client);
      this.logger.debug("Created Octokit client for installation", {
        installationId,
      });
      // Eagerly detect _botUserId on the first installation client. The bot
      // identity is the same across all installations of the same App, so we
      // only do this once. Without this, multi-tenant deployments never set
      // _botUserId — leading to isMe always being false and self-reply loops
      // in handlers that respond to every message.
      if (this._botUserId === null) {
        this.detectBotUserId(client).catch((error) => {
          this.logger.warn("Could not auto-detect bot user ID", { error });
        });
      }
    }

    return client;
  }

  /**
   * Fetch the bot's user ID from GitHub. Used for self-message detection.
   * Best-effort: errors are swallowed so they don't block webhook processing.
   * The returned promise resolves once detection completes (or fails).
   */
  protected async detectBotUserId(octokit: Octokit): Promise<void> {
    if (this._botUserId !== null) {
      return;
    }
    // Vercel Connect mode: only an installation token is available, so neither
    // GET /user nor GET /app (which needs the App's signed JWT) can identify
    // the bot. The id is instead learned from the first comment the bot posts
    // (see captureBotUserId); set `botUserId` in config to enable self-message
    // detection before that first post.
    if (this.installationTokenProvider) {
      this.logger.debug(
        "Skipping GitHub bot user ID auto-detection in Vercel Connect mode; it will be learned from the first posted comment, or set botUserId explicitly"
      );
      return;
    }
    // For App installations, /user is not available. Fetch the App's bot user
    // via /app then look up the slug to get a numeric user ID. The /user
    // endpoint works for PAT mode and (returns the bot user) for installation
    // tokens too, so we try it first.
    try {
      const { data: user } = await octokit.users.getAuthenticated();
      this._botUserId = user.id;
      this.logger.info("GitHub bot user ID auto-detected", {
        botUserId: this._botUserId,
        login: user.login,
      });
      return;
    } catch (error) {
      this.logger.debug(
        "users.getAuthenticated failed; falling back to apps.getAuthenticated",
        { error }
      );
    }
    try {
      // For App-authenticated installation tokens, use apps.getAuthenticated
      // and resolve the bot user via /users/{login}[bot].
      const { data: app } = await octokit.apps.getAuthenticated();
      if (app) {
        const login = `${app.slug}[bot]`;
        const { data: botUser } = await octokit.users.getByUsername({
          username: login,
        });
        this._botUserId = botUser.id;
        this.logger.info("GitHub bot user ID auto-detected via app slug", {
          botUserId: this._botUserId,
          login,
        });
      }
    } catch (error) {
      this.logger.warn("Could not auto-detect GitHub bot user ID", { error });
    }
  }

  /**
   * Learn the bot's own numeric user id from a comment it just created. The
   * create-comment response's `user` is the authenticated author (the bot), so
   * this lets self-message detection (`isMe`) start working even in Vercel
   * Connect mode, where the id can't be auto-detected from an installation
   * token — preventing the adapter from replying to its own comments in a loop.
   */
  protected captureBotUserId(
    user: { id?: number; login?: string } | null | undefined
  ): void {
    if (this._botUserId === null && typeof user?.id === "number") {
      this._botUserId = user.id;
      this.logger.info("GitHub bot user ID learned from posted comment", {
        botUserId: this._botUserId,
        login: user.login,
      });
    }
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;

    // Fetch bot user ID if not provided. For multi-tenant mode there's no
    // global octokit yet — detection happens lazily in getOctokit() on first
    // installation client creation, and synchronously in handleWebhook() on
    // the first webhook so isMe checks work for the very first reply.
    if (!this._botUserId && this.defaultOctokit) {
      await this.detectBotUserId(this.defaultOctokit);
    }
  }

  /**
   * Get the state key for storing installation ID for a repository.
   */
  protected getInstallationKey(owner: string, repo: string): string {
    return `github:install:${owner}/${repo}`;
  }

  /**
   * Store the installation ID for a repository (for multi-tenant mode).
   */
  protected async storeInstallationId(
    owner: string,
    repo: string,
    installationId: number
  ): Promise<void> {
    if (!(this.chat && this.isMultiTenant)) {
      return;
    }

    const key = this.getInstallationKey(owner, repo);
    await this.chat.getState().set(key, installationId);
    this.logger.debug("Stored installation ID", {
      owner,
      repo,
      installationId,
    });
  }

  /**
   * Get the installation ID for a repository (for multi-tenant mode).
   */
  protected async getStoredInstallationId(
    owner: string,
    repo: string
  ): Promise<number | undefined> {
    if (!(this.chat && this.isMultiTenant)) {
      return undefined;
    }

    const key = this.getInstallationKey(owner, repo);
    return (await this.chat.getState().get<number>(key)) ?? undefined;
  }

  /**
   * Get the GitHub App installation ID associated with a thread.
   *
   * Returns the fixed installation ID in single-tenant app mode, the cached
   * repository installation in multi-tenant mode, or undefined in PAT mode.
   */
  async getInstallationId(
    thread: Thread | string
  ): Promise<number | undefined> {
    if (this.fixedInstallationId !== null) {
      return this.fixedInstallationId;
    }

    if (!this.isMultiTenant) {
      return undefined;
    }

    const threadId = typeof thread === "string" ? thread : thread.id;
    const { owner, repo } = this.decodeThreadId(threadId);

    if (!this.chat) {
      throw new ValidationError(
        "github",
        "Adapter not initialized. Ensure chat.initialize() has been called first."
      );
    }

    return this.getStoredInstallationId(owner, repo);
  }

  async getUser(userId: string): Promise<UserInfo | null> {
    try {
      const { data: user } = await this.octokit.request(
        "GET /user/{account_id}",
        { account_id: Number(userId) }
      );
      return {
        avatarUrl: user.avatar_url,
        email: user.email ?? undefined,
        fullName: user.name || user.login,
        isBot: user.type === "Bot",
        userId: String(user.id),
        userName: user.login,
      };
    } catch (error) {
      this.logger.debug("Failed to fetch user", { userId, error });
      return null;
    }
  }

  /**
   * Handle incoming webhook from GitHub.
   */
  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    const body = await request.text();
    const signature = request.headers.get("x-hub-signature-256");
    const eventType = request.headers.get("x-github-event");
    const webhookMetadata = {
      bodyBytes: Buffer.byteLength(body, "utf8"),
      contentType: request.headers.get("content-type"),
      eventType,
      signaturePresent: signature !== null,
    };

    // Verify the request. A custom webhookVerifier (e.g. Vercel Connect OIDC)
    // takes precedence over the HMAC-SHA256 signature check.
    if (this.webhookVerifier) {
      let verified: unknown;
      try {
        verified = await this.webhookVerifier(request, body);
      } catch (error) {
        this.logger.warn("GitHub webhook verifier rejected the request", {
          error,
        });
        return new Response("Invalid signature", { status: 401 });
      }
      if (!verified) {
        return new Response("Invalid signature", { status: 401 });
      }
    } else if (!this.verifySignature(body, signature)) {
      this.logger.debug(
        "GitHub webhook signature verification failed",
        webhookMetadata
      );
      return new Response("Invalid signature", { status: 401 });
    }

    this.logger.debug("GitHub webhook request verified", webhookMetadata);

    // Handle ping event (webhook verification)
    if (eventType === "ping") {
      this.logger.info("GitHub webhook ping received");
      return new Response("pong", { status: 200 });
    }

    // Parse the JSON payload
    let payload:
      | IssueOpenedWebhookPayload
      | IssueCommentWebhookPayload
      | PullRequestReviewCommentWebhookPayload;
    try {
      payload = JSON.parse(body);
    } catch {
      this.logger.error("GitHub webhook invalid JSON", {
        ...webhookMetadata,
        jsonParseStatus: "error",
      });
      return new Response(
        "Invalid JSON. Make sure webhook Content-Type is set to application/json",
        { status: 400 }
      );
    }

    const isIssueOpened = eventType === "issues" && payload.action === "opened";
    const isCommentEvent =
      (eventType === "issue_comment" ||
        eventType === "pull_request_review_comment") &&
      (payload.action === "created" ||
        payload.action === "edited" ||
        payload.action === "deleted");

    // Extract and store installation ID for multi-tenant mode
    const rawInstallationId = (payload as { installation?: { id?: unknown } })
      .installation?.id;
    const installationId = isValidInstallationId(rawInstallationId)
      ? rawInstallationId
      : undefined;
    if (
      this.fixedInstallationId !== null &&
      rawInstallationId != null &&
      installationId !== this.fixedInstallationId
    ) {
      if (!(isIssueOpened || isCommentEvent)) {
        return new Response("ok", { status: 200 });
      }
      this.logger.warn("GitHub webhook rejected for unknown installation", {
        ...webhookMetadata,
        expectedInstallationId: this.fixedInstallationId,
        receivedInstallationId: rawInstallationId,
      });
      return new Response("Unknown installation", { status: 404 });
    }
    if (installationId && this.isMultiTenant && payload.repository) {
      const repo = payload.repository;
      await this.storeInstallationId(
        repo.owner.login,
        repo.name,
        installationId
      );
      // Eagerly resolve the bot user ID before dispatching to handlers, so
      // isMe checks work on the very first webhook. Without this, multi-tenant
      // adapters can self-reply-loop until detection fires lazily elsewhere.
      if (this._botUserId === null) {
        await this.detectBotUserId(this.getOctokit(installationId));
      }
    }

    // In Vercel Connect mode the bot user ID cannot be auto-detected from an
    // installation token (see detectBotUserId), so it comes from
    // `config.botUserId` / `GITHUB_BOT_USER_ID` or is learned from the first
    // comment the bot posts (see captureBotUserId).

    this.requestContext.run({ installationId }, () => {
      if (isIssueOpened) {
        this.handleIssueOpened(payload as IssueOpenedWebhookPayload, options);
      } else if (isCommentEvent && eventType === "issue_comment") {
        this.handleIssueComment(
          payload as IssueCommentWebhookPayload,
          installationId,
          options
        );
      } else if (isCommentEvent) {
        this.handleReviewComment(
          payload as PullRequestReviewCommentWebhookPayload,
          installationId,
          options
        );
      }
    });

    return new Response("ok", { status: 200 });
  }

  /**
   * Verify GitHub webhook signature using HMAC-SHA256.
   */
  protected verifySignature(body: string, signature: string | null): boolean {
    if (!this.webhookSecret) {
      return false;
    }

    if (!signature) {
      return false;
    }

    // GitHub signature format: sha256=<hex>
    const expected = `sha256=${createHmac("sha256", this.webhookSecret)
      .update(body)
      .digest("hex")}`;

    // Use timing-safe comparison
    try {
      return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    } catch {
      return false;
    }
  }

  protected handleIssueOpened(
    { issue, repository, sender }: IssueOpenedWebhookPayload,
    options?: WebhookOptions
  ): void {
    if (!this.chat || sender.id === this._botUserId) {
      return;
    }
    const message = this.parseIssue(issue, repository);
    this.chat.processMessage(this, message.threadId, message, options);
  }

  /**
   * Handle issue_comment webhook (PR-level comments in Conversation tab).
   */
  protected handleIssueComment(
    payload: IssueCommentWebhookPayload,
    _installationId: number | undefined,
    options?: WebhookOptions
  ): void {
    const { issue, repository } = payload;

    const threadType = issue.pull_request ? "pr" : "issue";
    const threadId = this.encodeThreadId({
      owner: repository.owner.login,
      repo: repository.name,
      prNumber: issue.number,
      type: threadType,
    });

    this.dispatchComment(
      payload,
      threadId,
      (comment) =>
        this.parseIssueComment(
          comment,
          repository,
          issue.number,
          threadId,
          threadType
        ),
      options
    );
  }

  /**
   * Handle pull_request_review_comment webhook (line-specific comments).
   */
  protected handleReviewComment(
    payload: PullRequestReviewCommentWebhookPayload,
    _installationId: number | undefined,
    options?: WebhookOptions
  ): void {
    const { comment, pull_request, repository } = payload;

    // Determine root comment ID for thread
    // If in_reply_to_id exists, use that (this is a reply in existing thread)
    // Otherwise, this comment is the root of a new thread
    const rootCommentId = comment.in_reply_to_id ?? comment.id;

    // Build thread ID (review comment thread)
    const threadId = this.encodeThreadId({
      owner: repository.owner.login,
      repo: repository.name,
      prNumber: pull_request.number,
      reviewCommentId: rootCommentId,
    });

    this.dispatchComment(
      payload,
      threadId,
      (review) =>
        this.parseReviewComment(
          review,
          repository,
          pull_request.number,
          threadId
        ),
      options
    );
  }

  private dispatchComment<
    T extends
      | IssueCommentWebhookPayload
      | PullRequestReviewCommentWebhookPayload,
  >(
    payload: T,
    threadId: string,
    parse: (comment: T["comment"]) => Message<GitHubRawMessage>,
    options?: WebhookOptions
  ): void {
    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring comment");
      return;
    }

    const { comment, sender } = payload;
    if (sender.id === this._botUserId) {
      this.logger.debug("Ignoring message from self", {
        messageId: comment.id,
      });
      return;
    }

    if (payload.action === "deleted") {
      this.chat.processMessageDeleted(
        {
          adapter: this,
          threadId,
          channelId: this.channelIdFromThreadId(threadId),
          messageId: String(comment.id),
          raw: payload,
          ...(typeof comment.body === "string" &&
            comment.user?.id != null && { previousMessage: parse(comment) }),
        },
        options
      );
      return;
    }

    const message = parse(comment);
    if (payload.action === "edited") {
      const from = payload.changes?.body?.from;
      this.chat.processMessageUpdated(
        {
          adapter: this,
          threadId,
          message,
          ...(typeof from === "string" && {
            // GitHub supplies the previous body but no prior edit timestamp.
            previousMessage: parse({
              ...comment,
              body: from,
              updated_at: comment.created_at,
            }),
          }),
        },
        options
      );
      return;
    }
    this.chat.processMessage(this, threadId, message, options);
  }

  private parseCommentBody(body: string) {
    const { formatted, text } = this.formatConverter.parseIncoming(body);
    return {
      formatted,
      text,
      isMention: markdownMentionsUser(formatted, this.userName, this.botUserId),
    };
  }

  private parseIssue(
    issue: GitHubIssue,
    repository: GitHubRepository
  ): Message<GitHubRawMessage> {
    const threadId = this.encodeThreadId({
      owner: repository.owner.login,
      repo: repository.name,
      prNumber: issue.number,
      type: "issue",
    });
    const body = issue.body ? `${issue.title}\n\n${issue.body}` : issue.title;
    // Keep the public comment shape used by PR roots, but don't treat an
    // issue's numeric ID as a comment ID. The two namespaces can overlap.
    return new Message({
      id: threadId,
      threadId,
      ...this.parseCommentBody(body),
      raw: {
        type: "issue_comment",
        threadType: "issue",
        issue,
        comment: {
          id: issue.id,
          body,
          user: issue.user,
          html_url: issue.html_url,
          created_at: issue.created_at,
          updated_at: issue.updated_at,
        },
        repository,
        prNumber: issue.number,
      },
      author: this.parseAuthor(issue.user),
      metadata: { dateSent: new Date(issue.created_at), edited: false },
      attachments: [],
    });
  }

  /**
   * Parse an issue comment into a normalized Message.
   */
  protected parseIssueComment(
    comment: GitHubIssueComment,
    repository: { owner: GitHubUser; name: string },
    prNumber: number,
    threadId: string,
    threadType: "pr" | "issue" = "pr"
  ): Message<GitHubRawMessage> {
    const author = this.parseAuthor(comment.user);

    return new Message({
      id: comment.id.toString(),
      threadId,
      ...this.parseCommentBody(comment.body),
      raw: {
        type: "issue_comment",
        comment,
        repository: {
          id: 0, // Not needed for raw storage
          name: repository.name,
          full_name: `${repository.owner.login}/${repository.name}`,
          owner: repository.owner,
        },
        prNumber,
        threadType,
      },
      author,
      metadata: {
        dateSent: new Date(comment.created_at),
        edited: comment.created_at !== comment.updated_at,
        editedAt:
          comment.created_at !== comment.updated_at
            ? new Date(comment.updated_at)
            : undefined,
      },
      attachments: [],
    });
  }

  /**
   * Parse a review comment into a normalized Message.
   */
  protected parseReviewComment(
    comment: GitHubReviewComment,
    repository: { owner: GitHubUser; name: string },
    prNumber: number,
    threadId: string
  ): Message<GitHubRawMessage> {
    const author = this.parseAuthor(comment.user);

    return new Message({
      id: comment.id.toString(),
      threadId,
      ...this.parseCommentBody(comment.body),
      raw: {
        type: "review_comment",
        comment,
        repository: {
          id: 0,
          name: repository.name,
          full_name: `${repository.owner.login}/${repository.name}`,
          owner: repository.owner,
        },
        prNumber,
      },
      author,
      metadata: {
        dateSent: new Date(comment.created_at),
        edited: comment.created_at !== comment.updated_at,
        editedAt:
          comment.created_at !== comment.updated_at
            ? new Date(comment.updated_at)
            : undefined,
      },
      attachments: [],
    });
  }

  /**
   * Parse a GitHub user into an Author.
   */
  protected parseAuthor(user: GitHubUser): Author {
    return {
      userId: user.id.toString(),
      userName: user.login,
      fullName: user.login, // GitHub doesn't always expose real names
      isBot: user.type === "Bot",
      isMe: user.id === this._botUserId,
    };
  }

  /**
   * Get the Octokit client for a specific thread.
   * In multi-tenant mode, looks up the installation ID from state.
   */
  protected async getOctokitForThread(
    owner: string,
    repo: string
  ): Promise<Octokit> {
    const installationId = await this.getStoredInstallationId(owner, repo);
    return this.getOctokit(installationId);
  }

  private async artifactContext(threadId: string) {
    const { owner, repo, prNumber, type } = this.decodeThreadId(threadId);
    if (type !== "pr" || !Number.isSafeInteger(prNumber) || prNumber < 1) {
      throw new ValidationError(
        "github",
        "Artifacts require a pull request thread"
      );
    }
    const pull = {
      owner,
      repo,
      pull_number: prNumber,
    } satisfies PullRequestParams;
    return {
      octokit: await this.getOctokitForThread(owner, repo),
      params: { ...pull, headers: { "x-github-api-version": "2026-03-10" } },
    };
  }

  /** Create or replace the caller's named report on the parent pull request. */
  async publishArtifact(
    threadId: string,
    input: GitHubArtifactInput
  ): Promise<GitHubArtifact> {
    const { markdown, html, name, commitSha } = input;
    const body = markdown ?? html;
    if (
      typeof body !== "string" ||
      (markdown !== undefined && html !== undefined)
    ) {
      throw new ValidationError(
        "github",
        "Provide exactly one of markdown or html"
      );
    }
    const identifier = artifactName(name);
    const { octokit, params } = await this.artifactContext(threadId);
    const { data } = await octokit.request<GitHubArtifact>({
      ...params,
      method: "PUT",
      url: ARTIFACT_URL,
      identifier,
      body,
      type: html === undefined ? "generic" : "embedded_html",
      commit_oid: commitSha,
    });
    return data;
  }

  /** List all pages for the current head, a specific commit, or "all". */
  async listArtifacts(
    threadId: string,
    options: { commitSha?: string } = {}
  ): Promise<GitHubArtifact[]> {
    const { octokit, params } = await this.artifactContext(threadId);
    return await octokit.paginate<GitHubArtifact>({
      ...params,
      method: "GET",
      url: ARTIFACTS_URL,
      commit_oid: options.commitSha,
      per_page: 100,
    });
  }

  /** Read an artifact by its PR-local number, not its global ID. */
  async getArtifact(threadId: string, number: number): Promise<GitHubArtifact> {
    const identifier = artifactNumber(number);
    const { octokit, params } = await this.artifactContext(threadId);
    const { data } = await octokit.request<{ artifact: GitHubArtifact }>({
      ...params,
      method: "GET",
      url: ARTIFACT_URL,
      identifier,
      per_page: 1,
    });
    return data.artifact;
  }

  /** Delete the caller's artifact by name or any writable artifact by number. */
  async deleteArtifact(
    threadId: string,
    nameOrNumber: string | number
  ): Promise<void> {
    const identifier =
      typeof nameOrNumber === "number"
        ? artifactNumber(nameOrNumber)
        : artifactName(nameOrNumber);
    const { octokit, params } = await this.artifactContext(threadId);
    await octokit.request<void>({
      ...params,
      method: "DELETE",
      url: ARTIFACT_URL,
      identifier,
    });
  }

  /**
   * Post a message to a thread.
   */
  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<GitHubRawMessage>> {
    const { owner, repo, prNumber, type, reviewCommentId } =
      this.decodeThreadId(threadId);

    const octokit = await this.getOctokitForThread(owner, repo);

    const body = renderGitHubComment(message, this.formatConverter);

    if (reviewCommentId) {
      // Review comment thread - reply with in_reply_to
      const { data: comment } = await octokit.pulls.createReplyForReviewComment(
        {
          owner,
          repo,
          pull_number: prNumber,
          comment_id: reviewCommentId,
          body,
        }
      );

      this.captureBotUserId(comment.user);

      return {
        id: comment.id.toString(),
        threadId,
        raw: {
          type: "review_comment",
          comment: comment as GitHubReviewComment,
          repository: {
            id: 0,
            name: repo,
            full_name: `${owner}/${repo}`,
            owner: { id: 0, login: owner, type: "User" },
          },
          prNumber,
        },
      };
    }
    // PR-level or issue-level thread - issue comment
    const { data: comment } = await octokit.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    });

    this.captureBotUserId(comment.user);

    return {
      id: comment.id.toString(),
      threadId,
      raw: {
        type: "issue_comment",
        comment: comment as GitHubIssueComment,
        repository: {
          id: 0,
          name: repo,
          full_name: `${owner}/${repo}`,
          owner: { id: 0, login: owner, type: "User" },
        },
        prNumber,
        threadType: type ?? "pr",
      },
    };
  }

  /**
   * Edit an existing message.
   */
  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<GitHubRawMessage>> {
    const { owner, repo, prNumber, type, reviewCommentId } =
      this.decodeThreadId(threadId);
    const commentId = parseCommentId(messageId);

    const octokit = await this.getOctokitForThread(owner, repo);

    const body = renderGitHubComment(message, this.formatConverter);

    if (reviewCommentId) {
      // Review comment
      const { data: comment } = await octokit.pulls.updateReviewComment({
        owner,
        repo,
        comment_id: commentId,
        body,
      });

      return {
        id: comment.id.toString(),
        threadId,
        raw: {
          type: "review_comment",
          comment: comment as GitHubReviewComment,
          repository: {
            id: 0,
            name: repo,
            full_name: `${owner}/${repo}`,
            owner: { id: 0, login: owner, type: "User" },
          },
          prNumber,
        },
      };
    }
    // Issue comment
    const { data: comment } = await octokit.issues.updateComment({
      owner,
      repo,
      comment_id: commentId,
      body,
    });

    return {
      id: comment.id.toString(),
      threadId,
      raw: {
        type: "issue_comment",
        comment: comment as GitHubIssueComment,
        repository: {
          id: 0,
          name: repo,
          full_name: `${owner}/${repo}`,
          owner: { id: 0, login: owner, type: "User" },
        },
        prNumber,
        threadType: type ?? "pr",
      },
    };
  }

  /**
   * Stream a message by accumulating text and posting once.
   *
   * The default fallback posts a placeholder then edits it every 500ms.
   * GitHub rejects these edits with 422 because `body` is empty before
   * the first token arrives, and rapid edits risk secondary rate limits.
   */
  async stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    _options?: StreamOptions
  ): Promise<RawMessage<GitHubRawMessage>> {
    const text = await collectStreamText(textStream);
    return this.postMessage(threadId, { markdown: text });
  }

  /**
   * Delete a message.
   */
  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const { owner, repo, reviewCommentId } = this.decodeThreadId(threadId);
    const commentId = parseCommentId(messageId);

    const octokit = await this.getOctokitForThread(owner, repo);

    if (reviewCommentId) {
      await octokit.pulls.deleteReviewComment({
        owner,
        repo,
        comment_id: commentId,
      });
    } else {
      await octokit.issues.deleteComment({
        owner,
        repo,
        comment_id: commentId,
      });
    }
  }

  /**
   * Add a reaction to a message.
   */
  async addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    const { owner, repo, type, prNumber, reviewCommentId } =
      this.decodeThreadId(threadId);
    const octokit = await this.getOctokitForThread(owner, repo);
    const content = this.emojiToGitHubReaction(emoji);
    if (type === "issue" && messageId === threadId) {
      await octokit.reactions.createForIssue({
        owner,
        repo,
        issue_number: prNumber,
        content,
      });
      return;
    }
    const commentId = parseCommentId(messageId);
    if (reviewCommentId) {
      await octokit.reactions.createForPullRequestReviewComment({
        owner,
        repo,
        comment_id: commentId,
        content,
      });
    } else {
      await octokit.reactions.createForIssueComment({
        owner,
        repo,
        comment_id: commentId,
        content,
      });
    }
  }

  /**
   * Remove a reaction from a message.
   */
  async removeReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    const { owner, repo, type, prNumber, reviewCommentId } =
      this.decodeThreadId(threadId);
    const content = this.emojiToGitHubReaction(emoji);

    const octokit = await this.getOctokitForThread(owner, repo);

    if (this._botUserId === null) {
      await this.detectBotUserId(octokit);
    }

    if (type === "issue" && messageId === threadId) {
      const params = { owner, repo, issue_number: prNumber };
      for await (const { data } of octokit.paginate.iterator(
        octokit.reactions.listForIssue,
        params
      )) {
        const reaction = data.find(
          (r) => r.content === content && r.user?.id === this._botUserId
        );
        if (reaction) {
          await octokit.reactions.deleteForIssue({
            ...params,
            reaction_id: reaction.id,
          });
          return;
        }
      }
      return;
    }

    const params = { owner, repo, comment_id: parseCommentId(messageId) };
    const list = reviewCommentId
      ? octokit.reactions.listForPullRequestReviewComment
      : octokit.reactions.listForIssueComment;
    for await (const { data } of octokit.paginate.iterator(list, params)) {
      const reaction = data.find(
        (r) => r.content === content && r.user?.id === this._botUserId
      );
      if (reaction) {
        const remove = reviewCommentId
          ? octokit.reactions.deleteForPullRequestComment
          : octokit.reactions.deleteForIssueComment;
        await remove({ ...params, reaction_id: reaction.id });
        return;
      }
    }
  }

  /**
   * Convert SDK emoji to GitHub reaction content.
   */
  protected emojiToGitHubReaction(
    emoji: EmojiValue | string
  ): GitHubReactionContent {
    const emojiName = typeof emoji === "string" ? emoji : emoji.name;

    const mapping: Record<string, GitHubReactionContent> = {
      "👍": "+1",
      "👎": "-1",
      "😄": "laugh",
      "😆": "laugh",
      "😂": "laugh",
      "🎉": "hooray",
      "😕": "confused",
      "❤": "heart",
      "🚀": "rocket",
      "👀": "eyes",
      thumbs_up: "+1",
      "+1": "+1",
      thumbs_down: "-1",
      "-1": "-1",
      laugh: "laugh",
      smile: "laugh",
      confused: "confused",
      thinking: "confused",
      heart: "heart",
      love_eyes: "heart",
      hooray: "hooray",
      party: "hooray",
      confetti: "hooray",
      rocket: "rocket",
      eyes: "eyes",
    };

    // GitHub has one reaction per emoji, regardless of presentation or skin tone.
    const key = UNICODE_REACTION.exec(emojiName)?.[1] ?? emojiName;
    return Object.hasOwn(mapping, key) ? mapping[key] : "+1";
  }

  /**
   * Show typing indicator (no-op for GitHub).
   */
  async startTyping(_threadId: string, _status?: string): Promise<void> {
    // GitHub doesn't support typing indicators
  }

  /** Fetch an issue root by thread ID or a comment by numeric GitHub ID. */
  async fetchMessage(
    threadId: string,
    messageId: string
  ): Promise<Message<GitHubRawMessage> | null> {
    const { owner, repo, prNumber, type, reviewCommentId } =
      this.decodeThreadId(threadId);
    const isIssueRoot = type === "issue" && messageId === threadId;
    const commentId = Number(messageId);
    if (
      !(
        isIssueRoot ||
        (COMMENT_ID_PATTERN.test(messageId) && Number.isSafeInteger(commentId))
      )
    ) {
      return null;
    }
    const octokit = await this.getOctokitForThread(owner, repo);
    const repository = {
      owner: { id: 0, login: owner, type: "User" as const },
      name: repo,
    };

    try {
      if (isIssueRoot) {
        const { data: issue } = await octokit.issues.get({
          owner,
          repo,
          issue_number: prNumber,
        });
        // GitHub also returns pull requests from the issues endpoint.
        if (issue.pull_request || !issue.user || issue.number !== prNumber) {
          return null;
        }
        return this.parseIssue(
          {
            ...issue,
            body: issue.body ?? null,
            user: issue.user as GitHubUser,
          },
          { ...repository, id: 0, full_name: `${owner}/${repo}` }
        );
      }
      // GitHub looks up comments by repository, not by thread.
      const params = { owner, repo, comment_id: commentId };
      if (reviewCommentId !== undefined) {
        const { data: comment } = await octokit.pulls.getReviewComment(params);
        if (
          !comment.pull_request_url.endsWith(`/pulls/${prNumber}`) ||
          (comment.in_reply_to_id ?? comment.id) !== reviewCommentId
        ) {
          return null;
        }
        return this.parseReviewComment(
          comment as GitHubReviewComment,
          repository,
          prNumber,
          threadId
        );
      }

      const { data: comment } = await octokit.issues.getComment(params);
      if (!comment.issue_url.endsWith(`/issues/${prNumber}`)) {
        return null;
      }
      return this.parseIssueComment(
        comment as GitHubIssueComment,
        repository,
        prNumber,
        threadId,
        type
      );
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        error.status === 404
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Fetch messages from a thread.
   */
  async fetchMessages(
    threadId: string,
    options?: FetchOptions
  ): Promise<FetchResult<GitHubRawMessage>> {
    const { owner, repo, prNumber, type, reviewCommentId } =
      this.decodeThreadId(threadId);
    const limit = options?.limit ?? 100;
    const direction = options?.direction ?? "backward";
    const bounded = options?.singleNativePage && direction === "backward";

    const octokit = await this.getOctokitForThread(owner, repo);

    let messages: Message<GitHubRawMessage>[];

    if (reviewCommentId) {
      // Fetch review comments for the PR and filter by thread
      const { data: allComments, headers } =
        await octokit.pulls.listReviewComments({
          owner,
          repo,
          pull_number: prNumber,
          per_page: 100, // Fetch more to filter
        });
      if (bounded && headers.link?.includes('rel="next"')) {
        return { messages: [] };
      }

      // Filter to comments in this thread (same in_reply_to_id or the root itself)
      const threadComments = allComments.filter(
        (c) => c.id === reviewCommentId || c.in_reply_to_id === reviewCommentId
      );

      messages = threadComments.map((comment) =>
        this.parseReviewComment(
          comment as GitHubReviewComment,
          {
            owner: { id: 0, login: owner, type: "User", avatar_url: "" },
            name: repo,
          },
          prNumber,
          threadId
        )
      );
    } else {
      // GitHub lists the oldest comments first. For a bounded history
      // window, slice the end of one complete page, not the first `limit`.
      const { data: comments, headers } = await octokit.issues.listComments({
        owner,
        repo,
        issue_number: prNumber,
        per_page: bounded ? 100 : limit,
      });
      if (bounded && headers.link?.includes('rel="next"')) {
        return { messages: [] };
      }

      messages = comments.map((comment) =>
        this.parseIssueComment(
          comment as GitHubIssueComment,
          {
            owner: { id: 0, login: owner, type: "User", avatar_url: "" },
            name: repo,
          },
          prNumber,
          threadId,
          type ?? "pr"
        )
      );
    }

    // Sort chronologically (oldest first)
    messages.sort(
      (a, b) => a.metadata.dateSent.getTime() - b.metadata.dateSent.getTime()
    );

    // For backward direction, take the last N messages
    if (direction === "backward" && messages.length > limit) {
      messages = messages.slice(-limit);
    } else if (direction === "forward" && messages.length > limit) {
      messages = messages.slice(0, limit);
    }

    return {
      messages,
      nextCursor: undefined, // Simplified pagination for now
    };
  }

  /**
   * Fetch thread metadata.
   */
  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { owner, repo, prNumber, type, reviewCommentId } =
      this.decodeThreadId(threadId);

    const octokit = await this.getOctokitForThread(owner, repo);

    if (type === "issue") {
      const { data: issue } = await octokit.issues.get({
        owner,
        repo,
        issue_number: prNumber,
      });

      return {
        id: threadId,
        channelId: this.channelIdFromThreadId(threadId),
        channelName: `${repo} #${prNumber}`,
        isDM: false,
        metadata: {
          owner,
          repo,
          issueNumber: prNumber,
          issueTitle: issue.title,
          issueState: issue.state,
          type: "issue",
        },
      };
    }

    const { data: pr } = await octokit.pulls.get({
      owner,
      repo,
      pull_number: prNumber,
    });

    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      channelName: `${repo} #${prNumber}`,
      isDM: false,
      metadata: {
        owner,
        repo,
        prNumber,
        prTitle: pr.title,
        prState: pr.state,
        prDraft: pr.draft,
        prMerged: pr.merged,
        prBaseRef: pr.base.ref,
        prHeadRef: pr.head.ref,
        prUrl: pr.html_url,
        reviewCommentId,
      },
    };
  }

  /**
   * Encode platform data into a thread ID string.
   *
   * Thread ID formats:
   * - PR-level: `github:{owner}/{repo}:{prNumber}`
   * - Issue-level: `github:{owner}/{repo}:issue:{issueNumber}`
   * - Review comment: `github:{owner}/{repo}:{prNumber}:rc:{reviewCommentId}`
   */
  encodeThreadId(platformData: GitHubThreadId): string {
    const { owner, repo, prNumber, type, reviewCommentId } = platformData;

    if (type === "issue" && reviewCommentId) {
      throw new ValidationError(
        "github",
        "Review comments are not supported on issue threads"
      );
    }

    if (type === "issue") {
      return `github:${owner}/${repo}:issue:${prNumber}`;
    }
    if (reviewCommentId) {
      return `github:${owner}/${repo}:${prNumber}:rc:${reviewCommentId}`;
    }
    return `github:${owner}/${repo}:${prNumber}`;
  }

  /**
   * Decode thread ID string back to platform data.
   */
  decodeThreadId(threadId: string): GitHubThreadId {
    if (!threadId.startsWith("github:")) {
      throw new ValidationError(
        "github",
        `Invalid GitHub thread ID: ${threadId}`
      );
    }

    const withoutPrefix = threadId.slice(7); // Remove "github:"

    // Check for review comment thread format
    const rcMatch = withoutPrefix.match(REVIEW_COMMENT_THREAD_PATTERN);
    if (rcMatch) {
      return {
        owner: rcMatch[1],
        repo: rcMatch[2],
        prNumber: Number.parseInt(rcMatch[3], 10),
        type: "pr",
        reviewCommentId: Number.parseInt(rcMatch[4], 10),
      };
    }

    // Issue-level thread format
    const issueMatch = withoutPrefix.match(ISSUE_THREAD_PATTERN);
    if (issueMatch) {
      return {
        owner: issueMatch[1],
        repo: issueMatch[2],
        prNumber: Number.parseInt(issueMatch[3], 10),
        type: "issue",
      };
    }

    // PR-level thread format
    const prMatch = withoutPrefix.match(PR_THREAD_PATTERN);
    if (prMatch) {
      return {
        owner: prMatch[1],
        repo: prMatch[2],
        prNumber: Number.parseInt(prMatch[3], 10),
        type: "pr",
      };
    }

    throw new ValidationError(
      "github",
      `Invalid GitHub thread ID format: ${threadId}`
    );
  }

  /**
   * Derive channel ID from a GitHub thread ID.
   * github:{owner}/{repo}:{prNumber}... -> github:{owner}/{repo}
   */
  channelIdFromThreadId(threadId: string): string {
    const { owner, repo } = this.decodeThreadId(threadId);
    return `github:${owner}/${repo}`;
  }

  /**
   * List threads (PRs) in a GitHub repository.
   * Each open PR is treated as a thread.
   * Note: Issue threads are not listed here — they are created reactively via webhooks.
   */
  async listThreads(
    channelId: string,
    options: ListThreadsOptions = {}
  ): Promise<ListThreadsResult<GitHubRawMessage>> {
    // Channel ID format: "github:{owner}/{repo}"
    const withoutPrefix = channelId.slice(7); // Remove "github:"
    const slashIndex = withoutPrefix.indexOf("/");
    if (slashIndex === -1) {
      throw new ValidationError(
        "github",
        `Invalid GitHub channel ID: ${channelId}`
      );
    }
    const owner = withoutPrefix.slice(0, slashIndex);
    const repo = withoutPrefix.slice(slashIndex + 1);

    const octokit = await this.getOctokitForThread(owner, repo);
    const limit = options.limit || 30;

    this.logger.debug("GitHub API: pulls.list", { owner, repo, limit });

    const { data: pulls } = await octokit.pulls.list({
      owner,
      repo,
      state: "open",
      sort: "updated",
      direction: "desc",
      per_page: limit,
      page: options.cursor ? Number.parseInt(options.cursor, 10) : 1,
    });

    const threads: ListThreadsResult<GitHubRawMessage>["threads"] = pulls.map(
      (pr) => {
        const threadId = this.encodeThreadId({
          owner,
          repo,
          prNumber: pr.number,
        });

        const rootMessage = new Message<GitHubRawMessage>({
          id: pr.number.toString(),
          threadId,
          text: pr.title,
          formatted: this.formatConverter.parseIncoming(pr.title).formatted,
          raw: {
            type: "issue_comment",
            comment: {
              id: pr.number,
              body: pr.body || pr.title,
              user: pr.user as GitHubUser,
              created_at: pr.created_at,
              updated_at: pr.updated_at,
              html_url: pr.html_url,
            } as GitHubIssueComment,
            repository: {
              id: 0,
              name: repo,
              full_name: `${owner}/${repo}`,
              owner: { id: 0, login: owner, type: "User" },
            },
            prNumber: pr.number,
            threadType: "pr",
          },
          author: this.parseAuthor(pr.user as GitHubUser),
          metadata: {
            dateSent: new Date(pr.created_at),
            edited: pr.created_at !== pr.updated_at,
          },
          attachments: [],
          links: [],
        });

        return {
          id: threadId,
          rootMessage,
          lastReplyAt: new Date(pr.updated_at),
        };
      }
    );

    // Simple page-based cursor
    const currentPage = options.cursor
      ? Number.parseInt(options.cursor, 10)
      : 1;
    const nextCursor =
      pulls.length === limit ? String(currentPage + 1) : undefined;

    return { threads, nextCursor };
  }

  /**
   * Fetch GitHub repository info as channel metadata.
   */
  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    // Channel ID format: "github:{owner}/{repo}"
    const withoutPrefix = channelId.slice(7);
    const slashIndex = withoutPrefix.indexOf("/");
    if (slashIndex === -1) {
      throw new ValidationError(
        "github",
        `Invalid GitHub channel ID: ${channelId}`
      );
    }
    const owner = withoutPrefix.slice(0, slashIndex);
    const repo = withoutPrefix.slice(slashIndex + 1);

    const octokit = await this.getOctokitForThread(owner, repo);

    this.logger.debug("GitHub API: repos.get", { owner, repo });

    const { data: repoData } = await octokit.repos.get({ owner, repo });

    return {
      id: channelId,
      name: repoData.full_name,
      isDM: false,
      metadata: {
        owner,
        repo,
        description: repoData.description,
        visibility: repoData.visibility,
        defaultBranch: repoData.default_branch,
        openIssuesCount: repoData.open_issues_count,
      },
    };
  }

  /**
   * Parse a raw message into normalized format.
   */
  parseMessage(raw: GitHubRawMessage): Message<GitHubRawMessage> {
    if (raw.type === "issue_comment") {
      if (raw.issue) {
        return this.parseIssue(raw.issue, raw.repository);
      }
      const threadType = raw.threadType ?? "pr";
      const threadId = this.encodeThreadId({
        owner: raw.repository.owner.login,
        repo: raw.repository.name,
        prNumber: raw.prNumber,
        type: threadType,
      });
      return this.parseIssueComment(
        raw.comment,
        { owner: raw.repository.owner, name: raw.repository.name },
        raw.prNumber,
        threadId,
        threadType
      );
    }
    const rootCommentId = raw.comment.in_reply_to_id ?? raw.comment.id;
    const threadId = this.encodeThreadId({
      owner: raw.repository.owner.login,
      repo: raw.repository.name,
      prNumber: raw.prNumber,
      reviewCommentId: rootCommentId,
    });
    return this.parseReviewComment(
      raw.comment,
      { owner: raw.repository.owner, name: raw.repository.name },
      raw.prNumber,
      threadId
    );
  }

  /**
   * Render formatted content to GitHub markdown.
   */
  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  async fetchSubject(raw: GitHubRawMessage): Promise<MessageSubject | null> {
    const githubRaw = raw;
    const { repository, prNumber } = githubRaw;
    const [owner, repo] = repository.full_name.split("/");
    const isIssue =
      githubRaw.type === "issue_comment" && githubRaw.threadType === "issue";

    try {
      const octokit = await this.getOctokitForThread(owner, repo);

      if (isIssue) {
        const { data } = await octokit.rest.issues.get({
          owner,
          repo,
          issue_number: prNumber,
        });
        return {
          type: "issue",
          id: String(data.number),
          title: data.title,
          description: data.body ?? undefined,
          status: data.state,
          url: data.html_url,
          author: data.user
            ? { id: String(data.user.id), name: data.user.login }
            : undefined,
          assignee: data.assignees?.[0]
            ? {
                id: String(data.assignees[0].id),
                name: data.assignees[0].login,
              }
            : undefined,
          labels: data.labels
            ?.map((l) => (typeof l === "string" ? l : (l.name ?? "")))
            .filter(Boolean),
          raw: data,
        };
      }

      const { data } = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: prNumber,
      });
      return {
        type: "pull_request",
        id: String(data.number),
        title: data.title,
        description: data.body ?? undefined,
        status: data.state,
        url: data.html_url,
        author: data.user
          ? { id: String(data.user.id), name: data.user.login }
          : undefined,
        assignee: data.assignees?.[0]
          ? {
              id: String(data.assignees[0].id),
              name: data.assignees[0].login,
            }
          : undefined,
        labels: data.labels?.map((l) => l.name ?? "").filter(Boolean),
        raw: data,
      };
    } catch (error) {
      this.logger.debug("Failed to fetch subject", {
        owner,
        repo,
        number: prNumber,
        error,
      });
      return null;
    }
  }
}

/**
 * Create a new GitHub adapter instance.
 *
 * @example
 * ```typescript
 * const chat = new Chat({
 *   adapters: {
 *     github: createGitHubAdapter({
 *       token: process.env.GITHUB_TOKEN!,
 *       webhookSecret: process.env.GITHUB_WEBHOOK_SECRET!,
 *       userName: "my-bot",
 *       logger: console,
 *     }),
 *   },
 * });
 * ```
 */
export function createGitHubAdapter(
  config?: GitHubAdapterConfig
): GitHubAdapter {
  return new GitHubAdapter(config);
}
