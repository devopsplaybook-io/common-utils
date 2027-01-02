import { StandardLogger, StandardTracer } from "@devopsplaybook.io/otel-utils";

const mockReadFile = jest.fn();
const mockReaddir = jest.fn();

jest.mock("fs-extra", () => ({
  readFile: (...args: unknown[]) => mockReadFile(...args),
  readdir: (...args: unknown[]) => mockReaddir(...args),
}));

const mockConnect = jest.fn();
const mockClientRelease = jest.fn();
const mockClientQuery = jest.fn();
const mockCreatedPools: any[] = [];

jest.mock("pg", () => {
  const { EventEmitter } = jest.requireActual("events");
  return {
    Pool: jest.fn().mockImplementation(function (config: any) {
      const mockPoolInstance: any = new EventEmitter();
      mockPoolInstance.config = config;
      mockPoolInstance.query = jest.fn();
      mockPoolInstance.connect = (...args: unknown[]) => mockConnect(...args);
      mockPoolInstance.end = jest.fn().mockResolvedValue(undefined);
      mockCreatedPools.push(mockPoolInstance);
      return mockPoolInstance;
    }),
  };
});

import {
  POSTGRES_LOCK_KEYS,
  PostgresAdvisoryLockKey,
  PostgresDbConfig,
  PostgresDbUtilsExecSQL,
  PostgresDbUtilsExecSQLFile,
  PostgresDbUtilsGetPool,
  PostgresDbUtilsInit,
  PostgresDbUtilsQuerySQL,
  PostgresDbUtilsSetOTel,
  PostgresDbUtilsTransaction,
  PostgresDbUtilsTransactionCommit,
  PostgresDbUtilsTransactionStart,
  PostgresDbUtilsWithAdvisoryLock,
  PostgresSchemaDbUtils,
} from "./PostgresDbUtils";

const mockClient = {
  query: (...args: unknown[]) => mockClientQuery(...args),
  release: (...args: unknown[]) => mockClientRelease(...args),
};

const mockSpans: any[] = [];
const mockTracer = {
  startSpan: jest.fn(
    (name: string, context?: unknown, options?: unknown) => {
      const span = {
        name,
        parentContext: context,
        options,
        end: jest.fn(),
        setStatus: jest.fn(),
        setAttributes: jest.fn(),
        addEvent: jest.fn(),
      };
      mockSpans.push(span);
      return span;
    },
  ),
} as unknown as StandardTracer;

const mockModuleLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const mockStandardLogger = {
  createModuleLogger: jest.fn(() => mockModuleLogger),
} as unknown as StandardLogger;

function makeConfig(overrides: Partial<PostgresDbConfig> = {}): PostgresDbConfig {
  return {
    DATABASE_POSTGRES_HOST: "localhost",
    DATABASE_POSTGRES_PORT: 5432,
    DATABASE_POSTGRES_USER: "user",
    DATABASE_POSTGRES_PASSWORD: "pass",
    DATABASE_POSTGRES_DATABASE: "db",
    DB_TELEMETRY_MODE: "all",
    ...overrides,
  };
}

function executedSql(): string[] {
  return mockClientQuery.mock.calls.map((call) => String(call[0]));
}

/** Every created span must have been ended exactly once. */
function allSpansEnded(): boolean {
  return (
    mockSpans.length > 0 &&
    mockSpans.every((span) => span.end.mock.calls.length === 1)
  );
}

function functionalPool(): any {
  return mockCreatedPools[mockCreatedPools.length - 1];
}

/**
 * Fake `metadata` table with TEXT affinity, mirroring Postgres semantics:
 * `MAX(CAST(value AS INTEGER))` is numeric, a plain `MAX(value)` is
 * lexicographic ("9" > "10").
 */
