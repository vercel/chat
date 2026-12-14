import type { Lock, Logger, QueueEntry, StateAdapter } from "chat";
import { ConsoleLogger } from "chat";
import Redis from "ioredis";

export interface IoRedisStateAdapterUrlOptions {
  /** Key prefix for all Redis keys (default: "chat-sdk") */
  keyPrefix?: string;
  /** Logger instance for error reporting (default: console logger) */
  logger?: Logger;
  /** Redis connection URL (e.g., redis://localhost:6379) */
  url: string;
}

export interface IoRedisStateAdapterClientOptions {
  /** Existing ioredis client instance */
  client: Redis;
  /** Key prefix for all Redis keys (default: "chat-sdk") */
  keyPrefix?: string;
  /** Logger instance for error reporting (default: console logger) */
  logger?: Logger;
}

export type IoRedisStateAdapterOptions =
  | IoRedisStateAdapterUrlOptions
  | IoRedisStateAdapterClientOptions;

/**
 * @deprecated Use `IoRedisStateAdapterClientOptions`. Renamed for consistency
 * with the rest of the state adapter packages.
 */
export type IoRedisStateClientOptions = IoRedisStateAdapterClientOptions;

/**
 * Redis state adapter using ioredis for production use.
 *
 * Provides persistent subscriptions and distributed locking
 * across multiple server instances.
 *
 * @example
 * ```typescript
 * // With URL
 * const state = createIoRedisState({ url: process.env.REDIS_URL });
 *
 * // With existing client
 * const client = new Redis(process.env.REDIS_URL);
 * const state = createIoRedisState({ client });
 * ```
 */
export class IoRedisStateAdapter implements StateAdapter {
  private readonly client: Redis;
  private readonly keyPrefix: string;
  private readonly logger: Logger;
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private readonly ownsClient: boolean;

  constructor(options: IoRedisStateAdapterOptions) {
    if ("client" in options) {
      this.client = options.client;
      this.ownsClient = false;
    } else {
      this.client = new Redis(options.url);
      this.ownsClient = true;
    }
    this.keyPrefix = options.keyPrefix || "chat-sdk";
    this.logger = options.logger ?? new ConsoleLogger("info").child("ioredis");

    // Handle connection errors
    this.client.on("error", (err) => {
      this.logger.error("ioredis client error", { error: err });
    });
  }

  private key(type: "sub" | "lock" | "cache" | "queue", id: string): string {
    return `${this.keyPrefix}:${type}:${id}`;
  }

  private subscriptionsSetKey(): string {
    return `${this.keyPrefix}:subscriptions`;
  }

  async connect(): Promise<void> {
    // ioredis auto-connects, but we track state for consistency
    if (this.connected) {
      return;
    }

    // Reuse existing connection attempt to avoid race conditions
    if (!this.connectPromise) {
      this.connectPromise = new Promise<void>((resolve, reject) => {
        if (this.client.status === "ready") {
          this.connected = true;
          resolve();
          return;
        }

        this.client.once("ready", () => {
          this.connected = true;
          resolve();
        });

        this.client.once("error", (err) => {
          reject(err);
        });
      });
    }

    await this.connectPromise;
  }

  async disconnect(): Promise<void> {
    if (this.connected && this.ownsClient) {
      await this.client.quit();
      this.connected = false;
      this.connectPromise = null;
    }
  }

  async subscribe(threadId: string): Promise<void> {
    this.ensureConnected();
    await this.client.sadd(this.subscriptionsSetKey(), threadId);
  }

  async unsubscribe(threadId: string): Promise<void> {
    this.ensureConnected();
    await this.client.srem(this.subscriptionsSetKey(), threadId);
  }

  async isSubscribed(threadId: string): Promise<boolean> {
    this.ensureConnected();
    const result = await this.client.sismember(
      this.subscriptionsSetKey(),
      threadId
    );
    return result === 1;
  }

  async acquireLock(threadId: string, ttlMs: number): Promise<Lock | null> {
    this.ensureConnected();

    const token = generateToken();
    const lockKey = this.key("lock", threadId);

    // Use SET NX PX for atomic lock acquisition
    const acquired = await this.client.set(lockKey, token, "PX", ttlMs, "NX");

    if (acquired === "OK") {
      return {
        threadId,
        token,
        expiresAt: Date.now() + ttlMs,
      };
    }

    return null;
  }

  async forceReleaseLock(threadId: string): Promise<void> {
    this.ensureConnected();
    const lockKey = this.key("lock", threadId);
    await this.client.del(lockKey);
  }

  async releaseLock(lock: Lock): Promise<void> {
    this.ensureConnected();

    const lockKey = this.key("lock", lock.threadId);

    // Use Lua script for atomic check-and-delete
    const script = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `;

    await this.client.eval(script, 1, lockKey, lock.token);
  }

  async extendLock(lock: Lock, ttlMs: number): Promise<boolean> {
    this.ensureConnected();

    const lockKey = this.key("lock", lock.threadId);

    // Use Lua script for atomic check-and-extend
    const script = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("pexpire", KEYS[1], ARGV[2])
      else
        return 0
      end
    `;

    const result = await this.client.eval(
      script,
      1,
      lockKey,
      lock.token,
      ttlMs.toString()
    );

    return result === 1;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    this.ensureConnected();

    const cacheKey = this.key("cache", key);
    const value = await this.client.get(cacheKey);

    if (value === null) {
      return null;
    }

    try {
      return JSON.parse(value) as T;
    } catch {
      // If parsing fails, return as string
      return value as unknown as T;
    }
  }

