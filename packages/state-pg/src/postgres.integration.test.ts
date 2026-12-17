import { randomUUID } from "node:crypto";
import type { Logger, QueueEntry } from "chat";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPostgresState, postgresSchemaStatements } from "./index";

// Explicit opt-in: never use an application's POSTGRES_URL for destructive tests.
// Requires a disposable database and an administrator with CREATEROLE and
// CREATE on the database. Superuser is not required.
const testUrl = process.env.POSTGRES_TEST_URL;
const ttlMs = 300_000;
// Postgres reports whichever missing relation it resolves first.
const missingRelation =
  /^PostgreSQL state schema is not ready: relation "chat_state_[a-z]+" does not exist\. Run the adapter migration/;
// Each table with an expires_at column: its key column, then the other NOT
// NULL column and a value for it. Fixed identifiers, not user input.
const expiringTables = [
  ["chat_state_locks", "thread_id", ", token", ", 'token'"],
  ["chat_state_cache", "cache_key", ", value", ", '1'"],
  ["chat_state_lists", "list_key", ", value", ", '1'"],
  ["chat_state_queues", "thread_id", ", value", ", '1'"],
] as const;

describe.skipIf(!testUrl)("PostgreSQL migration-owned schema", () => {
  const suffix = randomUUID().replaceAll("-", "");
  const schema = `chat_test_${suffix}`;
  const role = `chat_runtime_${suffix}`;
  const pools: pg.Pool[] = [];
  let admin: pg.Pool;
  let runtime: pg.Pool;
  let state: ReturnType<typeof createPostgresState>;
  const schemas: string[] = [];
  let roleCreated = false;

  function createRuntimePool(max = 1, searchPath = schema) {
    const pool = new pg.Pool({
      connectionString: testUrl,
      options: `-c search_path=${searchPath} -c role=${role}`,
      max,
    });
    pools.push(pool);
    return pool;
  }

  /**
   * A schema of its own under the same least-privilege grants as the shared
   * one. cleanup() deletes across the whole schema, so tests that count its
   * deletions must not share tables with other tests.
   */
  async function createIsolatedState(name: string, logger?: Logger) {
    const isolated = `${schema}_${name}`;
    const owner = new pg.Pool({
      connectionString: testUrl,
      options: `-c search_path=${isolated}`,
      max: 1,
    });
    pools.push(owner);
    await owner.query(`CREATE SCHEMA ${isolated}`);
    schemas.push(isolated);
    for (const statement of postgresSchemaStatements) {
      await owner.query(statement);
    }
    await owner.query(`GRANT USAGE ON SCHEMA ${isolated} TO ${role}`);
    await owner.query(
      `GRANT SELECT, INSERT, DELETE ON chat_state_subscriptions, chat_state_queues TO ${role}`
    );
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON chat_state_locks, chat_state_cache, chat_state_lists TO ${role}`
    );
    await owner.query(
      `GRANT USAGE ON SEQUENCE chat_state_lists_seq_seq TO ${role}`
    );
    await owner.query(
      `GRANT UPDATE ON SEQUENCE chat_state_queues_seq_seq TO ${role}`
    );
    const pool = createRuntimePool(1, isolated);
    const adapter = createPostgresState({
      client: pool,
      autoCreateSchema: false,
      logger,
    });
    await adapter.connect();
    return { adapter, pool, schema: isolated };
  }

  beforeAll(async () => {
    // search_path travels with every connection the pool hands out, unlike a
    // one-off SET, which pg-pool would lose if it replaced the client.
    admin = new pg.Pool({
      connectionString: testUrl,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    // Identifiers are generated from a UUID, never user-supplied SQL.
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemas.push(schema);
    await admin.query(
      `CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`
    );
    roleCreated = true;
    // A non-superuser admin needs membership to SET ROLE on the runtime pools.
    await admin.query(`GRANT ${role} TO CURRENT_USER`);

    // The same statements connect() runs with autoCreateSchema: true. The unit
    // suite proves the README and adapter docs publish this exact migration.
    for (const statement of postgresSchemaStatements) {
      await admin.query(statement);
    }
    // Least privilege rather than the README's blanket grants: no UPDATE on
    // the two tables the adapter never updates, and nextval via UPDATE only
    // on the queue sequence.
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await admin.query(
      `GRANT SELECT, INSERT, DELETE ON chat_state_subscriptions, chat_state_queues TO ${role}`
    );
    await admin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON chat_state_locks, chat_state_cache, chat_state_lists TO ${role}`
    );
    await admin.query(
      `GRANT USAGE ON SEQUENCE chat_state_lists_seq_seq TO ${role}`
    );
    await admin.query(
      `GRANT UPDATE ON SEQUENCE chat_state_queues_seq_seq TO ${role}`
    );
    runtime = createRuntimePool();
    state = createPostgresState({ client: runtime, autoCreateSchema: false });
    await state.connect();
  });

  afterAll(async () => {
    await state?.disconnect();
    await Promise.all(pools.map(async (pool) => await pool.end()));
    try {
      for (const created of schemas) {
        await admin.query(`DROP SCHEMA ${created} CASCADE`);
      }
      if (roleCreated) {
        await admin.query(`DROP ROLE ${role}`);
      }
    } finally {
      await admin?.end();
    }
  });

  it("supports every state family without object ownership or schema CREATE", async () => {
    const privileges = await runtime.query(
      "SELECT current_user AS role, has_schema_privilege(current_user, $1, 'CREATE') AS can_create",
      [schema]
    );
    expect(privileges.rows).toEqual([{ role, can_create: false }]);
    const granted = await runtime.query(
      `SELECT has_table_privilege('chat_state_subscriptions', 'UPDATE') AS subscriptions_update,
              has_table_privilege('chat_state_queues', 'UPDATE') AS queues_update,
              has_sequence_privilege('chat_state_queues_seq_seq', 'USAGE') AS queues_seq_usage`
    );
    expect(granted.rows).toEqual([
      {
        subscriptions_update: false,
        queues_update: false,
        queues_seq_usage: false,
      },
    ]);
    await expect(
      runtime.query("CREATE TABLE forbidden (id integer)")
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      runtime.query("CREATE INDEX forbidden ON chat_state_cache (cache_key)")
    ).rejects.toMatchObject({ code: "42501" });
    await state.subscribe("thread");
    expect(await state.isSubscribed("thread")).toBe(true);
    await state.unsubscribe("thread");
    expect(await state.isSubscribed("thread")).toBe(false);
    await state.set("cache", { count: 1 }, ttlMs);
    expect(await state.get("cache")).toEqual({ count: 1 });
    await state.delete("cache");
    expect(await state.get("cache")).toBeNull();
    const lock = await state.acquireLock("thread", ttlMs);
    expect(lock).not.toBeNull();
    if (!lock) {
      throw new Error("Expected lock acquisition");
    }
    expect(await state.acquireLock("thread", ttlMs)).toBeNull();
    expect(await state.extendLock(lock, ttlMs)).toBe(true);
    await state.releaseLock(lock);
    expect(await state.acquireLock("thread", ttlMs)).not.toBeNull();
    await state.forceReleaseLock("thread");
    await state.appendToList("list", { count: 1 }, { ttlMs, maxLength: 1 });
    await state.appendToList("list", { count: 2 }, { ttlMs, maxLength: 1 });
    expect(await state.getList("list")).toEqual([{ count: 2 }]);
    const entry = {
      message: { id: "message" },
      enqueuedAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
    } as QueueEntry;
    expect(await state.enqueue("thread", entry, 10)).toBe(1);
    expect(await state.queueDepth("thread")).toBe(1);
    expect(await state.dequeue("thread")).toEqual(entry);
    expect(await state.dequeue("thread")).toBeNull();
    expect(await state.queueDepth("thread")).toBe(0);
  });

  it("fails connect() with a descriptive error when the tables are missing", async () => {
    const pool = new pg.Pool({
      connectionString: testUrl,
      options: `-c search_path=pg_catalog -c role=${role}`,
    });
    pools.push(pool);
    const adapter = createPostgresState({
      client: pool,
      autoCreateSchema: false,
    });
    await expect(adapter.connect()).rejects.toMatchObject({
      message: expect.stringMatching(missingRelation),
      cause: expect.objectContaining({ code: "42P01" }),
    });
    await expect(adapter.subscribe("missing")).rejects.toThrow("not connected");
    await expect(pool.query("SELECT 1")).resolves.toMatchObject({
      rowCount: 1,
    });
  });

  it("fails connect() naming the objects the runtime role cannot use", async () => {
    const adapter = createPostgresState({
      client: createRuntimePool(),
      autoCreateSchema: false,
    });
    await admin.query(`REVOKE INSERT ON chat_state_cache FROM ${role}`);
    await admin.query(
      `REVOKE UPDATE ON SEQUENCE chat_state_queues_seq_seq FROM ${role}`
    );
    try {
      await expect(adapter.connect()).rejects.toThrow(
        "PostgreSQL state schema is not ready: the current role lacks privileges on chat_state_cache, chat_state_queues_seq."
      );
    } finally {
      await admin.query(`GRANT INSERT ON chat_state_cache TO ${role}`);
      await admin.query(
        `GRANT UPDATE ON SEQUENCE chat_state_queues_seq_seq TO ${role}`
      );
    }
    await expect(adapter.connect()).resolves.toBeUndefined();
  });

  it("accepts sufficient column grants and rejects missing required grants", async () => {
    const columns = `${schema}_columns`;
    const owner = new pg.Pool({
      connectionString: testUrl,
      options: `-c search_path=${columns}`,
      max: 1,
    });
    pools.push(owner);
    await owner.query(`CREATE SCHEMA ${columns}`);
    schemas.push(columns);
    for (const statement of postgresSchemaStatements) {
      await owner.query(statement);
    }
    await owner.query(`GRANT USAGE ON SCHEMA ${columns} TO ${role}`);
    await owner.query(
      `GRANT DELETE ON ALL TABLES IN SCHEMA ${columns} TO ${role}`
    );
    await owner.query(
      `GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${columns} TO ${role}`
    );
    const grants = [
      "SELECT (key_prefix, thread_id), INSERT (key_prefix, thread_id) ON chat_state_subscriptions",
      "SELECT (key_prefix, thread_id, token, expires_at), INSERT (key_prefix, thread_id, token, expires_at), UPDATE (token, expires_at, updated_at) ON chat_state_locks",
      "SELECT (key_prefix, cache_key, value, expires_at), INSERT (key_prefix, cache_key, value, expires_at), UPDATE (value, expires_at, updated_at) ON chat_state_cache",
      "SELECT (key_prefix, list_key, seq, value, expires_at), INSERT (key_prefix, list_key, value, expires_at), UPDATE (expires_at) ON chat_state_lists",
      "SELECT (key_prefix, thread_id, seq, value, expires_at), INSERT (key_prefix, thread_id, value, expires_at) ON chat_state_queues",
    ];
    for (const grant of grants) {
      await owner.query(`GRANT ${grant} TO ${role}`);
    }
    const pool = new pg.Pool({
      connectionString: testUrl,
      options: `-c search_path=${columns} -c role=${role}`,
      max: 1,
    });
    pools.push(pool);
    const adapter = createPostgresState({
      client: pool,
      autoCreateSchema: false,
    });
    const privileges = await pool.query(
      "SELECT has_table_privilege('chat_state_cache', 'INSERT') AS table_insert, has_column_privilege('chat_state_cache', 'value', 'INSERT') AS column_insert"
    );
    expect(privileges.rows).toEqual([
      { table_insert: false, column_insert: true },
    ]);
    await adapter.connect();
    await adapter.subscribe("thread");
    await adapter.subscribe("thread");
    expect(await adapter.isSubscribed("thread")).toBe(true);
    await adapter.unsubscribe("thread");
    expect(await adapter.isSubscribed("thread")).toBe(false);
    await adapter.set("cache", "first", ttlMs);
    await adapter.set("cache", "updated", ttlMs);
    expect(await adapter.get("cache")).toBe("updated");
    expect(await adapter.setIfNotExists("cache", "duplicate", ttlMs)).toBe(
      false
    );
    await adapter.delete("cache");
    expect(await adapter.get("cache")).toBeNull();
    expect(await adapter.setIfNotExists("cache", "new", ttlMs)).toBe(true);
    const lock = await adapter.acquireLock("thread", ttlMs);
    expect(lock).not.toBeNull();
    if (!lock) {
      throw new Error("Expected lock acquisition");
    }
    expect(await adapter.acquireLock("thread", ttlMs)).toBeNull();
    expect(await adapter.extendLock(lock, ttlMs)).toBe(true);
    await adapter.releaseLock(lock);
    await adapter.forceReleaseLock("thread");
    await adapter.appendToList("list", "first", { ttlMs, maxLength: 1 });
    await adapter.appendToList("list", "second", { ttlMs, maxLength: 1 });
    expect(await adapter.getList("list")).toEqual(["second"]);
    const entry = {
      message: { id: "message" },
      enqueuedAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
    } as QueueEntry;
    await adapter.enqueue("thread", entry, 1);
    expect(await adapter.enqueue("thread", entry, 1)).toBe(1);
    expect(await adapter.queueDepth("thread")).toBe(1);
    expect(await adapter.dequeue("thread")).toEqual(entry);
    expect(await adapter.dequeue("thread")).toBeNull();
    for (const [table, column, extraColumn, extraValue] of expiringTables) {
      await pool.query(
        `INSERT INTO ${table} (key_prefix, ${column}${extraColumn}, expires_at) VALUES ('chat-sdk', 'expired'${extraValue}, now() - interval '1 day')`
      );
    }
    expect(await adapter.cleanup()).toBe(4);
    expect(await adapter.cleanup()).toBe(0);
    expect(await adapter.get("cache")).toBe("new");
    expect(await adapter.getList("list")).toEqual(["second"]);
    await adapter.disconnect();

    for (const grant of [
      "SELECT (cache_key) ON chat_state_cache",
      "INSERT (value) ON chat_state_cache",
      "UPDATE (updated_at) ON chat_state_cache",
      "DELETE ON chat_state_cache",
      "USAGE ON SEQUENCE chat_state_lists_seq_seq",
    ]) {
      await owner.query(`REVOKE ${grant} FROM ${role}`);
      try {
        await expect(adapter.connect()).rejects.toThrow(
          "the current role lacks privileges"
        );
      } finally {
        await owner.query(`GRANT ${grant} TO ${role}`);
      }
      await adapter.connect();
      await adapter.disconnect();
    }
  });

  it("accepts identity columns without any sequence grant", async () => {
    const identitySchema = `${schema}_identity`;
    const owner = new pg.Pool({
      connectionString: testUrl,
      options: `-c search_path=${identitySchema}`,
      max: 1,
    });
    pools.push(owner);
    await owner.query(`CREATE SCHEMA ${identitySchema}`);
    schemas.push(identitySchema);
    for (const statement of postgresSchemaStatements) {
      await owner.query(
        statement.replace(
          "seq bigserial NOT NULL",
          "seq bigint GENERATED ALWAYS AS IDENTITY"
        )
      );
    }
    await owner.query(`GRANT USAGE ON SCHEMA ${identitySchema} TO ${role}`);
    await owner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${identitySchema} TO ${role}`
    );
    const pool = new pg.Pool({
      connectionString: testUrl,
      options: `-c search_path=${identitySchema} -c role=${role}`,
      max: 1,
    });
    pools.push(pool);
    const adapter = createPostgresState({
      client: pool,
      autoCreateSchema: false,
    });
    await adapter.connect();
    await adapter.appendToList("list", { count: 1 }, { ttlMs });
    expect(await adapter.getList("list")).toEqual([{ count: 1 }]);
    const entry = {
      message: { id: "message" },
      enqueuedAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
    } as QueueEntry;
    expect(await adapter.enqueue("thread", entry, 10)).toBe(1);
    expect(await adapter.dequeue("thread")).toEqual(entry);
  });

  it("uses the database clock for new and reclaimed locks despite app clock skew", async () => {
    // The single-connection pool keeps now() fixed throughout the transaction.
    await runtime.query("BEGIN");
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      const { rows } = await runtime.query("SELECT now() AS start");
      const expected = rows[0].start.getTime() + ttlMs;
      await runtime.query(
        "INSERT INTO chat_state_locks (key_prefix, thread_id, token, expires_at) VALUES ('chat-sdk', 'reclaimed', 'old', now())"
      );
      for (const id of ["fresh", "reclaimed"]) {
        const lock = await state.acquireLock(id, ttlMs);
        expect(lock?.expiresAt).toBe(Date.now() + ttlMs);
        const stored = await runtime.query(
          "SELECT expires_at FROM chat_state_locks WHERE key_prefix = 'chat-sdk' AND thread_id = $1",
          [id]
        );
        expect(stored.rows[0].expires_at.getTime()).toBe(expected);
        expect(await state.acquireLock(id, ttlMs)).toBeNull();
      }
    } finally {
      clock.mockRestore();
      await runtime.query("ROLLBACK");
    }
  });

  it("get() removes only the expired cache entry and preserves JSON null", async () => {
    await runtime.query(
      `INSERT INTO chat_state_cache (key_prefix, cache_key, value, expires_at) VALUES
         ('chat-sdk', 'stale', '1', now()),
         ('other', 'stale', '2', now()),
         ('chat-sdk', 'untouched', '3', now())`
    );
    expect(await state.get("stale")).toBeNull();
    const remaining = await runtime.query(
      "SELECT value FROM chat_state_cache WHERE cache_key IN ('stale', 'untouched') ORDER BY value"
    );
    expect(remaining.rows).toEqual([{ value: "2" }, { value: "3" }]);
    await state.set("json-null", null);
    expect(await state.get("json-null")).toBeNull();
    expect(await state.setIfNotExists("json-null", 1)).toBe(false);
  });

  it("get() keeps a value renewed between the read and cleanup", async () => {
    await runtime.query(
      "INSERT INTO chat_state_cache (key_prefix, cache_key, value, expires_at) VALUES ('chat-sdk', 'renew', '1', now())"
    );
    // With max: 1 the write queues behind the SELECT, ahead of its cleanup.
    const read = state.get("renew");
    await state.set("renew", "fresh");
    expect(await read).toBeNull();
    expect(await state.get("renew")).toBe("fresh");
  });

  it("dequeue() purges only this queue's expired rows and pops one live entry in FIFO order", async () => {
    await runtime.query(
      `INSERT INTO chat_state_queues (key_prefix, thread_id, value, expires_at) VALUES
         ('chat-sdk', 'fifo', '"expired"', now()),
         ('chat-sdk', 'fifo', '{"message":{"id":"first"}}', now() + interval '1 day'),
         ('chat-sdk', 'fifo', '"expired"', now()),
         ('chat-sdk', 'fifo', '{"message":{"id":"second"}}', now() + interval '1 day'),
         ('other', 'fifo', '"other prefix"', now()),
         ('chat-sdk', 'unrelated', '"other thread"', now())`
    );
    expect(await state.dequeue("fifo")).toEqual({ message: { id: "first" } });
    const remaining = await runtime.query(
      "SELECT value FROM chat_state_queues WHERE thread_id IN ('fifo', 'unrelated') ORDER BY seq"
    );
    expect(remaining.rows.map((row) => JSON.parse(row.value))).toEqual([
      { message: { id: "second" } },
      "other prefix",
      "other thread",
    ]);
    expect(await state.dequeue("fifo")).toEqual({ message: { id: "second" } });
    expect(await state.dequeue("fifo")).toBeNull();
    expect(await state.dequeue("unrelated")).toBeNull();
    const expired = await runtime.query(
      "SELECT value FROM chat_state_queues WHERE thread_id = 'unrelated'"
    );
    expect(expired.rows).toEqual([]);
  });

  it("claims an absent key and preserves future-expiring and permanent values", async () => {
    expect(await state.setIfNotExists("absent", "first", ttlMs)).toBe(true);
    const before = await runtime.query(
      "SELECT value, expires_at FROM chat_state_cache WHERE cache_key = $1",
      ["absent"]
    );
    expect(await state.setIfNotExists("absent", "second", ttlMs)).toBe(false);
    const after = await runtime.query(
      "SELECT value, expires_at FROM chat_state_cache WHERE cache_key = $1",
      ["absent"]
    );
    expect(after.rows).toEqual(before.rows);
    await state.set("permanent", "first");
    expect(await state.setIfNotExists("permanent", "second", ttlMs)).toBe(
      false
    );
    expect(await state.get("permanent")).toBe("first");
    const other = createPostgresState({
      client: runtime,
      autoCreateSchema: false,
      keyPrefix: "other",
    });
    await other.connect();
    expect(await other.setIfNotExists("permanent", "independent", ttlMs)).toBe(
      true
    );
    expect(await other.get("permanent")).toBe("independent");
    expect(await state.get("permanent")).toBe("first");
  });

  it.each([
    ttlMs,
    undefined,
  ])("renews an expired entry without get(), replacement TTL %s", async (replacementTtl) => {
    const key = `expired-${replacementTtl}`;
    await runtime.query(
      "INSERT INTO chat_state_cache (key_prefix, cache_key, value, expires_at, updated_at) VALUES ($1, $2, $3, now() - interval '1 day', now() - interval '1 day')",
      ["chat-sdk", key, '"old"']
    );
    expect(await state.setIfNotExists(key, "new", replacementTtl)).toBe(true);
    const result = await runtime.query(
      "SELECT value, expires_at, updated_at > now() - interval '1 minute' AS updated FROM chat_state_cache WHERE cache_key = $1",
      [key]
    );
    expect(result.rows[0].value).toBe('"new"');
    expect(result.rows[0].updated).toBe(true);
    if (replacementTtl) {
      expect(result.rows[0].expires_at.getTime()).toBeGreaterThan(Date.now());
    } else {
      expect(result.rows[0].expires_at).toBeNull();
    }
  });

  it("cleanup() deletes expired rows in bounded batches and keeps live ones", async () => {
    const { adapter, pool } = await createIsolatedState("cleanup");
    const prefix = "cleanup";
    for (const [table, column, extraColumn, extraValue] of expiringTables) {
      for (const [key, days] of [
        ["expired-1", -1],
        ["expired-2", -1],
        ["live", 1],
      ] as const) {
        await pool.query(
          `INSERT INTO ${table} (key_prefix, ${column}${extraColumn}, expires_at) VALUES ($1, $2${extraValue}, now() + $3 * interval '1 day')`,
          [prefix, key, days]
        );
      }
    }
    await pool.query(
      "INSERT INTO chat_state_cache (key_prefix, cache_key, value) VALUES ($1, 'permanent', '1')",
      [prefix]
    );

    expect(await adapter.cleanup({ limit: 1 })).toBe(4);
    expect(await adapter.cleanup()).toBe(4);
    expect(await adapter.cleanup()).toBe(0);

    for (const [table, column] of expiringTables) {
      const remaining = await pool.query(
        `SELECT ${column} AS key FROM ${table} WHERE key_prefix = $1 ORDER BY ${column}`,
        [prefix]
      );
      expect(remaining.rows.map((row) => row.key)).toEqual(
        table === "chat_state_cache" ? ["live", "permanent"] : ["live"]
      );
    }
  });

  it("cleanup() skips a table instead of waiting on a locked expired row", async () => {
    const logger: Logger = {
      child: () => logger,
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const {
      adapter,
      pool,
      schema: isolated,
    } = await createIsolatedState("contended", logger);
    for (const [table, column, extraColumn, extraValue] of expiringTables) {
      await pool.query(
        `INSERT INTO ${table} (key_prefix, ${column}${extraColumn}, expires_at) VALUES ('chat-sdk', 'expired'${extraValue}, now() - interval '1 day')`
      );
    }

    // Another transaction holds a row of the second table cleanup() visits,
    // so the tables after it show that cleanup() carries on.
    const holder = await createRuntimePool(1, isolated).connect();
    await holder.query("BEGIN");
    await holder.query(
      "DELETE FROM chat_state_cache WHERE cache_key = 'expired'"
    );
    const pending = adapter.cleanup();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Postgres's default deadlock_timeout: cleanup() has to give up sooner.
      const outcome = await Promise.race([
        pending,
        new Promise<string>((resolve) => {
          timer = setTimeout(resolve, 1000, "still waiting on the row lock");
        }),
      ]);
      expect(outcome).toBe(3);
    } finally {
      clearTimeout(timer);
      await holder.query("ROLLBACK");
      holder.release();
      await pending.catch(() => undefined);
    }
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("chat_state_cache"),
      { error: expect.objectContaining({ code: "55P03" }) }
    );

    expect(await adapter.cleanup()).toBe(1);
    expect(await adapter.cleanup()).toBe(0);
  });

  it("appendToList() leaves expired entries expired and renews the rest", async () => {
    const { adapter, pool } = await createIsolatedState("lists");
    async function seedExpired(key: string, values: number[]) {
      for (const value of values) {
        await pool.query(
          "INSERT INTO chat_state_lists (key_prefix, list_key, value, expires_at) VALUES ('chat-sdk', $1, $2, now() - interval '1 day')",
          [key, JSON.stringify(value)]
        );
      }
    }

    // A batch limit that stops cleanup() partway through an expired list.
    await seedExpired("partial", [1, 2, 3]);
    expect(await adapter.cleanup({ limit: 1 })).toBe(1);
    await adapter.appendToList("partial", 4, { ttlMs });
    expect(await adapter.getList("partial")).toEqual([4]);

    await seedExpired("expired", [1, 2, 3]);
    expect(await adapter.getList("expired")).toEqual([]);
    await adapter.appendToList("expired", 4, { ttlMs });
    expect(await adapter.getList("expired")).toEqual([4]);
    expect(await adapter.cleanup()).toBe(5);

    await adapter.appendToList("renewed", 1);
    await adapter.appendToList("renewed", 2, { ttlMs: 60_000 });
    await adapter.appendToList("renewed", 3, { ttlMs });
    expect(await adapter.getList("renewed")).toEqual([1, 2, 3]);
    const renewed = await pool.query(
      "SELECT count(expires_at)::int AS expiring, count(DISTINCT expires_at)::int AS expiries, min(expires_at) > now() + interval '2 minutes' AS extended FROM chat_state_lists WHERE list_key = 'renewed'"
    );
    expect(renewed.rows).toEqual([
      { expiring: 3, expiries: 1, extended: true },
    ]);

    // now() is fixed inside a transaction, so this entry expires exactly now.
    await pool.query("BEGIN");
    try {
      await pool.query(
        "INSERT INTO chat_state_lists (key_prefix, list_key, value, expires_at) VALUES ('chat-sdk', 'boundary', '1', now())"
      );
      await adapter.appendToList("boundary", 2, { ttlMs });
      expect(await adapter.getList("boundary")).toEqual([2]);
    } finally {
      await pool.query("ROLLBACK");
    }
  });

  it("renews at the exact expiry boundary using the same transaction clock", async () => {
    // A dedicated max:1 pool keeps BEGIN, seed, adapter query and ROLLBACK on one connection.
    const pool = createRuntimePool();
    const adapter = createPostgresState({
      client: pool,
      autoCreateSchema: false,
    });
    await adapter.connect();
    await pool.query("BEGIN");
    try {
      await pool.query(
        "INSERT INTO chat_state_cache (key_prefix, cache_key, value, expires_at) VALUES ('chat-sdk', 'boundary', '\"old\"', now())"
      );
      expect(await adapter.setIfNotExists("boundary", "new", ttlMs)).toBe(true);
      expect(await adapter.get("boundary")).toBe("new");
    } finally {
      await pool.query("ROLLBACK");
    }
  });

  it.each([
    "absent",
    "expired",
  ])("has exactly one winner for concurrent %s-key claims", async (initialState) => {
    const key = `concurrent-${initialState}`;
    if (initialState === "expired") {
      await runtime.query(
        "INSERT INTO chat_state_cache (key_prefix, cache_key, value, expires_at) VALUES ($1, $2, $3, now() - interval '1 day')",
        ["chat-sdk", key, '"old"']
      );
    }
    const contenders = Array.from({ length: 8 }, () =>
      createPostgresState({
        client: createRuntimePool(),
        autoCreateSchema: false,
      })
    );
    await Promise.all(
      contenders.map(async (adapter) => await adapter.connect())
    );
    const pids = await Promise.all(
      contenders.map(
        async (adapter) =>
          (await adapter.getClient().query("SELECT pg_backend_pid() AS pid"))
            .rows[0].pid
      )
    );
    expect(new Set(pids).size).toBe(contenders.length);
    const results = await Promise.all(
      contenders.map(
        async (adapter, index) =>
          await adapter.setIfNotExists(key, index, ttlMs)
      )
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await state.get(key)).toBe(results.indexOf(true));
  });
});