function setupFakeMetadataTable(initialVersions: number[]): string[] {
  const storedVersions = initialVersions.map((version) => String(version));
  mockClientQuery.mockImplementation(
    async (sql: string, params?: unknown[]) => {
      const statement = String(sql);
      if (statement.includes("MAX(CAST(value AS INTEGER))")) {
        const numeric = storedVersions.map(Number);
        return {
          rows: [{ version: numeric.length > 0 ? Math.max(...numeric) : null }],
          rowCount: 1,
        };
      }
      if (/\bMAX\(value\)/.test(statement)) {
        const textMax = storedVersions.reduce<string | null>(
          (max, value) => (max === null || value > max ? value : max),
          null,
        );
        return { rows: [{ version: textMax }], rowCount: 1 };
      }
      if (statement.includes("INSERT INTO metadata")) {
        storedVersions.push(String(params?.[1]));
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  );
  return storedVersions;
}

beforeAll(() => {
  PostgresDbUtilsSetOTel(mockTracer, mockStandardLogger);
});

beforeEach(() => {
  mockCreatedPools.length = 0;
  mockSpans.length = 0;
  mockReadFile.mockReset();
  mockReaddir.mockReset();
  mockConnect.mockReset();
  mockClientQuery.mockReset();
  mockClientRelease.mockReset();
  mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
  mockReadFile.mockImplementation(async (filename: string) =>
    Buffer.from(`SQL:${filename}`),
  );
  mockReaddir.mockResolvedValue([]);
  mockConnect.mockResolvedValue(mockClient);
  mockModuleLogger.info.mockClear();
  mockModuleLogger.warn.mockClear();
  mockModuleLogger.error.mockClear();
});

describe("PostgresDbUtilsInit migrations", () => {
  it("applies only pending migrations under the advisory lock", async () => {
    mockReaddir.mockResolvedValue([
      "init-0010.sql",
      "init-0000.sql",
      "init-0002.sql",
    ]);
    setupFakeMetadataTable([2]);

    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");

    const statements = executedSql();
    expect(statements[0]).toBe("SELECT pg_advisory_lock($1)");
    expect(statements).toContain(
      'SELECT MAX(CAST(value AS INTEGER)) as version FROM metadata WHERE "type" = \'db_version\'',
    );
    // init-0000.sql always runs, init-0010.sql is pending, init-0002.sql is not
    expect(statements).toContain("SQL:/sql/init-0000.sql");
    expect(statements).toContain("SQL:/sql/init-0010.sql");
    expect(statements).not.toContain("SQL:/sql/init-0002.sql");
    expect(statements).toContain("BEGIN");
    expect(statements).toContain("COMMIT");
    expect(statements.slice(-1)[0]).toBe("SELECT pg_advisory_unlock($1)");
    expect(mockClientQuery).toHaveBeenCalledWith("SELECT pg_advisory_lock($1)", [
      POSTGRES_LOCK_KEYS.migration,
    ]);
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
    expect(allSpansEnded()).toBe(true);
  });

  it("applies 10+ migrations exactly once across two boots (text-affinity metadata.value)", async () => {
    const filenames = Array.from(
      { length: 11 },
      (_, index) => `init-${String(index).padStart(4, "0")}.sql`,
    );
    mockReaddir.mockResolvedValue([...filenames].reverse());
    setupFakeMetadataTable([]);

    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");

    const versionRows = mockClientQuery.mock.calls.filter((call) =>
      String(call[0]).includes("INSERT INTO metadata"),
    );
    expect(versionRows.length).toBe(10);
    expect(versionRows.map((call) => (call[1] as unknown[])[1])).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);

    const secondBootStart = mockClientQuery.mock.calls.length;
    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");

    const secondBootMigrations = mockClientQuery.mock.calls
      .slice(secondBootStart)
      .map((call) => String(call[0]))
      .filter((sql) => sql.startsWith("SQL:"));
    // Only the idempotent init-0000.sql runs on the second boot
    expect(secondBootMigrations).toEqual(["SQL:/sql/init-0000.sql"]);
  });

  it("rolls back a failing migration and never records its version", async () => {
    mockReaddir.mockResolvedValue(["init-0000.sql", "init-0001.sql"]);
    mockReadFile.mockImplementation(async (filename: string) =>
      Buffer.from(filename.endsWith("init-0001.sql") ? "SQL:BROKEN" : `SQL:${filename}`),
    );
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (String(sql) === "SQL:BROKEN") {
        throw new Error("syntax error at or near BROKEN");
      }
      return { rows: [{ version: 0 }], rowCount: 1 };
    });

    await expect(
      PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql"),
    ).rejects.toThrow("syntax error at or near BROKEN");

    const statements = executedSql();
    expect(statements).toContain("ROLLBACK");
    // The successful init-0000.sql committed; the broken migration did not
    expect(statements.filter((sql) => sql === "COMMIT").length).toBe(1);
    expect(statements.slice(-4)).toEqual([
      "BEGIN",
      "SQL:BROKEN",
      "ROLLBACK",
      "SELECT pg_advisory_unlock($1)",
    ]);
    const versionRows = mockClientQuery.mock.calls.filter((call) =>
      String(call[0]).includes("INSERT INTO metadata"),
    );
    expect(versionRows.length).toBe(0);
    // The advisory lock is released even though the migration failed
    expect(statements.slice(-1)[0]).toBe("SELECT pg_advisory_unlock($1)");
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
    // The failed pool is closed and cleared so later calls cannot reuse it
    expect(functionalPool().end).toHaveBeenCalledTimes(1);
    expect(() => PostgresDbUtilsGetPool()).toThrow(
      "Postgres pool not initialized; call PostgresDbUtilsInit first",
    );
    expect(allSpansEnded()).toBe(true);
  });

  it("throws when init-0000.sql is missing", async () => {
    mockReadFile.mockRejectedValue(
      Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }),
    );

    await expect(
      PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql"),
    ).rejects.toThrow("ENOENT");

    expect(executedSql()).not.toContain("BEGIN");
    expect(allSpansEnded()).toBe(true);
  });

  it("ends the init span and cleans up the pool when the connection is rejected", async () => {
    mockConnect.mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(
      PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql"),
    ).rejects.toThrow("ECONNREFUSED");

    expect(functionalPool().end).toHaveBeenCalledTimes(1);
    expect(() => PostgresDbUtilsGetPool()).toThrow(
      "Postgres pool not initialized; call PostgresDbUtilsInit first",
    );
    expect(allSpansEnded()).toBe(true);
  });

  it("still rethrows the original error when pool cleanup fails", async () => {
    mockConnect.mockImplementation(async () => {
      functionalPool().end.mockRejectedValue(new Error("end failed"));
      throw new Error("ECONNREFUSED");
    });

    await expect(
      PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql"),
    ).rejects.toThrow("ECONNREFUSED");

    expect(functionalPool().end).toHaveBeenCalledTimes(1);
    expect(() => PostgresDbUtilsGetPool()).toThrow(
      "Postgres pool not initialized; call PostgresDbUtilsInit first",
    );
  });

  it("applies the configured timeouts to the pool", async () => {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(
      undefined as never,
      makeConfig({
        DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS: 15000,
        DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS: 60000,
      }),
      "/sql",
    );

    const config = functionalPool().config;
    expect(config.max).toBe(20);
    expect(config.keepAlive).toBe(true);
    expect(config.idleTimeoutMillis).toBe(30000);
    expect(config.connectionTimeoutMillis).toBe(10000);
    expect(config.statement_timeout).toBe(15000);
    expect(config.idle_in_transaction_session_timeout).toBe(60000);
  });

  it("omits the timeouts from the pool when disabled", async () => {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(
      undefined as never,
      makeConfig({
        DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS: 0,
        DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS: 0,
      }),
      "/sql",
    );

    const config = functionalPool().config;
    expect(config.statement_timeout).toBeUndefined();
    expect(config.idle_in_transaction_session_timeout).toBeUndefined();
  });

  it.each([-1, 1.5, NaN, Infinity, "15000", null])(
    "ignores invalid timeout values (%p) and leaves the pool timeouts unset",
    async (invalid) => {
      setupFakeMetadataTable([99]);
      await PostgresDbUtilsInit(
        undefined as never,
        makeConfig({
          DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS: invalid as never,
          DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS: invalid as never,
        }),
        "/sql",
      );

      const config = functionalPool().config;
      expect(config.statement_timeout).toBeUndefined();
      expect(config.idle_in_transaction_session_timeout).toBeUndefined();
    },
  );

  it("ignores files whose names only contain init-NNNN.sql", async () => {
    mockReaddir.mockResolvedValue([
      "init-0000.sql",
      "backup-init-0005.sql",
      "init-0006.sql.bak",
      "init-0007.sql",
    ]);
    setupFakeMetadataTable([0]);

    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");

    const statements = executedSql();
    expect(statements).toContain("SQL:/sql/init-0007.sql");
    expect(statements).not.toContain("SQL:/sql/backup-init-0005.sql");
    expect(statements).not.toContain("SQL:/sql/init-0006.sql.bak");
  });

  it("closes the previous pool when re-initialised", async () => {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");
    const firstPool = functionalPool();

    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");

    expect(firstPool.end).toHaveBeenCalledTimes(1);
    expect(functionalPool()).not.toBe(firstPool);
  });
});

describe("Postgres schema name validation", () => {
  it("rejects a schema name that is not a plain identifier", () => {
    expect(() => new PostgresSchemaDbUtils("good_schema")).not.toThrow();
    expect(() => new PostgresSchemaDbUtils("bad schema")).toThrow(
      'Invalid PostgreSQL schema name: "bad schema"',
    );
    expect(() => new PostgresSchemaDbUtils("x; DROP SCHEMA public")).toThrow(
      "Invalid PostgreSQL schema name",
    );
  });

  it("rejects an invalid search_path in initRuntimePool", async () => {
    const schemaDb = new PostgresSchemaDbUtils("good_schema");
    await expect(
      schemaDb.initRuntimePool(makeConfig(), "good_schema, bad schema"),
    ).rejects.toThrow("Invalid PostgreSQL schema name");
  });

  it("accepts a comma-separated search_path including $user", async () => {
    const schemaDb = new PostgresSchemaDbUtils("good_schema");
    await schemaDb.initRuntimePool(makeConfig(), "$user, public, good_schema");
    const runtimePool = mockCreatedPools[mockCreatedPools.length - 1];
    expect(runtimePool.config.options).toBe(
      "-c search_path=$user, public, good_schema",
    );
    await schemaDb.closeAll();
  });
});

describe("PostgresAdvisoryLockKey", () => {
  it("keeps the exact historical keys for the known names", () => {
    expect(PostgresAdvisoryLockKey("migration")).toBe(0x6d696772);
    expect(PostgresAdvisoryLockKey("auth_token")).toBe(0x61757468);
    expect(PostgresAdvisoryLockKey("users_bootstrap")).toBe(0x75736572);
  });

  it("derives a deterministic 32-bit key for arbitrary names", () => {
    const first = PostgresAdvisoryLockKey(
      "restic-secrets-manager:project-sync:abc",
    );
    const second = PostgresAdvisoryLockKey(
      "restic-secrets-manager:project-sync:abc",
    );
    const other = PostgresAdvisoryLockKey(
      "restic-secrets-manager:project-sync:def",
    );

    expect(first).toBe(second);
    expect(other).not.toBe(first);
    expect(Number.isInteger(first)).toBe(true);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThanOrEqual(0xffffffff);
  });
});