  async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    this.ensureConnected();

    const cacheKey = this.key("cache", key);
    const serialized = JSON.stringify(value);

    if (ttlMs) {
      await this.client.set(cacheKey, serialized, "PX", ttlMs);
    } else {
      await this.client.set(cacheKey, serialized);
    }
  }

  async setIfNotExists(
    key: string,
    value: unknown,
    ttlMs?: number
  ): Promise<boolean> {
    this.ensureConnected();

    const cacheKey = this.key("cache", key);
    const serialized = JSON.stringify(value);

    const result = ttlMs
      ? await this.client.set(cacheKey, serialized, "PX", ttlMs, "NX")
      : await this.client.set(cacheKey, serialized, "NX");

    return result === "OK";
  }

  async setMax(key: string, value: number, ttlMs?: number): Promise<void> {
    this.ensureConnected();
    if (!Number.isFinite(value)) {
      throw new Error("setMax requires a finite number");
    }

    const cacheKey = this.key("cache", key);
    const serialized = JSON.stringify(value);
    const ttl = ttlMs ? Math.ceil(ttlMs) : 0;

    // Atomic conditional max update via Lua
    const script = `
      local current = redis.call("get", KEYS[1])
      local next_val = tonumber(ARGV[1])
      if current ~= false then
        local cur_val = tonumber(current)
        if cur_val ~= nil and cur_val >= next_val then
          return 0
        end
      end
      local ttl = tonumber(ARGV[2])
      if ttl > 0 then
        redis.call("set", KEYS[1], ARGV[1], "PX", ttl)
      else
        redis.call("set", KEYS[1], ARGV[1])
      end
      return 1
    `;

    await this.client.eval(script, 1, cacheKey, serialized, ttl.toString());
  }

  async delete(key: string): Promise<void> {
    this.ensureConnected();

    const cacheKey = this.key("cache", key);
    await this.client.del(cacheKey);
  }

  async appendToList(
    key: string,
    value: unknown,
    options?: { maxLength?: number; ttlMs?: number }
  ): Promise<void> {
    this.ensureConnected();

    const listKey = `${this.keyPrefix}:list:${key}`;
    const serialized = JSON.stringify(value);
    const maxLength = options?.maxLength ?? 0;
    const ttlMs = options?.ttlMs ?? 0;

    // Atomic RPUSH + LTRIM + PEXPIRE via Lua
    const script = `
      redis.call("rpush", KEYS[1], ARGV[1])
      if tonumber(ARGV[2]) > 0 then
        redis.call("ltrim", KEYS[1], -tonumber(ARGV[2]), -1)
      end
      if tonumber(ARGV[3]) > 0 then
        redis.call("pexpire", KEYS[1], tonumber(ARGV[3]))
      end
      return 1
    `;

    await this.client.eval(
      script,
      1,
      listKey,
      serialized,
      maxLength.toString(),
      ttlMs.toString()
    );
  }

  async enqueue(
    threadId: string,
    entry: QueueEntry,
    maxSize: number
  ): Promise<number> {
    this.ensureConnected();

    const queueKey = this.key("queue", threadId);
    const serialized = JSON.stringify(entry);

    const ttlMs = Math.max(entry.expiresAt - Date.now(), 60_000);

    // Atomic RPUSH + LTRIM + PEXPIRE via Lua
    const script = `
      redis.call("rpush", KEYS[1], ARGV[1])
      if tonumber(ARGV[2]) > 0 then
        redis.call("ltrim", KEYS[1], -tonumber(ARGV[2]), -1)
      end
      redis.call("pexpire", KEYS[1], ARGV[3])
      return redis.call("llen", KEYS[1])
    `;

    const result = await this.client.eval(
      script,
      1,
      queueKey,
      serialized,
      maxSize.toString(),
      ttlMs.toString()
    );

    return result as number;
  }

  async dequeue(threadId: string): Promise<QueueEntry | null> {
    this.ensureConnected();

    const queueKey = this.key("queue", threadId);
    const value = await this.client.lpop(queueKey);

    if (value === null) {
      return null;
    }

    return JSON.parse(value) as QueueEntry;
  }

  async queueDepth(threadId: string): Promise<number> {
    this.ensureConnected();

    const queueKey = this.key("queue", threadId);
    return await this.client.llen(queueKey);
  }

  async getList<T = unknown>(key: string): Promise<T[]> {
    this.ensureConnected();

    const listKey = `${this.keyPrefix}:list:${key}`;
    const values = await this.client.lrange(listKey, 0, -1);

    return values.map((v) => JSON.parse(v) as T);
  }

  private ensureConnected(): void {
    if (!this.connected) {
      throw new Error(
        "IoRedisStateAdapter is not connected. Call connect() first."
      );
    }
  }

  /**
   * Get the underlying ioredis client for advanced usage.
   */
  getClient(): Redis {
    return this.client;
  }
}

function generateToken(): string {
  return `ioredis_${Date.now()}_${Math.random().toString(36).substring(2, 15)}`;
}

/**
 * Create an ioredis state adapter.
 *
 * @example
 * ```typescript
 * // With URL
 * const state = createIoRedisState({ url: process.env.REDIS_URL });
 *
 * // With existing client
 * import Redis from "ioredis";
 * const client = new Redis(process.env.REDIS_URL);
 * const state = createIoRedisState({ client });
 * ```
 */
export function createIoRedisState(
  options: IoRedisStateAdapterOptions
): IoRedisStateAdapter {
  return new IoRedisStateAdapter(options);
}