describe("PostgresDbUtilsWithAdvisoryLock", () => {
  beforeEach(async () => {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");
    mockClientQuery.mockReset();
    mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mockClientRelease.mockClear();
    mockSpans.length = 0;
  });

  it("runs the callback under the named advisory lock and releases it", async () => {
    const result = await PostgresDbUtilsWithAdvisoryLock(
      "users_bootstrap",
      async () => "done",
    );

    expect(result).toBe("done");
    expect(mockClientQuery).toHaveBeenCalledWith(
      "SELECT pg_advisory_lock($1)",
      [POSTGRES_LOCK_KEYS.users_bootstrap],
    );
    expect(mockClientQuery).toHaveBeenCalledWith(
      "SELECT pg_advisory_unlock($1)",
      [POSTGRES_LOCK_KEYS.users_bootstrap],
    );
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });

  it("releases the lock and the client when the callback throws", async () => {
    await expect(
      PostgresDbUtilsWithAdvisoryLock("auth_token", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(mockClientQuery).toHaveBeenCalledWith(
      "SELECT pg_advisory_unlock($1)",
      [POSTGRES_LOCK_KEYS.auth_token],
    );
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });

  it("locks arbitrary names with the derived key and releases them", async () => {
    const lockName = "restic-secrets-manager:project-sync:abc";
    const expectedKey = PostgresAdvisoryLockKey(lockName);

    await PostgresDbUtilsWithAdvisoryLock(lockName, async () => "done");

    expect(mockClientQuery).toHaveBeenCalledWith(
      "SELECT pg_advisory_lock($1)",
      [expectedKey],
    );
    expect(mockClientQuery).toHaveBeenCalledWith(
      "SELECT pg_advisory_unlock($1)",
      [expectedKey],
    );
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });

  it("releases arbitrary names when the callback rejects", async () => {
    const lockName = "restic-secrets-manager:project-sync:abc";
    const expectedKey = PostgresAdvisoryLockKey(lockName);

    await expect(
      PostgresDbUtilsWithAdvisoryLock(lockName, async () => {
        throw new Error("timed out");
      }),
    ).rejects.toThrow("timed out");

    expect(mockClientQuery).toHaveBeenCalledWith(
      "SELECT pg_advisory_unlock($1)",
      [expectedKey],
    );
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });

  it("creates the advisory-lock span under the provided parent context", async () => {
    const parentSpan = { name: "request-span" } as never;

    await PostgresDbUtilsWithAdvisoryLock(
      "users_bootstrap",
      async () => "done",
      parentSpan,
    );

    const lockSpan = mockSpans.find(
      (span) => span.name === "PostgresDbUtilsAdvisoryLock",
    );
    expect(lockSpan).toBeDefined();
    expect(lockSpan.parentContext).toBe(parentSpan);
    expect(allSpansEnded()).toBe(true);
  });

  it("does not create an advisory-lock span without a parent context", async () => {
    await PostgresDbUtilsWithAdvisoryLock("users_bootstrap", async () => "done");

    expect(mockSpans.length).toBe(0);
  });
});

describe("PostgresDbUtils functional API", () => {
  beforeEach(async () => {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");
    mockSpans.length = 0;
    // Ignore the migration statements issued by init.
    mockClientQuery.mockClear();
    mockClientRelease.mockClear();
  });

  it("executes writes and returns the row count", async () => {
    functionalPool().query.mockResolvedValue({ rows: [], rowCount: 5 });

    const changes = await PostgresDbUtilsExecSQL(
      undefined,
      "UPDATE t SET c = $1",
      ["x"],
    );

    expect(changes).toBe(5);
    expect(functionalPool().query).toHaveBeenCalledWith(
      "UPDATE t SET c = $1",
      ["x"],
    );
    const execSpan = mockSpans.find(
      (span) => span.name === "PostgresDbUtilsExecSQL",
    );
    expect(execSpan.addEvent).toHaveBeenCalledWith("Impacted Rows: 5");
    expect(allSpansEnded()).toBe(true);
  });

  it("marks the span and rethrows on a failed write", async () => {
    functionalPool().query.mockRejectedValue(new Error("deadlock detected"));

    await expect(
      PostgresDbUtilsExecSQL(undefined, "UPDATE t SET c = $1", ["x"]),
    ).rejects.toThrow("deadlock detected");

    const execSpan = mockSpans.find(
      (span) => span.name === "PostgresDbUtilsExecSQL",
    );
    expect(execSpan.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ message: "deadlock detected" }),
    );
    expect(allSpansEnded()).toBe(true);
  });

  it("routes debug SQL through the module logger, not console.log", async () => {
    functionalPool().query.mockResolvedValue({ rows: [], rowCount: 0 });
    mockModuleLogger.info.mockClear();
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      await PostgresDbUtilsQuerySQL(undefined, "SELECT 1 AS one", [], true);
    } finally {
      consoleSpy.mockRestore();
    }

    expect(mockModuleLogger.info).toHaveBeenCalledWith("SELECT 1 AS one");
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it("executes reads and returns the rows", async () => {
    functionalPool().query.mockResolvedValue({
      rows: [{ id: 1 }],
      rowCount: 1,
    });

    const rows = await PostgresDbUtilsQuerySQL(undefined, "SELECT * FROM t");

    expect(rows).toEqual([{ id: 1 }]);
    expect(allSpansEnded()).toBe(true);
  });

  it("marks the span and rethrows on a failed read", async () => {
    functionalPool().query.mockRejectedValue(new Error("connection lost"));

    await expect(
      PostgresDbUtilsQuerySQL(undefined, "SELECT * FROM t"),
    ).rejects.toThrow("connection lost");

    const querySpan = mockSpans.find(
      (span) => span.name === "PostgresDbUtilsQuerySQL",
    );
    expect(querySpan.setStatus).toHaveBeenCalled();
    expect(mockModuleLogger.error).toHaveBeenCalled();
    expect(allSpansEnded()).toBe(true);
  });

  it("executes an entire SQL file and ends the span on failure", async () => {
    functionalPool().query.mockResolvedValue({ rows: [], rowCount: 0 });

    await PostgresDbUtilsExecSQLFile(undefined, "/sql/extra.sql");
    expect(functionalPool().query).toHaveBeenCalledWith("SQL:/sql/extra.sql");

    mockReadFile.mockRejectedValue(new Error("ENOENT"));
    await expect(
      PostgresDbUtilsExecSQLFile(undefined, "/sql/missing.sql"),
    ).rejects.toThrow("ENOENT");
    expect(allSpansEnded()).toBe(true);
  });

  it("starts and commits transactions and warns about the deprecated helpers", async () => {
    mockModuleLogger.warn.mockClear();
    functionalPool().query.mockResolvedValue({ rows: [], rowCount: 0 });

    await PostgresDbUtilsTransactionStart(undefined);
    await PostgresDbUtilsTransactionCommit(undefined);

    const statements = functionalPool().query.mock.calls.map((call: unknown[]) =>
      String(call[0]),
    );
    expect(statements).toEqual(["BEGIN", "COMMIT"]);
    expect(mockModuleLogger.warn).toHaveBeenCalledTimes(2);
    expect(mockModuleLogger.warn.mock.calls[0][0]).toContain(
      "PostgresDbUtilsTransactionStart is deprecated",
    );
    expect(mockModuleLogger.warn.mock.calls[1][0]).toContain(
      "PostgresDbUtilsTransactionCommit is deprecated",
    );
    expect(allSpansEnded()).toBe(true);
  });

  it("runs a callback transaction on a single client and releases it", async () => {
    mockClientQuery.mockResolvedValue({ rows: [{ id: 7 }], rowCount: 1 });

    const result = await PostgresDbUtilsTransaction(undefined, async (client) => {
      const rows = await client.query("SELECT 7 AS id", []);
      return rows.rows[0].id as number;
    });

    expect(result).toBe(7);
    expect(executedSql()).toEqual(["BEGIN", "SELECT 7 AS id", "COMMIT"]);
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
    expect(allSpansEnded()).toBe(true);
  });

  it("rolls back and rethrows when the transaction callback fails", async () => {
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (String(sql) === "FAIL") {
        throw new Error("constraint violation");
      }
      return { rows: [], rowCount: 0 };
    });

    await expect(
      PostgresDbUtilsTransaction(undefined, async (client) => {
        await client.query("FAIL", []);
      }),
    ).rejects.toThrow("constraint violation");

    expect(executedSql()).toEqual(["BEGIN", "FAIL", "ROLLBACK"]);
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
    const transactionSpan = mockSpans.find(
      (span) => span.name === "PostgresDbUtilsTransaction",
    );
    expect(transactionSpan.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ message: "constraint violation" }),
    );
    expect(allSpansEnded()).toBe(true);
  });

  it("adds db.* attributes to query spans", async () => {
    functionalPool().query.mockResolvedValue({ rows: [], rowCount: 3 });

    await PostgresDbUtilsExecSQL(undefined, "UPDATE t SET c = $1", ["x"]);
    await PostgresDbUtilsQuerySQL(undefined, "SELECT * FROM t");

    const execSpan = mockSpans.find(
      (span) => span.name === "PostgresDbUtilsExecSQL",
    );
    expect(execSpan.setAttributes).toHaveBeenCalledWith({
      "db.system": "postgresql",
      "db.statement": "UPDATE t SET c = $1",
    });
    const querySpan = mockSpans.find(
      (span) => span.name === "PostgresDbUtilsQuerySQL",
    );
    expect(querySpan.setAttributes).toHaveBeenCalledWith({
      "db.system": "postgresql",
      "db.statement": "SELECT * FROM t",
    });
  });
});

describe("Postgres pool error listeners", () => {
  it("logs errors emitted by the functional pool instead of throwing", async () => {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");
    const poolInstance = functionalPool();
    expect(poolInstance.listenerCount("error")).toBeGreaterThanOrEqual(1);
    const error = new Error("idle client connection terminated");
    expect(() => poolInstance.emit("error", error)).not.toThrow();
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      "PostgreSQL pool connection error",
      error,
    );
  });

  it("logs errors emitted by the schema pool instead of throwing", async () => {
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");
    const schemaPool = mockCreatedPools[0];
    expect(schemaPool.listenerCount("error")).toBeGreaterThanOrEqual(1);
    const error = new Error("server closed the connection unexpectedly");
    expect(() => schemaPool.emit("error", error)).not.toThrow();
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      "Schema pool connection error",
      error,
    );
  });

  it("logs errors emitted by the runtime pool instead of throwing", async () => {
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initRuntimePool(makeConfig());
    const runtimePool = mockCreatedPools[0];
    expect(runtimePool.listenerCount("error")).toBeGreaterThanOrEqual(1);
    const error = new Error("connection reset by peer");
    expect(() => runtimePool.emit("error", error)).not.toThrow();
    expect(mockModuleLogger.error).toHaveBeenCalledWith(
      "Runtime pool connection error",
      error,
    );
  });
});

describe("PostgresDbUtilsGetPool", () => {
  it("throws a clear error instead of returning undefined before init", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./PostgresDbUtils") as typeof import("./PostgresDbUtils");
      expect(() => freshModule.PostgresDbUtilsGetPool()).toThrow(
        "Postgres pool not initialized; call PostgresDbUtilsInit first",
      );
    });
  });
});

describe("PostgresSchemaDbUtils", () => {
  it("creates the schema and applies migrations through a dedicated client", async () => {
    mockReaddir.mockResolvedValue(["init-0000.sql", "init-0001.sql"]);
    setupFakeMetadataTable([]);

    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");

    const schemaPool = mockCreatedPools[0];
    expect(schemaPool.config.max).toBe(5);
    expect(schemaPool.config.keepAlive).toBe(false);
    expect(schemaPool.config.options).toBe("-c search_path=myschema");
    // Migrations run on the dedicated client, not through the pool
    expect(schemaPool.query).not.toHaveBeenCalled();

    const statements = executedSql();
    expect(statements).toContain("CREATE SCHEMA IF NOT EXISTS myschema;");
    expect(statements).toContain("SET search_path TO myschema;");
    expect(statements).toContain("SQL:/sql/init-0000.sql");
    expect(statements).toContain("SQL:/sql/init-0001.sql");
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
    expect(allSpansEnded()).toBe(true);
  });

  it("treats a missing metadata table as version 0", async () => {
    mockReaddir.mockResolvedValue(["init-0000.sql", "init-0001.sql"]);
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes("MAX(CAST(value AS INTEGER))")) {
        throw new Error('relation "metadata" does not exist');
      }
      return { rows: [], rowCount: 0 };
    });

    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");

    expect(executedSql()).toContain("SQL:/sql/init-0001.sql");
    expect(allSpansEnded()).toBe(true);
  });

  it("uses the runtime pool by default and the schema pool on request", async () => {
    mockReaddir.mockResolvedValue([]);
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");

    await expect(
      schemaDb.querySQL(undefined as never, "SELECT 1"),
    ).rejects.toThrow("Pool not initialized");

    mockCreatedPools[0].query.mockResolvedValue({
      rows: [{ one: 1 }],
      rowCount: 1,
    });
    await expect(
      schemaDb.querySQL(undefined as never, "SELECT 1", [], true),
    ).resolves.toEqual([{ one: 1 }]);

    schemaDb.initRuntimePool(makeConfig());
    const runtimePool = mockCreatedPools[1];
    expect(runtimePool.config.max).toBe(20);
    expect(runtimePool.config.options).toBe("-c search_path=myschema");
    runtimePool.query.mockResolvedValue({ rows: [{ two: 2 }], rowCount: 1 });

    await expect(schemaDb.querySQL(undefined as never, "SELECT 2")).resolves.toEqual(
      [{ two: 2 }],
    );

    runtimePool.query.mockResolvedValue({ rows: [], rowCount: 4 });
    await expect(
      schemaDb.execSQL(undefined as never, "UPDATE t SET x = $1", [1]),
    ).resolves.toBe(4);

    await schemaDb.closeAll();
    expect(mockCreatedPools[0].end).toHaveBeenCalled();
    expect(runtimePool.end).toHaveBeenCalled();
    expect(allSpansEnded()).toBe(true);
  });

  it("runs callbacks inside a transaction on a dedicated client", async () => {
    mockReaddir.mockResolvedValue([]);
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");
    schemaDb.initRuntimePool(makeConfig());
    mockClientQuery.mockReset();
    mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });

    await schemaDb.transaction(undefined as never, async (client) => {
      await client.query("INSERT INTO t VALUES ($1)", [1]);
    });

    const statements = executedSql();
    expect(statements).toEqual([
      "BEGIN",
      "INSERT INTO t VALUES ($1)",
      "COMMIT",
    ]);
    expect(mockClientRelease).toHaveBeenCalledTimes(2);
    expect(allSpansEnded()).toBe(true);
  });

  it("rolls back and rethrows when the transaction callback fails", async () => {
    mockReaddir.mockResolvedValue([]);
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");
    schemaDb.initRuntimePool(makeConfig());
    mockClientQuery.mockReset();
    mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });

    await expect(
      schemaDb.transaction(undefined as never, async () => {
        throw new Error("constraint violation");
      }),
    ).rejects.toThrow("constraint violation");

    expect(executedSql()).toEqual(["BEGIN", "ROLLBACK"]);
    expect(mockClientRelease).toHaveBeenCalledTimes(2);
    expect(allSpansEnded()).toBe(true);
  });

  it("executes a SQL file through the requested pool", async () => {
    mockReaddir.mockResolvedValue([]);
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");
    const schemaPool = mockCreatedPools[0];
    schemaPool.query.mockResolvedValue({ rows: [], rowCount: 0 });

    await schemaDb.execSQLFile(undefined as never, "/sql/extra.sql", true);
    expect(schemaPool.query).toHaveBeenCalledWith("SQL:/sql/extra.sql");

    await schemaDb.initRuntimePool(makeConfig());
    const runtimePool = mockCreatedPools[1];
    runtimePool.query.mockResolvedValue({ rows: [], rowCount: 0 });

    await schemaDb.execSQLFile(undefined as never, "/sql/runtime.sql");
    expect(runtimePool.query).toHaveBeenCalledWith("SQL:/sql/runtime.sql");
    expect(schemaPool.query).toHaveBeenCalledTimes(1);
    expect(allSpansEnded()).toBe(true);
  });

  it("rejects execSQLFile when the requested pool is not initialized and ends the span on failure", async () => {
    mockReaddir.mockResolvedValue([]);
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");
    mockSpans.length = 0;

    // No runtime pool yet
    await expect(
      schemaDb.execSQLFile(undefined as never, "/sql/extra.sql"),
    ).rejects.toThrow("Pool not initialized");
    expect(allSpansEnded()).toBe(true);

    mockSpans.length = 0;
    mockReadFile.mockRejectedValue(new Error("ENOENT"));
    await expect(
      schemaDb.execSQLFile(undefined as never, "/sql/missing.sql", true),
    ).rejects.toThrow("ENOENT");
    expect(allSpansEnded()).toBe(true);
  });

  it("ends and clears the schema pool when the connection is rejected", async () => {
    mockConnect.mockRejectedValue(new Error("ECONNREFUSED"));
    const schemaDb = new PostgresSchemaDbUtils("myschema");

    await expect(
      schemaDb.initSchema(undefined as never, makeConfig(), "/sql"),
    ).rejects.toThrow("ECONNREFUSED");

    expect(mockCreatedPools[0].end).toHaveBeenCalledTimes(1);
    expect(allSpansEnded()).toBe(true);
    await expect(
      schemaDb.execSQL(undefined as never, "SELECT 1", [], true),
    ).rejects.toThrow("Pool not initialized");
    await expect(
      schemaDb.querySQL(undefined as never, "SELECT 1", [], true),
    ).rejects.toThrow("Pool not initialized");
  });

  it("ends and clears the schema pool when a migration fails", async () => {
    mockReaddir.mockResolvedValue(["init-0000.sql", "init-0001.sql"]);
    mockReadFile.mockImplementation(async (filename: string) =>
      Buffer.from(filename.endsWith("init-0001.sql") ? "SQL:BROKEN" : `SQL:${filename}`),
    );
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (String(sql) === "SQL:BROKEN") {
        throw new Error("syntax error at or near BROKEN");
      }
      return { rows: [{ version: 0 }], rowCount: 1 };
    });
    const schemaDb = new PostgresSchemaDbUtils("myschema");

    await expect(
      schemaDb.initSchema(undefined as never, makeConfig(), "/sql"),
    ).rejects.toThrow("syntax error at or near BROKEN");

    expect(mockCreatedPools[0].end).toHaveBeenCalledTimes(1);
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
    expect(allSpansEnded()).toBe(true);
    await expect(
      schemaDb.execSQL(undefined as never, "SELECT 1", [], true),
    ).rejects.toThrow("Pool not initialized");
    await expect(
      schemaDb.querySQL(undefined as never, "SELECT 1", [], true),
    ).rejects.toThrow("Pool not initialized");
  });
});

describe("PostgresSchemaDbUtils.initSchemaPool", () => {
  it("creates a schema-scoped pool without running SQL or migrations", async () => {
    const schemaDb = new PostgresSchemaDbUtils("myschema");

    await schemaDb.initSchemaPool(undefined as never, makeConfig());

    expect(mockCreatedPools).toHaveLength(1);
    const schemaPool = mockCreatedPools[0];
    expect(schemaPool.config.options).toBe("-c search_path=myschema");
    expect(schemaPool.config.max).toBe(5);
    expect(schemaPool.config.keepAlive).toBe(false);
    expect(schemaPool.listenerCount("error")).toBeGreaterThanOrEqual(1);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockClientQuery).not.toHaveBeenCalled();
    expect(schemaPool.query).not.toHaveBeenCalled();
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(mockReaddir).not.toHaveBeenCalled();
    expect(allSpansEnded()).toBe(true);
  });

  it("closes and replaces the previous schema pool on re-initialisation", async () => {
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchemaPool(undefined as never, makeConfig());
    const firstPool = mockCreatedPools[0];

    await schemaDb.initSchemaPool(undefined as never, makeConfig());

    expect(firstPool.end).toHaveBeenCalledTimes(1);
    expect(mockCreatedPools).toHaveLength(2);
    expect(mockCreatedPools[1]).not.toBe(firstPool);
    expect(mockCreatedPools[1].listenerCount("error")).toBeGreaterThanOrEqual(1);
    expect(allSpansEnded()).toBe(true);
  });

  it("supports querySQL, execSQL and transaction on the schema pool", async () => {
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchemaPool(undefined as never, makeConfig());
    const schemaPool = mockCreatedPools[0];

    schemaPool.query.mockResolvedValueOnce({
      rows: [{ one: 1 }],
      rowCount: 1,
    });
    await expect(
      schemaDb.querySQL(undefined as never, "SELECT 1", [], true),
    ).resolves.toEqual([{ one: 1 }]);

    schemaPool.query.mockResolvedValueOnce({ rows: [], rowCount: 3 });
    await expect(
      schemaDb.execSQL(undefined as never, "UPDATE t SET x = 1", [], true),
    ).resolves.toBe(3);

    mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    await schemaDb.transaction(undefined as never, async (client) => {
      await client.query("INSERT INTO t VALUES (1)");
    }, true);
    expect(mockClientQuery.mock.calls.map((call) => String(call[0]))).toEqual([
      "BEGIN",
      "INSERT INTO t VALUES (1)",
      "COMMIT",
    ]);
    expect(mockClientRelease).toHaveBeenCalledTimes(1);

    // The runtime pool is still uninitialised
    await expect(
      schemaDb.querySQL(undefined as never, "SELECT 2"),
    ).rejects.toThrow("Pool not initialized");
    await schemaDb.closeAll();
    expect(schemaPool.end).toHaveBeenCalledTimes(1);
    expect(allSpansEnded()).toBe(true);
  });

  it("clears the schema pool when creating the new pool fails", async () => {
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchemaPool(undefined as never, makeConfig());
    const firstPool = mockCreatedPools[0];

    const pg = require("pg") as { Pool: jest.Mock };
    const originalImplementation = pg.Pool.getMockImplementation();
    pg.Pool.mockImplementationOnce(() => {
      throw new Error("pool creation failed");
    });
    try {
      await expect(
        schemaDb.initSchemaPool(undefined as never, makeConfig()),
      ).rejects.toThrow("pool creation failed");
    } finally {
      if (originalImplementation) {
        pg.Pool.mockImplementation(originalImplementation);
      }
    }

    expect(firstPool.end).toHaveBeenCalledTimes(1);
    await expect(
      schemaDb.querySQL(undefined as never, "SELECT 1", [], true),
    ).rejects.toThrow("Pool not initialized");
    expect(allSpansEnded()).toBe(true);
  });

  it("rejects an invalid schema name at construction time", () => {
    expect(() => new PostgresSchemaDbUtils("bad schema")).toThrow(
      "Invalid PostgreSQL schema name",
    );
  });
});

describe("PostgresSchemaDbUtils.initRuntimePool", () => {
  it("assigns the new pool before awaiting the previous pool's closure", async () => {
    mockReaddir.mockResolvedValue([]);
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");
    await schemaDb.initRuntimePool(makeConfig());
    const previousPool = mockCreatedPools[1];

    let releaseEnd!: () => void;
    previousPool.end.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseEnd = resolve;
        }),
    );

    let resolved = false;
    const reinit = schemaDb
      .initRuntimePool(makeConfig(), "other_schema")
      .then(() => {
        resolved = true;
      });

    // The replacement pool is active immediately, before the previous pool
    // finished closing; initRuntimePool resolves only after that closure.
    const newPool = mockCreatedPools[2];
    expect(newPool.config.options).toBe("-c search_path=other_schema");
    newPool.query.mockResolvedValue({ rows: [{ value: 1 }], rowCount: 1 });
    await expect(
      schemaDb.querySQL(undefined as never, "SELECT 1"),
    ).resolves.toEqual([{ value: 1 }]);
    expect(previousPool.end).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(false);

    releaseEnd();
    await reinit;
    expect(resolved).toBe(true);
  });

  it("ends every previous pool across repeated initialisations", async () => {
    mockReaddir.mockResolvedValue([]);
    const schemaDb = new PostgresSchemaDbUtils("myschema");
    await schemaDb.initSchema(undefined as never, makeConfig(), "/sql");

    await schemaDb.initRuntimePool(makeConfig());
    await schemaDb.initRuntimePool(makeConfig());
    await schemaDb.initRuntimePool(makeConfig());

    expect(mockCreatedPools[1].end).toHaveBeenCalledTimes(1);
    expect(mockCreatedPools[2].end).toHaveBeenCalledTimes(1);
    // The current (third) runtime pool stays open.
    expect(mockCreatedPools[3].end).not.toHaveBeenCalled();
  });
});

describe("PostgresDbUtils DB telemetry policy", () => {
  async function initParented(overrides: Partial<PostgresDbConfig> = {}) {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(
      undefined as never,
      makeConfig({ DB_TELEMETRY_MODE: "parented", ...overrides }),
      "/sql",
    );
    mockSpans.length = 0;
    mockClientQuery.mockClear();
    mockClientRelease.mockClear();
    mockModuleLogger.error.mockClear();
  }

  it("keeps the init span eager in parented mode", async () => {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(
      undefined as never,
      makeConfig({ DB_TELEMETRY_MODE: "parented" }),
      "/sql",
    );

    const initSpan = mockSpans.find(
      (span) => span.name === "PostgresDbUtilsInit",
    );
    expect(initSpan).toBeDefined();
    expect(initSpan.parentContext).toBeUndefined();
    expect(initSpan.options).toBeUndefined();
    expect(allSpansEnded()).toBe(true);
  });

  it("rejects an invalid DB_TELEMETRY_MODE", async () => {
    await expect(
      PostgresDbUtilsInit(
        undefined as never,
        makeConfig({ DB_TELEMETRY_MODE: "sometimes" as never }),
        "/sql",
      ),
    ).rejects.toThrow("Invalid DB_TELEMETRY_MODE: sometimes");
  });

  it("rejects a negative DB_TELEMETRY_SLOW_THRESHOLD_MS", async () => {
    await expect(
      PostgresDbUtilsInit(
        undefined as never,
        makeConfig({ DB_TELEMETRY_SLOW_THRESHOLD_MS: -1 }),
        "/sql",
      ),
    ).rejects.toThrow("Invalid DB_TELEMETRY_SLOW_THRESHOLD_MS: -1");
  });

  describe("parented functional API", () => {
    beforeEach(async () => {
      await initParented();
      functionalPool().query.mockResolvedValue({ rows: [], rowCount: 1 });
      mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    });

    it("emits no spans for fast parentless calls", async () => {
      await PostgresDbUtilsExecSQL(undefined, "UPDATE t SET c = $1", ["x"]);
      await PostgresDbUtilsQuerySQL(undefined, "SELECT 1");
      await PostgresDbUtilsExecSQLFile(undefined, "/sql/x.sql");
      await PostgresDbUtilsTransaction(undefined, async (client) => {
        await client.query("SELECT 1", []);
      });
      await PostgresDbUtilsTransactionStart(undefined);
      await PostgresDbUtilsTransactionCommit(undefined);

      expect(mockSpans).toHaveLength(0);
    });

    it("creates eager child spans when a parent context is supplied", async () => {
      const parent = { name: "request" };

      await PostgresDbUtilsExecSQL(parent as never, "UPDATE t SET c = $1", [
        "x",
      ]);
      await PostgresDbUtilsQuerySQL(parent as never, "SELECT 1");

      expect(mockSpans.map((span) => span.name)).toEqual([
        "PostgresDbUtilsExecSQL",
        "PostgresDbUtilsQuerySQL",
      ]);
      for (const span of mockSpans) {
        expect(span.parentContext).toBe(parent);
        expect(span.options).toBeUndefined();
      }
      expect(allSpansEnded()).toBe(true);
    });

    it("emits backdated root spans for slow operations", async () => {
      await initParented({ DB_TELEMETRY_SLOW_THRESHOLD_MS: 0 });
      functionalPool().query.mockResolvedValue({ rows: [], rowCount: 1 });
      mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      const before = Date.now();

      await PostgresDbUtilsExecSQL(undefined, "UPDATE t SET c = $1", ["x"]);
      await PostgresDbUtilsQuerySQL(undefined, "SELECT 1");
      await PostgresDbUtilsExecSQLFile(undefined, "/sql/x.sql");
      await PostgresDbUtilsTransaction(undefined, async (client) => {
        await client.query("SELECT 1", []);
      });
      await PostgresDbUtilsTransactionStart(undefined);
      await PostgresDbUtilsTransactionCommit(undefined);

      expect(mockSpans.map((span) => span.name)).toEqual([
        "PostgresDbUtilsExecSQL",
        "PostgresDbUtilsQuerySQL",
        "PostgresDbUtilsExecSQLFile",
        "PostgresDbUtilsTransaction",
        "PostgresDbUtilsTransactionStart",
        "PostgresDbUtilsTransactionCommit",
      ]);
      for (const span of mockSpans) {
        expect(span.parentContext).toBeUndefined();
        expect(span.options?.startTime).toBeInstanceOf(Date);
        expect(span.options.startTime.getTime()).toBeGreaterThanOrEqual(
          before - 5,
        );
        expect(span.end).toHaveBeenCalledTimes(1);
      }
      expect(allSpansEnded()).toBe(true);
    });

    it("emits backdated error spans for failing calls", async () => {
      functionalPool().query.mockRejectedValue(new Error("deadlock detected"));
      mockReadFile.mockRejectedValue(new Error("ENOENT"));
      mockClientQuery.mockRejectedValue(new Error("constraint violation"));
      const before = Date.now();

      await expect(
        PostgresDbUtilsExecSQL(undefined, "UPDATE t SET c = $1", ["x"]),
      ).rejects.toThrow("deadlock detected");
      await expect(
        PostgresDbUtilsQuerySQL(undefined, "SELECT 1"),
      ).rejects.toThrow("deadlock detected");
      await expect(
        PostgresDbUtilsExecSQLFile(undefined, "/sql/missing.sql"),
      ).rejects.toThrow("ENOENT");
      await expect(
        PostgresDbUtilsTransaction(undefined, async (client) => {
          await client.query("FAIL", []);
        }),
      ).rejects.toThrow("constraint violation");
      await expect(
        PostgresDbUtilsTransactionStart(undefined),
      ).rejects.toThrow("deadlock detected");

      const byName = new Map(mockSpans.map((span) => [span.name, span]));
      expect([...byName.keys()]).toEqual(
        expect.arrayContaining([
          "PostgresDbUtilsExecSQL",
          "PostgresDbUtilsQuerySQL",
          "PostgresDbUtilsExecSQLFile",
          "PostgresDbUtilsTransaction",
          "PostgresDbUtilsTransactionStart",
        ]),
      );
      for (const span of mockSpans) {
        expect(span.options?.startTime).toBeInstanceOf(Date);
        expect(span.options.startTime.getTime()).toBeGreaterThanOrEqual(
          before - 5,
        );
        expect(span.setStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            code: expect.any(Number),
            message: expect.any(String),
          }),
        );
        expect(span.end).toHaveBeenCalledTimes(1);
      }
      expect(mockModuleLogger.error).toHaveBeenCalled();
    });
  });

  describe("off functional API", () => {
    beforeEach(async () => {
      await initParented({ DB_TELEMETRY_MODE: "off" });
    });

    it("never creates spans and still logs errors", async () => {
      functionalPool().query.mockRejectedValue(new Error("connection lost"));

      await expect(
        PostgresDbUtilsQuerySQL({ name: "request" } as never, "SELECT 1"),
      ).rejects.toThrow("connection lost");
      await expect(
        PostgresDbUtilsQuerySQL(undefined, "SELECT 1"),
      ).rejects.toThrow("connection lost");

      expect(mockSpans).toHaveLength(0);
      expect(mockModuleLogger.error).toHaveBeenCalledTimes(2);
    });

    it("still executes writes and returns the row count", async () => {
      functionalPool().query.mockResolvedValue({ rows: [], rowCount: 3 });

      await expect(
        PostgresDbUtilsExecSQL(undefined, "UPDATE t SET c = $1", ["x"]),
      ).resolves.toBe(3);
      expect(mockSpans).toHaveLength(0);
    });
  });

  describe("schema API", () => {
    beforeEach(async () => {
      mockReaddir.mockResolvedValue([]);
      setupFakeMetadataTable([99]);
      const schemaDb = new PostgresSchemaDbUtils("myschema");
      await schemaDb.initSchema(
        undefined as never,
        makeConfig({ DB_TELEMETRY_MODE: "parented" }),
        "/sql",
      );
      schemaDb.initRuntimePool(
        makeConfig({ DB_TELEMETRY_MODE: "parented" }),
      );
      mockSpans.length = 0;
      mockClientQuery.mockReset();
      mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      mockClientRelease.mockClear();
      mockModuleLogger.error.mockClear();
    });

    function schemaDb(): PostgresSchemaDbUtils {
      // Fresh instance per call keeps each test independent; pools are re-created.
      return new PostgresSchemaDbUtils("myschema");
    }

    it("emits no spans for fast parentless calls", async () => {
      mockReaddir.mockResolvedValue([]);
      const db = schemaDb();
      await db.initSchema(
        undefined as never,
        makeConfig({ DB_TELEMETRY_MODE: "parented" }),
        "/sql",
      );
      db.initRuntimePool(makeConfig({ DB_TELEMETRY_MODE: "parented" }));
      mockSpans.length = 0;

      const runtimePool = mockCreatedPools[mockCreatedPools.length - 1];
      runtimePool.query.mockResolvedValue({ rows: [], rowCount: 1 });
      mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await db.execSQL(undefined, "UPDATE t SET x = $1", [1]);
      await db.querySQL(undefined, "SELECT 1");
      await db.execSQLFile(undefined, "/sql/x.sql", true);
      await db.transaction(undefined, async (client) => {
        await client.query("SELECT 1", []);
      });

      expect(mockSpans).toHaveLength(0);
      await db.closeAll();
    });

    it("creates eager child spans with a parent context", async () => {
      const db = schemaDb();
      await db.initSchema(
        undefined as never,
        makeConfig({ DB_TELEMETRY_MODE: "parented" }),
        "/sql",
      );
      db.initRuntimePool(makeConfig({ DB_TELEMETRY_MODE: "parented" }));
      mockSpans.length = 0;
      const runtimePool = mockCreatedPools[mockCreatedPools.length - 1];
      runtimePool.query.mockResolvedValue({ rows: [], rowCount: 1 });

      const parent = { name: "request" };
      await db.execSQL(parent as never, "UPDATE t SET x = $1", [1]);

      expect(mockSpans).toHaveLength(1);
      expect(mockSpans[0].name).toBe("PostgresSchemaDbUtilsExecSQL");
      expect(mockSpans[0].parentContext).toBe(parent);
      expect(mockSpans[0].options).toBeUndefined();
      expect(allSpansEnded()).toBe(true);
      await db.closeAll();
    });

    it("emits backdated error spans for failing calls", async () => {
      const db = schemaDb();
      await db.initSchema(
        undefined as never,
        makeConfig({ DB_TELEMETRY_MODE: "parented" }),
        "/sql",
      );
      db.initRuntimePool(makeConfig({ DB_TELEMETRY_MODE: "parented" }));
      mockSpans.length = 0;
      const runtimePool = mockCreatedPools[mockCreatedPools.length - 1];
      runtimePool.query.mockRejectedValue(new Error("relation does not exist"));
      mockReadFile.mockRejectedValue(new Error("ENOENT"));
      mockClientQuery.mockRejectedValue(new Error("constraint violation"));
      const before = Date.now();

      await expect(
        db.execSQL(undefined, "UPDATE missing_table SET x = 1"),
      ).rejects.toThrow("relation does not exist");
      await expect(
        db.querySQL(undefined, "SELECT * FROM missing_table"),
      ).rejects.toThrow("relation does not exist");
      await expect(
        db.execSQLFile(undefined, "/sql/missing.sql"),
      ).rejects.toThrow("ENOENT");
      await expect(
        db.transaction(undefined, async () => {
          throw new Error("constraint violation");
        }),
      ).rejects.toThrow("constraint violation");

      expect(mockSpans.map((span) => span.name)).toEqual([
        "PostgresSchemaDbUtilsExecSQL",
        "PostgresSchemaDbUtilsQuerySQL",
        "PostgresSchemaDbUtilsExecSQLFile",
        "PostgresSchemaDbUtilsTransaction",
      ]);
      for (const span of mockSpans) {
        expect(span.parentContext).toBeUndefined();
        expect(span.options?.startTime).toBeInstanceOf(Date);
        expect(span.options.startTime.getTime()).toBeGreaterThanOrEqual(
          before - 5,
        );
        expect(span.setStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            code: expect.any(Number),
            message: expect.any(String),
          }),
        );
        expect(span.end).toHaveBeenCalledTimes(1);
      }
      expect(mockModuleLogger.error).toHaveBeenCalled();
      await db.closeAll();
    });

    it("emits no spans in off mode even when a parent is supplied", async () => {
      const db = schemaDb();
      await db.initSchema(
        undefined as never,
        makeConfig({ DB_TELEMETRY_MODE: "off" }),
        "/sql",
      );
      db.initRuntimePool(makeConfig({ DB_TELEMETRY_MODE: "off" }));
      mockSpans.length = 0;
      const runtimePool = mockCreatedPools[mockCreatedPools.length - 1];
      runtimePool.query.mockRejectedValue(new Error("relation does not exist"));

      await expect(
        db.querySQL({ name: "request" } as never, "SELECT 1"),
      ).rejects.toThrow("relation does not exist");

      expect(mockSpans).toHaveLength(0);
      await db.closeAll();
    });
  });
});

describe("PostgresSchemaDbUtils per-instance telemetry policy", () => {
  beforeEach(() => {
    mockReaddir.mockResolvedValue([]);
  });

  it.each([
    ["off then all", ["off", "all"]],
    ["all then off", ["all", "off"]],
  ] as const)(
    "keeps each instance's policy across initialisations (%s)",
    async (_label, order) => {
      setupFakeMetadataTable([99]);
      const dbs: Record<string, PostgresSchemaDbUtils> = {
        off: new PostgresSchemaDbUtils("s_off"),
        all: new PostgresSchemaDbUtils("s_all"),
      };
      const runtimePools: Record<string, any> = {};
      for (const mode of order) {
        await dbs[mode].initSchema(
          undefined as never,
          makeConfig({ DB_TELEMETRY_MODE: mode }),
          "/sql",
        );
        await dbs[mode].initRuntimePool(makeConfig({ DB_TELEMETRY_MODE: mode }));
        runtimePools[mode] = mockCreatedPools[mockCreatedPools.length - 1];
      }
      runtimePools.off.query.mockResolvedValue({ rows: [], rowCount: 1 });
      runtimePools.all.query.mockResolvedValue({ rows: [], rowCount: 1 });
      mockSpans.length = 0;

      const parent = { name: "request" };
      await dbs.off.execSQL(parent as never, "UPDATE t SET x = $1", [1]);
      await dbs.off.querySQL(parent as never, "SELECT 1");
      expect(mockSpans).toHaveLength(0);

      await dbs.all.execSQL(undefined, "UPDATE t SET x = $1", [1]);
      await dbs.all.querySQL(undefined, "SELECT 1");
      expect(mockSpans.map((span) => span.name)).toEqual([
        "PostgresSchemaDbUtilsExecSQL",
        "PostgresSchemaDbUtilsQuerySQL",
      ]);
      expect(allSpansEnded()).toBe(true);
      await dbs.off.closeAll();
      await dbs.all.closeAll();
    },
  );

  it("keeps each instance's parented slow threshold", async () => {
    setupFakeMetadataTable([99]);
    const fast = new PostgresSchemaDbUtils("s_fast");
    const slow = new PostgresSchemaDbUtils("s_slow");
    await fast.initSchema(
      undefined as never,
      makeConfig({
        DB_TELEMETRY_MODE: "parented",
        DB_TELEMETRY_SLOW_THRESHOLD_MS: 0,
      }),
      "/sql",
    );
    await slow.initSchema(
      undefined as never,
      makeConfig({
        DB_TELEMETRY_MODE: "parented",
        DB_TELEMETRY_SLOW_THRESHOLD_MS: 10000,
      }),
      "/sql",
    );
    await fast.initRuntimePool(makeConfig());
    await slow.initRuntimePool(makeConfig());
    const fastPool = mockCreatedPools[2];
    const slowPool = mockCreatedPools[3];
    fastPool.query.mockResolvedValue({ rows: [], rowCount: 1 });
    slowPool.query.mockResolvedValue({ rows: [], rowCount: 1 });
    mockSpans.length = 0;

    await fast.querySQL(undefined, "SELECT 1");
    await slow.querySQL(undefined, "SELECT 1");

    expect(mockSpans.map((span) => span.name)).toEqual([
      "PostgresSchemaDbUtilsQuerySQL",
    ]);
    expect(mockSpans[0].options?.startTime).toBeInstanceOf(Date);
    expect(allSpansEnded()).toBe(true);
    await fast.closeAll();
    await slow.closeAll();
  });

  it("keeps the instance's previous policy when a re-init fails", async () => {
    setupFakeMetadataTable([99]);
    const db = new PostgresSchemaDbUtils("s_keep");
    await db.initSchema(
      undefined as never,
      makeConfig({ DB_TELEMETRY_MODE: "off" }),
      "/sql",
    );
    await db.initRuntimePool(makeConfig());
    const runtimePool = mockCreatedPools[1];

    mockConnect.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(
      db.initSchema(
        undefined as never,
        makeConfig({ DB_TELEMETRY_MODE: "all" }),
        "/sql",
      ),
    ).rejects.toThrow("ECONNREFUSED");
    mockSpans.length = 0;

    runtimePool.query.mockResolvedValue({ rows: [], rowCount: 1 });
    await db.querySQL({ name: "request" } as never, "SELECT 1");
    expect(mockSpans).toHaveLength(0);
    await db.closeAll();
  });
});

describe("Postgres SQL error logging", () => {
  async function initFunctional(): Promise<void> {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql");
    mockSpans.length = 0;
    mockModuleLogger.error.mockClear();
  }

  it("logs failed functional ExecSQL, QuerySQL and ExecSQLFile once with SQL ERROR: <sql>", async () => {
    await initFunctional();
    functionalPool().query.mockRejectedValue(new Error("deadlock detected"));

    await expect(
      PostgresDbUtilsExecSQL(undefined, "UPDATE t SET c = $1", ["x"]),
    ).rejects.toThrow("deadlock detected");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    let [message, error, span] = mockModuleLogger.error.mock.calls[0];
    expect(message).toBe("SQL ERROR: UPDATE t SET c = $1");
    expect(error.message).toBe("deadlock detected");
    expect(span.name).toBe("PostgresDbUtilsExecSQL");
    expect(span).toBe(
      mockSpans.find((candidate) => candidate.name === "PostgresDbUtilsExecSQL"),
    );

    mockModuleLogger.error.mockClear();
    await expect(
      PostgresDbUtilsQuerySQL(undefined, "SELECT * FROM t"),
    ).rejects.toThrow("deadlock detected");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    [message] = mockModuleLogger.error.mock.calls[0];
    expect(message).toBe("SQL ERROR: SELECT * FROM t");

    mockModuleLogger.error.mockClear();
    mockReadFile.mockRejectedValueOnce(new Error("ENOENT"));
    await expect(
      PostgresDbUtilsExecSQLFile(undefined, "/sql/missing.sql"),
    ).rejects.toThrow("ENOENT");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: /sql/missing.sql",
    );

    mockModuleLogger.error.mockClear();
    await expect(
      PostgresDbUtilsExecSQLFile(undefined, "/sql/bad.sql"),
    ).rejects.toThrow("deadlock detected");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: SQL:/sql/bad.sql",
    );
  });

  it("logs failed functional transaction steps once", async () => {
    await initFunctional();
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (String(sql) === "FAIL") {
        throw new Error("constraint violation");
      }
      if (String(sql) === "COMMIT") {
        throw new Error("commit failed");
      }
      return { rows: [], rowCount: 0 };
    });

    await expect(
      PostgresDbUtilsTransaction(undefined, async (client) => {
        await client.query("FAIL", []);
      }),
    ).rejects.toThrow("constraint violation");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: TRANSACTION",
    );

    mockModuleLogger.error.mockClear();
    await expect(
      PostgresDbUtilsTransaction(undefined, async () => undefined),
    ).rejects.toThrow("commit failed");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe("SQL ERROR: COMMIT");

    mockModuleLogger.error.mockClear();
    functionalPool().query.mockRejectedValue(new Error("begin failed"));
    await expect(PostgresDbUtilsTransactionStart(undefined)).rejects.toThrow(
      "begin failed",
    );
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe("SQL ERROR: BEGIN");

    mockModuleLogger.error.mockClear();
    await expect(PostgresDbUtilsTransactionCommit(undefined)).rejects.toThrow(
      "begin failed",
    );
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe("SQL ERROR: COMMIT");
  });

  it("truncates oversized statements to 4096 chars in SQL error logs", async () => {
    await initFunctional();
    functionalPool().query.mockRejectedValue(new Error("boom"));
    const bigSql = `SELECT '${"x".repeat(5000)}'`;

    await expect(PostgresDbUtilsQuerySQL(undefined, bigSql)).rejects.toThrow(
      "boom",
    );

    const message = String(mockModuleLogger.error.mock.calls[0][0]);
    expect(message).toBe(`SQL ERROR: ${bigSql.slice(0, 4096)}`);
    expect(message.length).toBe("SQL ERROR: ".length + 4096);
  });

  it("still logs functional failures in off mode", async () => {
    setupFakeMetadataTable([99]);
    await PostgresDbUtilsInit(
      undefined as never,
      makeConfig({ DB_TELEMETRY_MODE: "off" }),
      "/sql",
    );
    mockSpans.length = 0;
    mockModuleLogger.error.mockClear();
    functionalPool().query.mockRejectedValue(new Error("connection lost"));

    await expect(
      PostgresDbUtilsQuerySQL(undefined, "SELECT 1"),
    ).rejects.toThrow("connection lost");

    expect(mockSpans).toHaveLength(0);
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: SELECT 1",
    );
  });

  it("logs a failing functional migration once", async () => {
    mockReaddir.mockResolvedValue(["init-0000.sql", "init-0001.sql"]);
    mockReadFile.mockImplementation(async (filename: string) =>
      Buffer.from(
        filename.endsWith("init-0001.sql") ? "SQL:BROKEN" : `SQL:${filename}`,
      ),
    );
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (String(sql) === "SQL:BROKEN") {
        throw new Error("syntax error at or near BROKEN");
      }
      return { rows: [{ version: 0 }], rowCount: 1 };
    });

    await expect(
      PostgresDbUtilsInit(undefined as never, makeConfig(), "/sql"),
    ).rejects.toThrow("syntax error at or near BROKEN");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: SQL:BROKEN",
    );
  });

  it("logs schema failures once with the uniform prefix", async () => {
    mockReaddir.mockResolvedValue([]);
    setupFakeMetadataTable([99]);
    const db = new PostgresSchemaDbUtils("myschema");
    await db.initSchema(undefined as never, makeConfig(), "/sql");
    await db.initRuntimePool(makeConfig());
    const runtimePool = mockCreatedPools[mockCreatedPools.length - 1];
    runtimePool.query.mockRejectedValue(new Error("relation does not exist"));
    mockModuleLogger.error.mockClear();

    await expect(
      db.execSQL(undefined, "UPDATE missing_table SET x = 1"),
    ).rejects.toThrow("relation does not exist");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: UPDATE missing_table SET x = 1",
    );

    mockModuleLogger.error.mockClear();
    await expect(
      db.querySQL(undefined, "SELECT * FROM missing_table"),
    ).rejects.toThrow("relation does not exist");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: SELECT * FROM missing_table",
    );

    mockModuleLogger.error.mockClear();
    mockReadFile.mockRejectedValueOnce(new Error("ENOENT"));
    await expect(
      db.execSQLFile(undefined, "/sql/missing.sql"),
    ).rejects.toThrow("ENOENT");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: /sql/missing.sql",
    );

    mockModuleLogger.error.mockClear();
    mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    await expect(
      db.transaction(undefined, async () => {
        throw new Error("constraint violation");
      }),
    ).rejects.toThrow("constraint violation");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: TRANSACTION",
    );

    mockModuleLogger.error.mockClear();
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (String(sql) === "COMMIT") {
        throw new Error("commit failed");
      }
      return { rows: [], rowCount: 0 };
    });
    await expect(
      db.transaction(undefined, async () => undefined),
    ).rejects.toThrow("commit failed");
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: COMMIT",
    );
    await db.closeAll();
  });

  it("does not log the ignored schema-init version probe failure", async () => {
    mockReaddir.mockResolvedValue(["init-0000.sql"]);
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes("MAX(CAST(value AS INTEGER))")) {
        throw new Error('relation "metadata" does not exist');
      }
      return { rows: [], rowCount: 0 };
    });
    const db = new PostgresSchemaDbUtils("myschema");

    await db.initSchema(undefined as never, makeConfig(), "/sql");

    expect(mockModuleLogger.error).not.toHaveBeenCalled();
    await db.closeAll();
  });

  it("does not log Pool not initialized usage errors", async () => {
    mockReaddir.mockResolvedValue([]);
    const db = new PostgresSchemaDbUtils("myschema");
    await db.initSchema(undefined as never, makeConfig(), "/sql");
    mockModuleLogger.error.mockClear();

    await expect(db.execSQL(undefined, "SELECT 1")).rejects.toThrow(
      "Pool not initialized",
    );
    await expect(db.querySQL(undefined, "SELECT 1")).rejects.toThrow(
      "Pool not initialized",
    );
    await expect(
      db.execSQLFile(undefined, "/sql/x.sql"),
    ).rejects.toThrow("Pool not initialized");
    await expect(
      db.transaction(undefined, async () => undefined),
    ).rejects.toThrow("Pool not initialized");

    expect(mockModuleLogger.error).not.toHaveBeenCalled();
    await db.closeAll();
  });
});
